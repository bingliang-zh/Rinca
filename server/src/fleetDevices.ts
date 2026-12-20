import { paths } from './paths';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { fleetConnections, type FleetSessionEvent } from './fleetConnections';
import { getDb } from './db';
import { TRUSTED_LAN_API_KEY_ID } from './auth';
import { isTrustedLanMode } from './trustedLanMode';
import { fleetTransportDiscovery } from './fleetTransports';
import { latestFleetGatewayRevision } from './fleetGatewayDownload';
import { notifyFleetNotice, watchFleetNotice } from './fleetBrowserEvents';
import { syncTailnetPolicy } from './tailnetPolicySync';

export const fleetDeviceRouter = Router();
export const fleetPublicDeviceRouter = Router();
export function ownsFleetDevice(owner: string, device: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(device, owner);
}
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export const fleetTokenFromAuthorization = (value: string | null | undefined): string | null => {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(value ?? '');
  return match?.[1] ?? null;
};
const cleanName = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && [...name].length <= 128 ? name : null;
};

fleetDeviceRouter.get(paths.fleet.devices, (req, res) => {
  const devices = getDb().prepare('SELECT id, name, platform FROM fleet_devices WHERE api_key_id = ? ORDER BY rowid').all(req.apiKey!.id);
  const latest = latestFleetGatewayRevision();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ devices: (devices as Array<{ id: string }>).map(device => ({ ...device,
    online: !!fleetConnections.get(device.id), managed: false,
    gatewayUpgradable: !!latest && !!fleetConnections.get(device.id) && fleetConnections.revision(device.id) !== latest })) });
});

