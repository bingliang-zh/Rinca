import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLanIpv4, isTailnetIpv4 } from './tailnet';
import type { Request, Response } from 'express';
import { getDb } from './db';
import { clearSelfHostEndpointCatalog } from './providerCatalog';
import { fleetConnections } from './fleetConnections';
import { engineEndpointId } from './engineEndpointId';
import { engineInstanceConfig, hubInstanceIdentity } from './engineInstance';
import { continuationHash, openAdmission, sealAdmission, verifiesContinuation } from './engineAdmission';
import { engineHardwareControlReady } from './engineHardwareFrames';
import { hubNetworkMode, resolveHubDialUrl } from './networkMode';
import { syncTailnetPolicyAfterChange } from './tailnetPolicySync';
import { DEVICE_ENROLLMENT_TTL_MS, engineHeadscaleConfig, admissionKeyNodeAddresses, admissionKeyOwnsAddress, expireAdmissionKey, issueAdmissionKey, retireDeviceNode, revokeAdmissionKey, type EngineHeadscaleConfig } from './engineHeadscale';

const hash = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const TTL = DEVICE_ENROLLMENT_TTL_MS;
const TAILNET_KEY_TTL = 10 * 60 * 1000;
const issuingTailnetKeys = new Set<string>();

const scriptPath = path.join(__dirname, '..', 'engine', 'enroll.sh');
const managedScriptPath = path.join(__dirname, '..', 'engine', 'managed-enroll.sh');
const enrollmentStreams = new Set<Response>();

interface EnrollmentRow {
  id: string;
  nameHint: string;
  deviceName: string | null;
  createdAt: number;
  usedAt: number | null;
  profile: string | null;
  controlFlag: number;
}

export function createEngineEnrollment(nameHint: string): { id: string; token: string } {
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('base64url');
  getDb().prepare('INSERT INTO engine_enrollments (id, token_hash, name_hint, created_at) VALUES (?, ?, ?, ?)')
    .run(id, hash(token), nameHint.slice(0, 120), Date.now());
  publishEnrollments();
  return { id, token };
}

export function listEngineEnrollments(): (Omit<EnrollmentRow, 'controlFlag'> & { controlEnabled?: boolean; expiresAt: number })[] {
  const rows = getDb().prepare(`
    SELECT e.id, e.name_hint AS nameHint, d.name AS deviceName, e.created_at AS createdAt,
      e.used_at AS usedAt, d.device_profile AS profile,
      CASE WHEN e.used_at IS NOT NULL AND e.revoked_at IS NULL AND d.token_hash IS NOT NULL
        AND d.hardware_origin IS NOT NULL AND d.control_enabled = 1 THEN 1 ELSE 0 END AS controlFlag
    FROM engine_enrollments e LEFT JOIN engine_devices d ON d.enrollment_id = e.id
    ORDER BY e.created_at DESC
  `).all() as unknown as EnrollmentRow[];
  return rows.map(({ controlFlag, ...row }) => ({
    ...row,
    ...(controlFlag ? { controlEnabled: true } : {}),
    expiresAt: row.createdAt + TTL,
  }));
}

export function engineEnrollmentSnapshot() {
  return { enabled: true, enrollments: listEngineEnrollments() };
}

/**
 * Toggles the per-device control scope bit (spec 63). Capability lives on the
 * device row only, so a leaked device token never silently grants control.
 * Granting requires a live frame connection that announced the control
 * surface — the Hub never dials to find out; revoking is always allowed.
 */
export function setEngineControlScope(id: string, enabled: boolean): boolean {
  if (enabled && !engineHardwareControlReady(id)) return false;
  const changed = getDb().prepare(`UPDATE engine_devices
    SET control_enabled = ?, control_grant_revoked = ?
    WHERE enrollment_id = ? AND token_hash IS NOT NULL AND hardware_origin IS NOT NULL
      AND EXISTS (SELECT 1 FROM engine_enrollments e WHERE e.id = engine_devices.enrollment_id
        AND e.used_at IS NOT NULL AND e.revoked_at IS NULL)`)
    .run(enabled ? 1 : 0, enabled ? 0 : 1, id);
  if (changed.changes === 1) publishEnrollments();
  return changed.changes === 1;
}

