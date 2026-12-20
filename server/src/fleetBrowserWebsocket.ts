import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { getApiKeyById, onApiKeyChange, TRUSTED_LAN_API_KEY_ID } from './auth';
import { fleetConnections, type FleetConnection, type FleetSessionEvent } from './fleetConnections';
import { watchFleetNotice, type FleetNotice } from './fleetBrowserEvents';
import { ownsFleetDevice } from './fleetDevices';
import { ownsFleetWorkspace } from './fleetWorkspaces';
import { paths } from './paths';
import { isTrustedLanMode } from './trustedLanMode';

const PROTOCOL = 'fleet.v1';
const KiB = 1024, MiB = 1024 * KiB;
const TICKET_LIFETIME = 30_000, MAX_TICKETS = 4096;
const tickets = new Map<string, { owner: string; origin: string; expires: number }>();
const clients = new Set<WebSocket>();
const ownerEnabled = (owner: string) => owner === TRUSTED_LAN_API_KEY_ID ? isTrustedLanMode() : !!getApiKeyById(owner)?.enabled;

function sameOrigin(origin: string | undefined, host: string | undefined, site: string | undefined): origin is string {
  if (!origin || !host || (site && site !== 'same-origin')) return false;
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && origin === parsed.origin
      && new URL(`${parsed.protocol}//${host}`).origin === origin;
  } catch { return false; }
}

export function issueFleetBrowserTicket(req: Request, res: Response): void {
  const owner = req.apiKey?.id, origin = req.get('origin');
  res.setHeader('Cache-Control', 'no-store');
  if (!owner || !sameOrigin(origin, req.get('host'), req.get('sec-fetch-site'))) { res.sendStatus(403); return; }
  const now = Date.now();
  for (const [token, entry] of tickets) {
    if (entry.expires > now) break;
    tickets.delete(token);
  }
  if (tickets.size >= MAX_TICKETS) { res.sendStatus(503); return; }
  const ticket = randomBytes(32).toString('base64url');
  tickets.set(ticket, { owner, origin, expires: now + TICKET_LIFETIME });
  res.json({ ticket });
}

export function closeFleetBrowserSockets(): void {
  tickets.clear();
  for (const client of clients) client.close(1001, 'Server shutdown');
}

export function registerFleetBrowserUpgrade(server: Server): void {
  const ws = new WebSocketServer({ noServer: true, maxPayload: 2 * MiB,
    handleProtocols: protocols => protocols.has(PROTOCOL) ? PROTOCOL : false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== paths.fleet.browser.connect) return;
    const { origin, host } = req.headers, fetchSite = req.headers['sec-fetch-site'];
    const protocols = req.headers['sec-websocket-protocol']?.split(',').map(item => item.trim());
    const token = protocols?.find(item => /^ticket\.[A-Za-z0-9_-]{43}$/.test(item))?.slice(7);
    const entry = token ? tickets.get(token) : undefined;
    if (!entry || entry.expires <= Date.now() || !protocols?.includes(PROTOCOL) ||
        !sameOrigin(origin, host, typeof fetchSite === 'string' ? fetchSite : undefined) ||
        entry.origin !== origin || !ownerEnabled(entry.owner)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    tickets.delete(token!);
    ws.handleUpgrade(req, socket, head, client => attach(client, entry.owner));
  });
}

type TerminalFlow = {
  next: number; bytes: number; flightBytes: number;
  queue: Array<{ seq: number; raw: string; bytes: number }>;
  flight: Map<number, number>;
};
type Subscription = {
  id: string; ready: boolean; stop?: () => void;
  device?: string; session?: string; connection?: FleetConnection;
  preReady: string[]; preReadyBytes: number;
  terminal?: TerminalFlow;
};

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validSession = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 256;
const validSize = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