fleetDeviceRouter.post(paths.fleet.devicesByIdPiState, async (req, res) => {
  const id = String(req.params.id);
  const device = getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id);
  if (!device) { res.sendStatus(404); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.requestState) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.requestState()); }
  catch { res.status(503).json({ error: 'Pi state unavailable' }); }
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsEvents, (req, res) => {
  const id = String(req.params.id), owner = req.apiKey!.id;
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, owner)) { res.sendStatus(404); return; }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const publish = () => { if (!res.destroyed && !res.writableEnded) res.write('data: {}\n\n'); };
  const stop = watchFleetNotice(owner, { kind: 'sessions', device: id }, publish);
  publish();
  const timer = setInterval(() => { if (!res.destroyed) res.write(': keep-alive\n\n'); }, 10000); timer.unref();
  res.on('close', () => { clearInterval(timer); stop(); });
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsBySessionEvents, async (req, res) => {
  const id = String(req.params.id), session = String(req.params.session);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const { mode = 'chat', cursor = '0', stream } = req.query;
  if ((mode !== 'chat' && mode !== 'terminal') || typeof cursor !== 'string' || !/^(0|[1-9]\d{0,14})$/.test(cursor) ||
      (stream !== undefined && (typeof stream !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(stream)))) {
    res.status(400).json({ error: 'Invalid session stream' }); return;
  }
  const connection = fleetConnections.get(id);
  if (!connection?.subscribeSession) { res.status(503).json({ error: 'Device unavailable' }); return; }
  const queued: FleetSessionEvent[] = [];
  let queuedBytes = 0;
  const publish = (event: FleetSessionEvent | { type: 'ready' }) => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 2 * 1024 * 1024) { res.destroy(); return; }
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  let stop: (() => void) | undefined, heartbeat: ReturnType<typeof setInterval> | undefined;
  res.on('close', () => { clearInterval(heartbeat); stop?.(); });
  try {
    stop = await connection.subscribeSession(session, { mode, cursor: Number(cursor), terminalStream: stream }, event => {
      if (res.destroyed) return;
      if (res.headersSent) { publish(event); return; }
      queuedBytes += Buffer.byteLength(JSON.stringify(event));
      if (queuedBytes > 2 * 1024 * 1024) { res.destroy(); return; }
      queued.push(event);
    }, () => { if (res.headersSent) res.end(); });
    if (res.destroyed) { stop(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    publish({ type: 'ready' });
    for (const event of queued.splice(0)) publish(event);
    heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n'); }, 10000);
    heartbeat.unref();
  } catch (error) {
    if (res.destroyed) return;
    res.status((error as { code?: string }).code === 'not_found' ? 404 : 503).json({ error: 'Session stream unavailable' });
  }
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsBySession, async (req, res) => {
  const id = String(req.params.id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.sessionSnapshot) { res.status(503).json({ error: 'Device unavailable' }); return; }
  const before = req.query.before, reference = req.query.reference;
  if (before !== undefined && (typeof before !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(before))) { res.status(400).json({ error: 'Invalid cursor' }); return; }
  if (reference !== undefined && (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reference))) { res.status(400).json({ error: 'Invalid reference' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.sessionSnapshot(String(req.params.session), before, reference)); }
  catch (error) {
    if ((error as { code?: string }).code === 'not_found') { res.status(404).json({ error: 'Session not found' }); return; }
    if ((error as { code?: string }).code === 'invalid_request') { res.status(400).json({ error: 'Invalid cursor' }); return; }
    res.status(503).json({ error: 'Session unavailable' });
  }
});

// Keep the device RPC chunk beneath the Fleet frame limit, including base64 and its envelope.
const imageChunkBytes = 384 * 1024, maxImageBytes = 8 * 1024 * 1024;
const imageId = /^(?:0|[1-9]\d{0,9})-(?:0|[1-9]\d{0,9})-[0-9a-f]{64}$/;
function rasterMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6))) return 'image/gif';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsBySessionImage, async (req, res) => {
  const device = String(req.params.id), session = String(req.params.session), image = String(req.params.image);
  res.setHeader('Cache-Control', 'no-store');
  if (!ownsFleetDevice(req.apiKey!.id, device)) { res.sendStatus(404); return; }
  if (!session || session.length > 256 || !imageId.test(image)) { res.sendStatus(400); return; }
  const connection = fleetConnections.get(device);
  if (!connection?.sessionImage) { res.sendStatus(503); return; }
  const cancel = new AbortController();
  const onClose = () => cancel.abort();
  res.once('close', onClose);
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(30_000)]);
  let mimeType = '', bytes = 0;
  try {
    for (let offset = 0; offset === 0 || offset < bytes; offset += imageChunkBytes) {
      const chunk = await connection.sessionImage(session, image, offset) as { bytes?: number; mimeType?: string; data?: string } | null;
      signal.throwIfAborted();
      if (!chunk || typeof chunk.bytes !== 'number' || !Number.isSafeInteger(chunk.bytes) ||
          chunk.bytes <= offset || chunk.bytes > maxImageBytes || typeof chunk.mimeType !== 'string' ||
          typeof chunk.data !== 'string') throw Error('Invalid image chunk');
      const size = Math.min(imageChunkBytes, chunk.bytes - offset);
      if (chunk.data.length !== Math.ceil(size / 3) * 4) throw Error('Invalid image chunk');
      const data = Buffer.from(chunk.data, 'base64');
      if (data.length !== size || data.toString('base64') !== chunk.data) throw Error('Invalid image chunk');
      if (offset === 0) {
        if (rasterMime(data) !== chunk.mimeType) throw Error('Invalid image type');
        mimeType = chunk.mimeType;
        bytes = chunk.bytes;
        res.writeHead(200, { 'Content-Type': mimeType, 'Content-Length': bytes, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
        if (req.method === 'HEAD') break;
      } else if (chunk.mimeType !== mimeType || chunk.bytes !== bytes) throw Error('Image changed');
      if (!res.write(data)) await once(res, 'drain', { signal });
    }
    res.end();
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.sendStatus((error as { code?: string }).code === 'not_found' ? 404 : 503);
  } finally { res.off('close', onClose); }
});

fleetDeviceRouter.delete(paths.fleet.devicesByIdSessionsBySessionReference, async (req, res) => {
  const id = String(req.params.id), reference = String(req.params.reference);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(reference)) { res.status(400).json({ error: 'Invalid reference' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.releaseSession) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { await connection.releaseSession(String(req.params.session), reference); res.sendStatus(204); }
  catch { res.status(503).json({ error: 'Reference release unavailable' }); }
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsBySessionModels, async (req, res) => {
  const id = String(req.params.id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.sessionModels) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.sessionModels(String(req.params.session))); }
  catch { res.status(503).json({ error: 'Models unavailable' }); }
});