const snapshotEvent = () => `data: ${JSON.stringify(engineEnrollmentSnapshot())}\n\n`;

export function publishEnrollments() {
  if (!enrollmentStreams.size) return;
  const snapshot = snapshotEvent();
  for (const stream of enrollmentStreams) {
    if (!stream.writableNeedDrain) stream.write(snapshot);
  }
}

export function engineEnrollmentEvents(_req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.type('text/event-stream');
  res.write(snapshotEvent());
  enrollmentStreams.add(res);
  // Reconnect periodically so the Admin session is rechecked by the router.
  const timer = setTimeout(() => res.end(), 30_000);
  res.once('close', () => {
    clearTimeout(timer);
    enrollmentStreams.delete(res);
  });
}

interface PendingEnrollment {
  id: string;
  created_at: number;
  used_at: number | null;
  tailnet_key_id: string | null;
  continuation_token_hash: string | null;
  tailnet_key_box: string | null;
  tailnet_key_expires_at: number | null;
  tailnet_recovering: number | null;
  finalize_token_box: string | null;
}

function pendingEnrollment(token: string): PendingEnrollment | undefined {
  if (!TOKEN.test(token)) return undefined;
  return getDb().prepare(`SELECT id, created_at, used_at, tailnet_key_id, continuation_token_hash,
    tailnet_key_box, tailnet_key_expires_at, tailnet_recovering, finalize_token_box FROM engine_enrollments
    WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`)
    .get(hash(token), Date.now() - TTL) as unknown as PendingEnrollment | undefined;
}

// finalizeEnrollment also returns a used row while the original enrollment
// TTL is live. Managed continuation and installer reads use it to recover a
// committed finalize after a lost reply; ordinary one-shot operations keep
// using the pending-only lookup.
function finalizeEnrollment(token: string): PendingEnrollment | undefined {
  if (!TOKEN.test(token)) return undefined;
  return getDb().prepare(`SELECT id, created_at, used_at, tailnet_key_id, continuation_token_hash,
    tailnet_key_box, tailnet_key_expires_at, tailnet_recovering, finalize_token_box FROM engine_enrollments
    WHERE token_hash = ? AND revoked_at IS NULL AND created_at > ?`)
    .get(hash(token), Date.now() - TTL) as unknown as PendingEnrollment | undefined;
}

// A managed finalize can commit just before the reply is lost. Keep serving the
// installer and public daemon artifact while the sealed finalize replay is
// recoverable; the continuation proof, not this read-only download token,
// remains necessary to recover the Hub-issued device credential.
function installerEnrollment(token: string): PendingEnrollment | undefined {
  const row = finalizeEnrollment(token);
  return row && (row.used_at === null || row.finalize_token_box !== null) ? row : undefined;
}

export async function engineTailnetKeyHandler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
  const pending = token && pendingEnrollment(token);
  const finalized = token && !pending ? finalizeEnrollment(token) : undefined;
  const enrollment = pending ?? (finalized?.used_at !== null ? finalized : undefined);
  if (!token || !enrollment) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
  if (issuingTailnetKeys.has(enrollment.id)) {
    res.status(409).json({ error: 'tailnet_admission_busy' }); return;
  }
  issuingTailnetKeys.add(enrollment.id);
  try {
    // Spec 63: an auth-off Hub runs zero tailnet, so no admission exists to
    // mint — the mode is authoritative even over leftover configuration.
    const config = hubNetworkMode() === 'auth-on' ? engineHeadscaleConfig() : null;
    if (!config) { res.sendStatus(404); return; }
    // Spec 63 mode binding: every auth-on admission runs the continuation
    // protocol, whether or not this Hub also runs a local bridge. One
    // protocol, one recovery story; the legacy plaintext one-shot mint is
    // retired.
    await managedAdmission(req, res, token, enrollment, config, hubInstanceIdentity());
    return;
  } catch {
    res.status(503).json({ error: 'headscale_unavailable' });
  } finally {
    issuingTailnetKeys.delete(enrollment.id);
  }
}