function attach(client: WebSocket, owner: string): void {
  clients.add(client);
  const subscriptions = new Map<string, Subscription>();
  const pending = new Set<string>();
  const terminalQueue = new Set<Subscription>();
  let terminalBytes = 0, terminalFlightBytes = 0, flushHandle: NodeJS.Immediate | undefined;
  let alive = true, actionBudget = 100, budgetTime = Date.now();
  const isOpen = () => client.readyState === WebSocket.OPEN;
  const isCurrent = (sub: Subscription) => isOpen() && subscriptions.get(sub.id) === sub;
  const sendRaw = (raw: string) => {
    if (!isOpen()) return;
    if (client.bufferedAmount > 2 * MiB) { client.terminate(); return; }
    client.send(raw, error => { if (error) client.terminate(); else schedule(); });
  };
  const send = (frame: object) => sendRaw(JSON.stringify(frame));
  const remove = (sub: Subscription) => {
    subscriptions.delete(sub.id);
    terminalQueue.delete(sub);
    if (sub.terminal) {
      terminalBytes -= sub.terminal.bytes;
      terminalFlightBytes -= sub.terminal.flightBytes;
    }
    sub.stop?.();
    schedule();
  };
  const end = (sub: Subscription, status: number, code: string) => {
    if (!isCurrent(sub)) return;
    remove(sub);
    send({ type: 'end', id: sub.id, status, code });
  };
  function schedule() {
    if (flushHandle || !terminalQueue.size || !isOpen()) return;
    flushHandle = setImmediate(() => {
      flushHandle = undefined;
      let sent = 0;
      const queuedAgain: Subscription[] = [];
      for (const sub of terminalQueue) {
        // Reserve the WebSocket buffer for Chat/UI and subscription control.
        if (client.bufferedAmount > 128 * KiB || sent === 4) break;
        const flow = sub.terminal!, item = flow.queue[0];
        if (!item || !sub.ready || flow.flight.size >= 64 ||
            (flow.flightBytes && flow.flightBytes + item.bytes > 256 * KiB) || terminalFlightBytes + item.bytes > MiB) continue;
        flow.queue.shift(); flow.flight.set(item.seq, item.bytes);
        flow.flightBytes += item.bytes; terminalFlightBytes += item.bytes;
        terminalQueue.delete(sub);
        // Requeue after this pass even if the Set iterator would see it again.
        if (flow.queue.length) queuedAgain.push(sub);
        sendRaw(item.raw);
        sent++;
      }
      for (const sub of queuedAgain) terminalQueue.add(sub);
      if (sent === 4 && client.bufferedAmount <= 128 * KiB) schedule();
    });
  }

  function publish(sub: Subscription, event: FleetSessionEvent) {
    if (!isCurrent(sub)) return;
    if (event.type === 'deleted') { end(sub, 404, 'session_not_found'); return; }
    const flow = sub.terminal;
    if (event.type === 'terminal' && flow) {
      const seq = ++flow.next, raw = JSON.stringify({ type: 'event', id: sub.id, seq, event }), bytes = Buffer.byteLength(raw);
      if (bytes > MiB || flow.bytes + bytes > 7 * MiB || terminalBytes + bytes > 16 * MiB || flow.queue.length + flow.flight.size >= 1024) {
        end(sub, 503, 'terminal_backpressure'); return;
      }
      flow.bytes += bytes; terminalBytes += bytes;
      flow.queue.push({ seq, raw, bytes });
      terminalQueue.add(sub); schedule();
    } else if (event.type !== 'terminal' && !flow) {
      const raw = JSON.stringify({ type: 'event', id: sub.id, event });
      if (sub.ready) sendRaw(raw);
      else {
        sub.preReadyBytes += Buffer.byteLength(raw);
        if (sub.preReadyBytes > 256 * KiB || sub.preReady.length >= 64) { end(sub, 503, 'session_unavailable'); return; }
        sub.preReady.push(raw);
      }
    }
  }

  function ready(sub: Subscription) {
    sub.ready = true;
    send({ type: 'ready', id: sub.id });
    for (const raw of sub.preReady.splice(0)) sendRaw(raw);
    schedule();
  }

  async function subscribe(id: string, topic: Record<string, any> | undefined) {
    if (subscriptions.has(id)) return;
    if (subscriptions.size >= 256) { send({ type: 'end', id, status: 429, code: 'subscription_limit' }); return; }
    const sub: Subscription = { id, ready: false, preReady: [], preReadyBytes: 0 };
    subscriptions.set(id, sub);
    try {
      const kind = topic?.kind;
      let notice: FleetNotice;
      if (kind === 'workspaces' || kind === 'devices' || kind === 'replies') notice = { kind };
      else if (kind === 'layout' && validId(topic?.workspace)) {
        if (!ownsFleetWorkspace(owner, topic.workspace)) { end(sub, 404, 'workspace_not_found'); return; }
        notice = { kind, workspace: topic.workspace };
      } else if (topic && (kind === 'sessions' || kind === 'session') && typeof topic.device === 'string' && topic.device.length <= 128) {
        if (!ownsFleetDevice(owner, topic.device)) { end(sub, 404, 'device_not_found'); return; }
        if (kind === 'sessions') notice = { kind, device: topic.device };
        else {
          const { device, session, mode, cursor = 0, terminalStream } = topic;
          if (!validSession(session) || (mode !== 'chat' && mode !== 'terminal') ||
              !Number.isSafeInteger(cursor) || cursor < 0 ||
              (terminalStream !== undefined && (typeof terminalStream !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(terminalStream)))) {
            end(sub, 400, 'invalid_subscription'); return;
          }
          const connection = fleetConnections.get(device);
          if (!connection?.subscribeSession) { end(sub, 503, 'device_unavailable'); return; }
          sub.device = device; sub.session = session; sub.connection = connection;
          if (mode === 'terminal') sub.terminal = { next: 0, bytes: 0, flightBytes: 0, queue: [], flight: new Map() };
          const stop = await connection.subscribeSession(session, { mode, cursor, terminalStream }, event => publish(sub, event), () => end(sub, 503, 'device_unavailable'));
          if (!isCurrent(sub)) { stop(); return; }
          sub.stop = stop; ready(sub);
          return;
        }
      } else { end(sub, 400, 'invalid_subscription'); return; }
      sub.stop = watchFleetNotice(owner, notice, event => send({ type: 'event', id, event }));
      ready(sub);
    } catch (error) {
      const missing = (error as { code?: string }).code === 'not_found';
      end(sub, missing ? 404 : 503, missing ? 'session_not_found' : 'session_unavailable');
    }
  }

  async function request(frame: Record<string, any>, id: string) {
    const reject = (status: number, code: string) => send({ type: 'result', id, ok: false, status, code });
    const { op, device, session, params = {} } = frame;
    if (pending.has(id)) return;
    const now = Date.now();
    actionBudget = Math.min(100, actionBudget + Math.max(0, now - budgetTime) / 10); budgetTime = now;
    if (pending.size >= 32 || actionBudget < 1) { reject(429, 'not_forwarded'); return; }
    actionBudget--;
    if (typeof device !== 'string' || device.length > 128 || !validSession(session) || !params || typeof params !== 'object') {
      reject(400, 'not_forwarded'); return;
    }
    const terminal = op === 'terminal.input' || op === 'terminal.resize';
    const connection = fleetConnections.get(device);
    if (!connection || ![...subscriptions.values()].some(sub => sub.ready && sub.device === device && sub.session === session &&
        sub.connection === connection && !!sub.terminal === terminal)) { reject(503, 'not_forwarded'); return; }
    const { data, cols, rows, dialogId, value } = params;
    let run: (() => Promise<unknown>) | undefined;
    if (op === 'terminal.input' && connection.terminalInput && typeof data === 'string' && Buffer.byteLength(data) <= 16384) {
      run = () => connection.terminalInput!(session, data);
    } else if (op === 'terminal.resize' && connection.terminalResize && validSize(cols, 2, 500) && validSize(rows, 2, 300)) {
      run = () => connection.terminalResize!(session, cols, rows);
    } else if (op === 'session.abort' && connection.abortSession) {
      run = () => connection.abortSession!(session);
    } else if (op === 'ui.enable' && connection.enableSessionUi) {
      run = () => connection.enableSessionUi!(session);
    } else if (op === 'ui.respond' && connection.respondSessionUi && typeof dialogId === 'string' && dialogId.length <= 128 &&
        (value === null || typeof value === 'boolean' || (typeof value === 'string' && Buffer.byteLength(value) <= 262144))) {
      run = () => connection.respondSessionUi!(session, dialogId, value);
    }
    if (!run) { reject(400, 'not_forwarded'); return; }
    pending.add(id);
    try { send({ type: 'result', id, ok: true, result: await run() }); }
    catch (error) {
      const { code } = error as { code?: string };
      if (code === 'conflict') reject(409, 'conflict');
      else if (code === 'not_forwarded' || code === 'invalid_request' || code === 'not_found') reject(503, 'not_forwarded');
      else reject(503, 'outcome_unknown');
    } finally { pending.delete(id); }
  }

  client.on('message', (data, binary) => {
    if (!isOpen()) return;
    let frame: Record<string, any>;
    try { if (binary) throw Error(); frame = JSON.parse(data.toString()); }
    catch { client.close(1003, 'Expected JSON'); return; }
    const id = frame?.id;
    if (!validId(id)) return;
    const sub = subscriptions.get(id);
    if (frame.type === 'subscribe') void subscribe(id, frame.topic);
    else if (frame.type === 'unsubscribe' && sub) remove(sub);
    else if (frame.type === 'request') void request(frame, id);
    else if (frame.type === 'ack' && sub?.terminal) {
      const flow = sub.terminal, size = flow.flight.get(frame.seq);
      if (size === undefined) return;
      flow.flight.delete(frame.seq); flow.bytes -= size; flow.flightBytes -= size;
      terminalBytes -= size; terminalFlightBytes -= size;
      schedule();
    }
  });
  const unwatch = onApiKeyChange(owner, () => { if (!ownerEnabled(owner)) client.close(1008, 'Unauthorized'); });
  const heartbeat = setInterval(() => {
    if (!alive) { client.terminate(); return; }
    alive = false; client.ping(); send({ type: 'heartbeat' });
  }, 30_000);
  heartbeat.unref();
  client.on('pong', () => { alive = true; });
  client.on('error', () => client.terminate());
  client.on('close', () => {
    clients.delete(client); unwatch(); clearInterval(heartbeat); if (flushHandle) clearImmediate(flushHandle);
    for (const sub of subscriptions.values()) remove(sub);
  });
}