fleetDeviceRouter.post(paths.fleet.devicesByIdSessionsBySessionModel, async (req, res) => {
  const id = String(req.params.id), { provider, model } = req.body || {};
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  if (typeof provider !== 'string' || !provider || provider.length > 256 || typeof model !== 'string' || !model || model.length > 256) { res.status(400).json({ error: 'Invalid model' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.setSessionModel) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.setSessionModel(String(req.params.session), provider, model)); }
  catch { res.status(503).json({ error: 'Model change unavailable' }); }
});

fleetDeviceRouter.post([paths.fleet.devicesByIdSessionsBySessionUi, paths.fleet.devicesByIdSessionsBySessionUiResponse], async (req, res) => {
  const id = String(req.params.id), session = String(req.params.session), connection = fleetConnections.get(id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const response = req.path.endsWith('/response');
  if (!connection || (response ? !connection.respondSessionUi : !connection.enableSessionUi)) { res.status(503).json({ error: 'Device unavailable' }); return; }
  if (response && (typeof req.body?.dialogId !== 'string' || req.body.dialogId.length > 128 || !(req.body.value === null || typeof req.body.value === 'boolean' || typeof req.body.value === 'string') || (typeof req.body.value === 'string' && Buffer.byteLength(req.body.value) > 262144))) { res.status(400).json({ error: 'Invalid dialog response' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await (response ? connection.respondSessionUi!(session, req.body.dialogId, req.body.value) : connection.enableSessionUi!(session))); }
  catch (error) { res.status((error as { code?: string }).code === 'conflict' ? 409 : 503).json({ error: response ? 'Dialog response unavailable' : 'Local UI unavailable' }); }
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessionsBySessionTerminal, async (req, res) => {
  const id = String(req.params.id), raw = req.query.cursor ?? '0', wait = req.query.wait ?? '0';
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  if (typeof raw !== 'string' || !/^(0|[1-9]\d{0,14})$/.test(raw) || !Number.isSafeInteger(Number(raw))) { res.status(400).json({ error: 'Invalid cursor' }); return; }
  if (typeof wait !== 'string' || !/^(0|[1-9]\d{0,3})$/.test(wait) || Number(wait) > 1000) { res.status(400).json({ error: 'Invalid wait' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.terminalRead) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.terminalRead(String(req.params.session), Number(raw), Number(wait))); }
  catch { res.status(503).json({ error: 'Terminal unavailable' }); }
});

fleetDeviceRouter.post([paths.fleet.devicesByIdSessionsBySessionTerminalInput, paths.fleet.devicesByIdSessionsBySessionTerminalResize], async (req, res) => {
  const id = String(req.params.id), session = String(req.params.session), { data, cols, rows } = req.body || {};
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const input = req.path.endsWith('/input'), connection = fleetConnections.get(id);
  if (input ? typeof data !== 'string' || Buffer.byteLength(data) > 16384 : !Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300) { res.status(400).json({ error: 'Invalid terminal operation' }); return; }
  if (!connection || (input ? !connection.terminalInput : !connection.terminalResize)) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await (input ? connection.terminalInput!(session, data) : connection.terminalResize!(session, cols, rows))); }
  catch { res.status(503).json({ error: 'Terminal operation unavailable' }); }
});

function reportMutationFailure(res: Response, error: unknown, operation: string): void {
  const code = (error as { code?: string }).code;
  if (code === 'not_forwarded') { res.status(503).json({ error: 'Device unavailable', code }); return; }
  if (code === 'conflict' || code === 'not_found' || code === 'invalid_request') {
    res.status(code === 'conflict' ? 409 : code === 'not_found' ? 404 : 400).json({ error: `${operation} rejected`, code });
    return;
  }
  res.status(503).json({ error: `${operation} outcome unknown; refresh before retrying`, code: 'outcome_unknown' });
}

fleetDeviceRouter.delete(paths.fleet.devicesByIdSessionsBySession, async (req, res) => {
  const id = String(req.params.id), session = String(req.params.session);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  if (!session || session.length > 256) { res.status(400).json({ error: 'Invalid session mutation', code: 'invalid_request' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.deleteSession) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
  try {
    await connection.deleteSession(session);
    res.setHeader('Cache-Control', 'no-store');
    res.sendStatus(204);
  } catch (error) { reportMutationFailure(res, error, 'Session deletion'); }
});

fleetDeviceRouter.post([paths.fleet.devicesByIdSessionsBySessionPrompt, paths.fleet.devicesByIdSessionsBySessionClose], async (req, res) => {
  const id = String(req.params.id), session = String(req.params.session);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const connection = fleetConnections.get(id);
  const prompt = req.route.path === paths.fleet.devicesByIdSessionsBySessionPrompt || req.path.endsWith('/prompt');
  if (prompt && (typeof req.body?.message !== 'string' || !req.body.message.trim() || Buffer.byteLength(req.body.message) > 262144)) { res.status(400).json({ error: 'Invalid message' }); return; }
  if (!connection || (prompt ? !connection.promptSession : !connection.closeSession)) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await (prompt ? connection.promptSession!(session, req.body.message) : connection.closeSession!(session))); }
  catch (error) { reportMutationFailure(res, error, 'Session operation'); }
});

fleetDeviceRouter.post(paths.fleet.devicesByIdSessions, async (req, res) => {
  const id = String(req.params.id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.createSession) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.status(201).json(await connection.createSession()); }
  catch (error) { reportMutationFailure(res, error, 'Session creation'); }
});