async function managedAdmission(req: Request, res: Response, token: string, pending: PendingEnrollment,
  config: EngineHeadscaleConfig, hubId: string): Promise<void> {
  const proof = req.get('x-engine-continuation') ?? '';
  const localNode = req.body?.localNode;
  if (!TOKEN.test(proof) || proof === token || req.body?.hubInstanceId !== hubId
    || (localNode !== 'unregistered' && localNode !== 'persisted')) {
    res.status(400).json({ error: 'invalid_tailnet_continuation' }); return;
  }
  const proofHash = continuationHash(proof);
  const db = getDb();
  const now = () => Date.now() - TTL;
  const pendingError = () => res.status(409).json({ error: 'tailnet_admission_changed' });
  const aad = (keyId: string) => `${hubId}:${pending.id}:${keyId}`;
  if (pending.used_at !== null) {
    // A managed finalize may have committed before its response was lost. The
    // same continuation proof can resume only an already-persisted Tailnet
    // node and only while it decrypts to this device's stored credential.
    let recoveredToken: string | null = null;
    try {
      if (pending.finalize_token_box) recoveredToken = openAdmission(pending.finalize_token_box, proof, pending.id);
    } catch { recoveredToken = null; }
    const stored = db.prepare('SELECT token_hash FROM engine_devices WHERE id = ?').get(pending.id) as { token_hash?: string } | undefined;
    if (!recoveredToken || !stored?.token_hash || hash(recoveredToken) !== stored.token_hash) {
      res.status(403).json({ error: 'invalid_tailnet_continuation' }); return;
    }
    if (localNode !== 'persisted') { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
    if (!pending.tailnet_key_id) { pendingError(); return; }
    const addresses = await admissionKeyNodeAddresses(config, pending.tailnet_key_id);
    if (!addresses || pending.tailnet_recovering !== null) { pendingError(); return; }
    res.json({ state: 'joined', addresses });
    return;
  }
  if (!pending.continuation_token_hash) {
    if (localNode !== 'unregistered' || pending.tailnet_key_id) { pendingError(); return; }
    const claimed = db.prepare(`UPDATE engine_enrollments SET continuation_token_hash = ?
      WHERE id = ? AND continuation_token_hash IS NULL AND tailnet_key_id IS NULL
        AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`).run(proofHash, pending.id, now());
    if (claimed.changes !== 1) { pendingError(); return; }
  } else if (!verifiesContinuation(proof, pending.continuation_token_hash)) {
    res.status(403).json({ error: 'invalid_tailnet_continuation' }); return;
  }

  if (pending.tailnet_key_id) {
    const keyId = pending.tailnet_key_id;
    const addresses = await admissionKeyNodeAddresses(config, keyId);
    const live = pendingEnrollment(token);
    if (!live || live.tailnet_key_id !== keyId) { pendingError(); return; }
    if (localNode === 'persisted') {
      if (!addresses || live.tailnet_recovering !== null) { pendingError(); return; }
      res.json({ state: 'joined', addresses }); return;
    }
    if (!addresses && live.tailnet_recovering === null && live.tailnet_key_box
      && (live.tailnet_key_expires_at ?? 0) > Date.now()) {
      res.json({ state: 'join', key: openAdmission(live.tailnet_key_box, proof, aad(keyId)) }); return;
    }
    // Fence finalization before retiring a spent, expired, or interrupted
    // admission. Persist the fence so recovery can retry after a lost reply.
    const fenced = db.prepare(`UPDATE engine_enrollments SET tailnet_recovering = 1
      WHERE id = ? AND continuation_token_hash = ? AND tailnet_key_id = ?
        AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`).run(pending.id, proofHash, keyId, now());
    if (fenced.changes !== 1) { pendingError(); return; }
    await revokeAdmissionKey(config, keyId);
    const retired = db.prepare(`UPDATE engine_enrollments SET tailnet_key_id = NULL,
      tailnet_key_box = NULL, tailnet_key_expires_at = NULL, tailnet_recovering = NULL
      WHERE id = ? AND continuation_token_hash = ? AND tailnet_key_id = ? AND tailnet_recovering = 1
        AND used_at IS NULL AND revoked_at IS NULL AND created_at > ?`).run(pending.id, proofHash, keyId, now());
    if (retired.changes !== 1) { pendingError(); return; }
  } else if (localNode === 'persisted') {
    pendingError(); return;
  }

  const expires = Math.min(Date.now() + TAILNET_KEY_TTL, pending.created_at + TTL);
  if (expires <= Date.now()) { pendingError(); return; }
  const grant = await issueAdmissionKey(config, expires, config.tag);
  const installed = db.prepare(`UPDATE engine_enrollments SET tailnet_key_id = ?,
    tailnet_key_box = ?, tailnet_key_expires_at = ? WHERE id = ? AND continuation_token_hash = ?
    AND tailnet_key_id IS NULL AND tailnet_recovering IS NULL AND used_at IS NULL AND revoked_at IS NULL
    AND created_at > ?`).run(grant.id, sealAdmission(grant.key, proof, aad(grant.id)), expires, pending.id, proofHash, now());
  if (installed.changes !== 1) {
    await expireAdmissionKey(config, grant.id);
    pendingError(); return;
  }
  res.json({ state: 'join', key: grant.key });
}

function transaction<T>(run: (db: ReturnType<typeof getDb>) => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = run(db);
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function revokeEngineEnrollment(id: string): Promise<boolean> {
  const row = transaction((db) => {
    const found = db.prepare(`UPDATE engine_enrollments SET revoked_at = COALESCE(revoked_at, ?), tailnet_key_box = NULL
      WHERE id = ? RETURNING tailnet_key_id, used_at`).get(Date.now(), id);
    if (found && found.used_at !== null) db.prepare('DELETE FROM self_host_endpoints WHERE id = ?').run(engineEndpointId(id));
    return found;
  });
  if (!row) return false;
  // A revoked device loses its dial credential immediately: any live
  // connection on the shared device-connection surface is kicked now, and a
  // later reconnect authenticates against the retired row and self-clears
  // with an authoritative 401 (spec 63).
  fleetConnections.closeDevice(id);
  if (row.used_at !== null) clearSelfHostEndpointCatalog(engineEndpointId(id));
  // A failed remote cleanup leaves a correctly fenced row for an Admin retry.
  // Retirement is graceful (see retireDeviceNode): the still-connected
  // device must survive long enough on the tailnet to learn its token died.
  if (typeof row.tailnet_key_id === 'string') {
    const config = engineHeadscaleConfig();
    if (!config) throw new Error('headscale_unavailable');
    await retireDeviceNode(config, row.tailnet_key_id);
  }
  getDb().prepare('DELETE FROM engine_enrollments WHERE id = ? AND revoked_at IS NOT NULL').run(id);
  publishEnrollments();
  await syncTailnetPolicyAfterChange();
  return true;
}

function tailnetOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || !/^http:\/\/[\d.]+:8192\/?$/.test(value)) return null;
  const url = new URL(value);
  return isTailnetIpv4(url.hostname) ? url.origin : null;
}