fleetDeviceRouter.get(paths.fleet.devicesByIdSessions, async (req, res) => {
  const id = String(req.params.id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const { cursor, limit } = req.query;
  if ((cursor !== undefined && (typeof cursor !== 'string' || !/^(0|[1-9][0-9]{0,8})$/.test(cursor))) || (limit !== undefined && (typeof limit !== 'string' || !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)))) { res.status(400).json({ error: 'Invalid pagination' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection?.listSessions) { res.status(503).json({ error: 'Device unavailable' }); return; }
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await connection.listSessions({ cursor: cursor as string | undefined, limit: limit === undefined ? undefined : Number(limit) })); }
  catch { res.status(503).json({ error: 'Sessions unavailable' }); }
});

fleetDeviceRouter.post(paths.fleet.devicesByIdKanban, async (req, res) => {
  // One entry point for both board mutations (spec 66): a card move carries
  // { session, column, before? }, a reorder carries { column, ids }.
  const id = String(req.params.id);
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, req.apiKey!.id)) { res.sendStatus(404); return; }
  const { session, column, before, ids } = req.body ?? {};
  const valid = column === 'todo' || column === 'done';
  const move = typeof session === 'string' && session.length <= 256 && (before === undefined || (typeof before === 'string' && before.length <= 256 && before !== session));
  const order = Array.isArray(ids) && ids.length <= 500 && ids.every(entry => typeof entry === 'string' && entry.length <= 256) && new Set(ids).size === ids.length;
  if (!valid || (!move && !order)) { res.status(400).json({ error: 'Invalid kanban mutation', code: 'invalid_request' }); return; }
  const connection = fleetConnections.get(id);
  if (!connection) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (move) {
      const forward = connection.kanbanMove;
      if (!forward) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
      res.json(await forward.call(connection, { session: session as string, column, ...(before !== undefined ? { before } : {}) }));
    } else {
      const forward = connection.kanbanOrder;
      if (!forward) { res.status(503).json({ error: 'Device unavailable', code: 'not_forwarded' }); return; }
      res.json(await forward.call(connection, { column, ids: ids as string[] }));
    }
  } catch (error) { reportMutationFailure(res, error, 'Kanban update'); }
});