// The declared data-plane address must belong to the network the Hub runs
// in (spec 63 mode binding): tailnet on auth-on, LAN on auth-off. An address
// of the other family is not a device that skipped admission — it is wrong.
function dataPlaneOrigin(value: unknown): string | null {
  if (hubNetworkMode() === 'auth-off') {
    if (typeof value !== 'string' || !/^http:\/\/[\d.]+:8192\/?$/.test(value)) return null;
    const url = new URL(value);
    return isLanIpv4(url.hostname) ? url.origin : null;
  }
  return tailnetOrigin(value);
}

// Use a strict origin grammar before embedding the origin in a shell command.
export function engineHubOrigin(req: Request): string | null {
  try {
    const host = req.get('host') ?? '';
    if (!/^(?:[A-Za-z0-9.-]+|\[[a-fA-F0-9:]+\])(?::\d+)?$/.test(host)) return null;
    if (req.protocol !== 'http' && req.protocol !== 'https') return null;
    return new URL(`${req.protocol}://${host}`).origin;
  } catch { return null; }
}

export async function engineEnrollHandler(req: Request, res: Response) {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const pending = finalizeEnrollment(token);
  if (!pending) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
  if (pending.used_at !== null) {
    // The Hub committed this finalize but the device never saw the reply.
    // The continuation holder can replay the call and receive the same
    // Hub-generated device token again; nobody else can prove holdership.
    let replayed: string | null = null;
    const proof = req.get('x-engine-continuation') ?? '';
    try {
      if (pending.finalize_token_box && TOKEN.test(proof)) {
        replayed = openAdmission(pending.finalize_token_box, proof, pending.id);
      }
    } catch { replayed = null; }
    if (!replayed) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    // The replay returns the same credential; the dial address rides along
    // unchanged so a daemon that lost the first reply still learns it (63).
    let replayDial: string | null = null;
    try { replayDial = await resolveHubDialUrl(); } catch { replayDial = null; }
    res.json(replayDial ? { device_token: replayed, dial_url: replayDial } : { device_token: replayed });
    return;
  }
  const name = typeof req.body?.hostname === 'string' ? req.body.hostname.trim().slice(0, 120) : '';
  if (!name || !['Linux', 'macOS', 'Windows'].includes(req.body.platform)) { res.status(400).json({ error: 'invalid_device' }); return; }
  const profile = req.body.profile;
  // Legacy daemons may still report a display-only hardware family.
  if (profile !== undefined && (typeof profile !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(profile))) {
    res.status(400).json({ error: 'invalid_profile' }); return;
  }
  const monitorOnly = req.body?.monitorOnly === true;
  if (req.body?.monitorOnly !== undefined && typeof req.body.monitorOnly !== 'boolean') {
    res.status(400).json({ error: 'invalid_monitor_only' }); return;
  }
  // Spec 63 mode binding, data plane: a monitorOnly device omits the data
  // plane entirely on any network — declaring one alongside it is a contract
  // error. A device that forwards inference declares an address of the
  // network its Hub runs in: tailnet on auth-on, LAN on auth-off.
  let baseUrl: string | null = null;
  let dataToken: string | null = null;
  if (monitorOnly) {
    if (req.body.dataPlane !== undefined) {
      res.status(400).json({ error: 'invalid_data_plane' }); return;
    }
  } else {
    try { baseUrl = dataPlaneOrigin(req.body.dataPlane?.baseUrl); } catch { baseUrl = null; }
    const declared = req.body.dataPlane?.token;
    if (!baseUrl || typeof declared !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(declared)) {
      res.status(400).json({ error: 'invalid_data_plane' }); return;
    }
    dataToken = declared;
  }

  const hardware = req.body.hardware;
  if (hardware !== undefined) {
    // Inbound monitor/control credentials are retired: both surfaces ride the
    // device-initiated connection authenticated by the device token (spec 63).
    res.status(400).json({ error: 'invalid_hardware_credentials' }); return;
  }

  try {
    // The mode is authoritative: startup rejects an auth-off Hub that still
    // carries HUB_HEADSCALE_* (assertNetworkModeConfig), so under auth-off
    // the device surface treats the deployment as running zero tailnet.
    const config = hubNetworkMode() === 'auth-on' ? engineHeadscaleConfig() : null;
    if (config || pending.tailnet_key_id) {
      if (!config) throw new Error('headscale_unavailable');
      if (!pending.tailnet_key_id) {
        res.status(409).json({ error: 'tailnet_registration_unverified' }); return;
      }
      // A device that declared a data plane must own the exact address on the
      // admission's node; a monitorOnly device declares none, so the joined
      // node itself is the verification (spec 63).
      if (baseUrl !== null) {
        if (!await admissionKeyOwnsAddress(config, pending.tailnet_key_id, new URL(baseUrl).hostname)) {
          res.status(409).json({ error: 'tailnet_registration_unverified' }); return;
        }
      } else if ((await admissionKeyNodeAddresses(config, pending.tailnet_key_id)) === null) {
        res.status(409).json({ error: 'tailnet_registration_unverified' }); return;
      }
    }
  } catch {
    res.status(503).json({ error: 'headscale_unavailable' }); return;
  }
  // Spec 63 mode binding: the engine redeem response publishes the Hub's
  // tailnet dial address beside the device token on auth-on Hubs that manage
  // a Headscale. An auth-on Hub whose own dial address cannot be resolved is
  // misconfigured: say so before consuming the enrollment, exactly like the
  // fleet surface. auth-off publishes nothing.
  const publishesDial = hubNetworkMode() === 'auth-on';
  let hubDialAddress: string | null = null;
  try {
    hubDialAddress = await resolveHubDialUrl();
  } catch { hubDialAddress = null; }
  try {
    if (publishesDial && engineHeadscaleConfig() && !hubDialAddress) {
      res.status(503).json({ error: 'hub_dial_address_unavailable' }); return;
    }
  } catch {
    res.status(503).json({ error: 'headscale_unavailable' }); return;
  }
  let link: ReturnType<typeof engineInstanceConfig>;
  let headscale: ReturnType<typeof engineHeadscaleConfig>;
  try {
    link = engineInstanceConfig();
    // The mode is authoritative (see above): an auth-off Hub pairs devices
    // with zero tailnet involvement even in test environments that keep
    // leftover Headscale settings.
    headscale = hubNetworkMode() === 'auth-on' ? engineHeadscaleConfig() : null;
  }
  catch { res.status(503).json({ error: 'engine_link_unavailable' }); return; }
  // Spec 63: an auth-on redeem is bound to the continuation-verified
  // admission and the Hub instance identity, with or without a local bridge.
  // auth-off reds carry neither (there is nothing to join).
  const authBound = headscale !== null;
  if (authBound || link) {
    if (req.body.hubInstanceId !== hubInstanceIdentity() || pending.continuation_token_hash === null) {
      res.status(400).json({ error: 'invalid_pairing_hub' }); return;
    }
  } else if (req.body.hubInstanceId !== undefined || pending.continuation_token_hash !== null) {
    res.status(400).json({ error: 'invalid_pairing_hub' }); return;
  }
  const continuation = req.get('x-engine-continuation') ?? '';
  if ((authBound || link) && (!TOKEN.test(continuation) || !pending.continuation_token_hash
    || !verifiesContinuation(continuation, pending.continuation_token_hash))) {
    res.status(403).json({ error: 'invalid_tailnet_continuation' }); return;
  }
  // Trusted-LAN installers also persist a separate local proof before the
  // redeem. Old standalone clients may omit the proof, but cannot replay.
  const lanReplay = hubNetworkMode() === 'auth-off' && continuation !== '';
  if (lanReplay && (!TOKEN.test(continuation) || continuation === token)) {
    res.status(400).json({ error: 'invalid_enrollment_continuation' }); return;
  }
  if (pending.tailnet_recovering !== null) { res.status(409).json({ error: 'tailnet_admission_busy' }); return; }
  // The client-provided registration receipt retired with the enroll retry
  // ceremony; a device token is always Hub-generated (spec 63).
  if (req.body?.registrationReceipt !== undefined) {
    res.status(400).json({ error: 'invalid_registration_receipt' }); return;
  }
  // No readiness probe: the Hub can only reach the device through a
  // connection the device dials with the token this call returns, so the
  // first frame-plane connection is the liveness proof and the sampler
  // enforces snapshot freshness from then on (spec 63).
  // The device token is Hub-generated, returned once, and stored hashed only
  // (spec 63); the same credential authenticates the dialed connection.
  const deviceToken = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  // Keep the device token sealed to the installer proof for the enrollment TTL
  // so a lost reply does not strand a consumed enrollment (spec 63).
  const finalizeTokenBox = authBound || link || lanReplay ? sealAdmission(deviceToken, continuation, pending.id) : null;
  const id = transaction((db) => {
    const enrollment = db.prepare(`UPDATE engine_enrollments
      SET used_at = ?, device_id = ?, continuation_token_hash = NULL, tailnet_key_box = NULL,
        tailnet_key_expires_at = NULL, finalize_token_box = ?
      WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND tailnet_key_id IS ?
        AND tailnet_recovering IS NULL AND created_at > ? RETURNING id`)
      .get(now, pending.id, finalizeTokenBox, hash(token), pending.tailnet_key_id, now - TTL);
    if (typeof enrollment?.id !== 'string') return null;
    // The device row is the long-term credential and capability holder, the
    // structural twin of fleet_devices (spec 63); the enrollment row keeps
    // only enrollment-protocol state. An engine device shares the enrollment
    // id so endpoint ids, card ids and frame keys stay one stable identity.
    db.prepare(`INSERT INTO engine_devices
      (id, enrollment_id, name, platform, device_profile, token_hash, hardware_origin, hardware_hub_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(enrollment.id, enrollment.id, name, req.body.platform, profile ?? null, hash(deviceToken), baseUrl, link?.hubId ?? null);
    if (!monitorOnly) db.prepare(`INSERT INTO self_host_endpoints (id, name, base_url, api_key, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)`).run(engineEndpointId(enrollment.id), name, baseUrl, dataToken, now, now);
    return enrollment.id;
  });
  if (!id) { res.status(401).json({ error: 'invalid_enrollment_token' }); return; }
  clearSelfHostEndpointCatalog(engineEndpointId(id));
  publishEnrollments();
  await syncTailnetPolicyAfterChange();
  res.setHeader('Cache-Control', 'no-store');
  res.json(hubDialAddress ? { device_token: deviceToken, dial_url: hubDialAddress } : { device_token: deviceToken });
}

export function engineEnrollmentStatusHandler(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') ?? '')?.[1];
  const registered = token && getDb().prepare(`SELECT 1 FROM engine_devices d JOIN engine_enrollments e ON e.id = d.enrollment_id
    WHERE d.token_hash = ? AND e.used_at IS NOT NULL AND e.revoked_at IS NULL`).get(hash(token));
  res.sendStatus(registered ? 204 : 401);
}

export function engineServicesDocsHandler(req: Request, res: Response) {
  // Public static instructions only. Never read or serve a host's actual config.
  const file = req.params.file;
  if (file !== 'SKILL.md' && file !== 'config.schema.json') { res.sendStatus(404); return; }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type(file === 'SKILL.md' ? 'text/plain' : 'application/json');
  res.sendFile(path.join(path.dirname(scriptPath), 'services', file));
}

export function engineEnrollScriptHandler(req: Request, res: Response) {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  const pending = installerEnrollment(token);
  if (!pending) { res.status(403).json({ error: 'invalid_enrollment_token' }); return; }
  const origin = engineHubOrigin(req);
  if (!origin) { res.status(400).json({ error: 'invalid_origin' }); return; }
  let loginUrl: string | undefined;
  let link: ReturnType<typeof engineInstanceConfig>;
  let headscale: ReturnType<typeof engineHeadscaleConfig>;
  try {
    // The mode is authoritative: an auth-off Hub ships the zero-tailnet
    // installer even in environments that keep leftover Headscale settings.
    headscale = hubNetworkMode() === 'auth-on' ? engineHeadscaleConfig() : null;
    loginUrl = headscale?.loginUrl; link = engineInstanceConfig();
  }
  catch { res.status(503).json({ error: 'headscale_unavailable' }); return; }
  if (link && (!loginUrl || !origin.startsWith('https://'))) {
    res.status(503).json({ error: 'managed_pairing_requires_https_headscale' }); return;
  }
  // Spec 63 mode binding: an auth-on Hub ships the pairing installer — the
  // device joins through its embedded node and the continuation protocol,
  // with or without a local bridge. An auth-off Hub ships the LAN installer:
  // zero tailnet, LAN data plane, no admission step.
  const pairingFlow = headscale !== null;
  res.setHeader('Cache-Control', 'no-store');
  const vars = {
    HUB_ENGINE_HUB_URL: origin, HUB_ENGINE_ENROLL_TOKEN: token,
    HUB_HEADSCALE_LOGIN_URL: loginUrl ?? '',
    HUB_ENGINE_HUB_INSTANCE_ID: pairingFlow ? hubInstanceIdentity() : '',
    HUB_ENGINE_ENROLLMENT_ID: pairingFlow ? pending.id : '',
  };
  if (req.query.shell === 'powershell') {
    const lines = Object.entries(vars).map(([key, value]) => `$env:${key}='${value.replaceAll("'", "''")}'`);
    res.type('text/plain').send(lines.join('\n') + '\n' + fs.readFileSync(path.join(path.dirname(scriptPath), 'enroll.ps1'), 'utf8'));
    return;
  }
  const lines = Object.entries(vars).map(([key, value]) => `${key}='${value.replaceAll("'", "'\\''")}'`);
  res.type('text/x-shellscript').send(
    `#!/usr/bin/env bash\n${lines.join('\n')}\n`
    + fs.readFileSync(path.join(path.dirname(scriptPath), 'enroll-macos.sh'), 'utf8')
    + fs.readFileSync(pairingFlow ? managedScriptPath : scriptPath, 'utf8'));
}

// The installer compares the digest of the published representation (gzip
// when available). Cache by file identity so HEAD does not rehash on each run.
const engineArtifactDigests = new Map<string, { identity: string; sha256: string }>();

export function engineBinaryHandler(req: Request, res: Response) {
  const token = typeof req.query.token === 'string' ? req.query.token : '';
  if (!installerEnrollment(token)) { res.status(403).json({ error: 'invalid_enrollment_token' }); return; }
  const arch = req.query.arch;
  if (arch !== 'amd64' && arch !== 'arm64') { res.status(400).json({ error: 'invalid_arch' }); return; }
  const os = req.query.os ?? 'linux';
  if (os !== 'linux' && os !== 'darwin' && os !== 'windows') { res.status(400).json({ error: 'invalid_os' }); return; }
  const base = path.resolve(process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data'), 'hub-engine-daemon', `hub-engine-daemon-${os}-${arch}${os === 'windows' ? '.exe' : ''}`);
  // Preview publishes stripped binaries with deterministic gzip sidecars. The
  // installer transparently expands them; Range requests let curl resume a
  // timed-out transfer without retransmitting the bytes already received.
  const compressed = `${base}.gz`;
  const binary = fs.existsSync(compressed) ? compressed : base;
  try {
    const stat = fs.statSync(binary, { bigint: true });
    if (!stat.isFile()) { res.status(503).json({ error: 'binary_unavailable' }); return; }
    const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    let artifact = engineArtifactDigests.get(binary);
    if (artifact?.identity !== identity) {
      artifact = { identity, sha256: crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex') };
      engineArtifactDigests.set(binary, artifact);
    }
    res.setHeader('X-Engine-Artifact-SHA256', artifact.sha256);
  } catch {
    res.status(503).json({ error: 'binary_unavailable' }); return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type(binary === compressed ? 'application/gzip' : 'application/octet-stream').sendFile(binary);
}