fleetDeviceRouter.patch(paths.fleet.devicesById, (req, res) => {
  const name = cleanName(req.body?.name);
  if (!name) { res.status(400).json({ error: 'Invalid name' }); return; }
  const db = getDb(), id = String(req.params.id), owner = req.apiKey!.id;
  const result = db.prepare('UPDATE fleet_devices SET name = ? WHERE id = ? AND api_key_id = ?').run(name, id, owner);
  if (!result.changes) { res.status(404).json({ error: 'Device not found' }); return; }
  notifyFleetNotice(owner, { kind: 'devices' });
  res.json(db.prepare('SELECT id, name, platform FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, owner));
});

fleetDeviceRouter.delete(paths.fleet.devicesById, async (req, res) => {
  const id = String(req.params.id), owner = req.apiKey!.id;
  if (!getDb().prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ?').get(id, owner)) {
    res.status(404).json({ error: 'Device not found' }); return;
  }
  // Unenroll deletes the device row, invalidates the device token,
  // disconnects the live connection, and logs the Headscale node out
  // (spec 63). A failed logout keeps the row for an owner retry instead of
  // orphaning the node on the tailnet.
  const { logoutFleetDeviceNode } = await import('./fleetEnrollments');
  try {
    await logoutFleetDeviceNode(id);
  } catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
  const result = getDb().prepare('DELETE FROM fleet_devices WHERE id = ? AND api_key_id = ?').run(id, owner);
  if (!result.changes) { res.status(404).json({ error: 'Device not found' }); return; }
  if (!fleetConnections.closeDevice(id)) notifyFleetNotice(owner, { kind: 'devices' });
  await syncTailnetPolicy().catch(() => undefined);
  res.sendStatus(204);
});

/**
 * Joint device-token dispatch across the two enrollment surfaces (spec 63):
 * a token resolves to exactly one device row, either kind. `ownerId` is the
 * fleet key id or the Hub-global engine device id; `notify` is the owner the
 * live-connection registry should notify (fleet keys only).
 */
export function authenticateDeviceConnection(token: string): DeviceConnectionAuth | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const db = getDb();
  const device = db.prepare('SELECT id, api_key_id FROM fleet_devices WHERE token_hash = ?')
    .get(hash(token)) as { id: string; api_key_id: string } | undefined;
  if (device) {
    const valid = device.api_key_id === TRUSTED_LAN_API_KEY_ID
      ? isTrustedLanMode()
      : Boolean(db.prepare('SELECT 1 FROM api_keys WHERE id = ? AND enabled = 1').get(device.api_key_id));
    return valid ? { kind: 'fleet', deviceId: device.id, ownerId: device.api_key_id } : null;
  }
  const engine = db.prepare(`SELECT d.id FROM engine_devices d JOIN engine_enrollments e ON e.id = d.enrollment_id
    WHERE d.token_hash = ? AND e.used_at IS NOT NULL AND e.revoked_at IS NULL`)
    .get(hash(token)) as { id: string } | undefined;
  return engine ? { kind: 'engine', deviceId: engine.id, ownerId: engine.id } : null;
}

export type DeviceConnectionAuth = { kind: 'fleet' | 'engine'; deviceId: string; ownerId: string };

/** @deprecated transitional alias while fleet-only callers migrate. */
export function authenticateFleetDevice(token: string): { deviceId: string; ownerId: string } | null {
  const auth = authenticateDeviceConnection(token);
  return auth && auth.kind === 'fleet' ? { deviceId: auth.deviceId, ownerId: auth.ownerId } : null;
}

export function fleetDeviceAuth(req: Request, res: Response, next: NextFunction): void {
  const token = fleetTokenFromAuthorization(req.headers.authorization);
  const device = token ? authenticateDeviceConnection(token) : null;
  if (!device) { res.sendStatus(401); return; }
  res.locals.deviceConnection = device;
  next();
}

fleetPublicDeviceRouter.post(paths.fleet.device.revoke, (_req, res) => {
  const { kind, deviceId } = res.locals.deviceConnection as DeviceConnectionAuth;
  if (kind === 'fleet') getDb().prepare('UPDATE fleet_devices SET token_hash = NULL WHERE id = ?').run(deviceId);
  else getDb().prepare('UPDATE engine_devices SET token_hash = NULL WHERE id = ?').run(deviceId);
  fleetConnections.closeDevice(deviceId);
  res.sendStatus(204);
});

fleetPublicDeviceRouter.post(paths.fleet.device.unenroll, async (_req, res) => {
  const { kind, deviceId, ownerId } = res.locals.deviceConnection as DeviceConnectionAuth;
  if (kind === 'fleet') {
    const { logoutFleetDeviceNode } = await import('./fleetEnrollments');
    try {
      await logoutFleetDeviceNode(deviceId);
    } catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
    getDb().prepare('DELETE FROM fleet_devices WHERE id = ?').run(deviceId);
    if (!fleetConnections.closeDevice(deviceId)) notifyFleetNotice(ownerId, { kind: 'devices' });
    await syncTailnetPolicy().catch(() => undefined);
    res.sendStatus(204); return;
  }
  // Engine unenroll follows the same lifecycle as an Admin enrollment revoke:
  // endpoint removal plus tailnet cleanup, then the row retires.
  const { revokeEngineEnrollment } = await import('./engineEnroll');
  try {
    if (!await revokeEngineEnrollment(deviceId)) { res.sendStatus(404); return; }
  } catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
  res.sendStatus(204);
});

fleetPublicDeviceRouter.get(paths.fleet.device.transports, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(fleetTransportDiscovery());
});
