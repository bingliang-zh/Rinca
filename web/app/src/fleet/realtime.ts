export type FleetNoticeTopic = { kind: 'workspaces' | 'devices' | 'replies' }
  | { kind: 'layout'; workspace: string }
  | { kind: 'sessions'; device: string };
type Topic = FleetNoticeTopic | { kind: 'session'; device: string; session: string; mode: 'chat' | 'terminal'; cursor?: number; terminalStream?: string };
type Operation = 'session.abort' | 'terminal.input' | 'terminal.resize' | 'ui.enable' | 'ui.respond';
export type FleetStreamError = { status: number; code: string };
type Listener = { ready: () => void; event: (event: unknown, ack: () => void) => void; end: (error: FleetStreamError) => void };
type Subscription = Listener & { topic: () => Topic | null; id?: string; readyState: boolean; attempts: number; retryAt: number; lastError?: string };
type Pending = { finish: (error: Error | null, value?: unknown) => void };

const retryDelay = (attempt: number) => Math.min(1000 * 2 ** Math.min(attempt, 4), 10_000);
const failure = (status: number, code: string) => Object.assign(new Error(`Fleet operation failed (${code})`), { status, code });
const disconnected = { status: 503, code: 'connection_lost' };
const noop = () => {};
const retryScheduleListeners = new Set<() => void>();

export function fleetOutcomeUnknown(error: unknown): boolean {
  const cause = error as { status?: number; code?: string } | null;
  if (cause?.code === 'not_forwarded') return false;
  return cause?.code === 'outcome_unknown' || !cause?.status || cause.status >= 500;
}

/** Owns the only browser transport for this Fleet tab and API key. */
class FleetRealtime {
  private socket?: WebSocket;
  private fetching?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private socketRetryAt?: number;
  private watchdog?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  private sequence = 0;
  private subscriptions = new Set<Subscription>();
  private active = new Map<string, Subscription>();
  private pending = new Map<string, Pending>();
  private notices = new Map<string, { listeners: Set<Listener>; stop: () => void; ready: boolean }>();

  constructor(private readonly token: string, private readonly release: () => void) {}

  get retryAt(): number | undefined { return this.socketRetryAt; }

  private setSocketRetryAt(retryAt: number | undefined) {
    if (this.socketRetryAt === retryAt) return;
    this.socketRetryAt = retryAt;
    for (const listener of retryScheduleListeners) listener();
  }

  subscribe(topic: () => Topic | null, listener: Listener): () => void {
    const sub: Subscription = { ...listener, topic, readyState: false, attempts: 0, retryAt: 0 };
    this.subscriptions.add(sub);
    if (this.socket?.readyState === WebSocket.OPEN) { this.attach(sub); this.scheduleTopics(); }
    else if (!this.timer && !this.fetching && !this.socket) void this.connect();
    return () => {
      if (!this.subscriptions.delete(sub)) return;
      if (sub.id) { this.active.delete(sub.id); this.send({ type: 'unsubscribe', id: sub.id }); }
      queueMicrotask(() => { if (!this.subscriptions.size) this.dispose(); });
    };
  }

  watchNotice(topic: FleetNoticeTopic, listener: Listener): () => void {
    const key = JSON.stringify(topic);
    let notice = this.notices.get(key);
    if (!notice) {
      const group = { listeners: new Set<Listener>(), stop: noop, ready: false };
      this.notices.set(key, group);
      group.stop = this.subscribe(() => topic, {
        ready: () => { group.ready = true; for (const consumer of group.listeners) consumer.ready(); },
        event: (event, ack) => { for (const consumer of group.listeners) consumer.event(event, ack); },
        end: error => { group.ready = false; for (const consumer of group.listeners) consumer.end(error); },
      });
      notice = group;
    }
    const group = notice;
    group.listeners.add(listener);
    if (group.ready) listener.ready();
    return () => {
      group.listeners.delete(listener);
      if (!group.listeners.size) { this.notices.delete(key); group.stop(); }
    };
  }

  request(op: Operation, device: string, session: string, params: object, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted || this.socket?.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 512 * 1024 || this.pending.size >= 32) {
      return Promise.reject(failure(503, 'not_forwarded'));
    }
    const id = String(++this.sequence);
    return new Promise((resolve, reject) => {
      const abort = () => finish(failure(503, 'outcome_unknown'));
      const timer = setTimeout(abort, 20_000);
      const finish = (error: Error | null, value?: unknown) => {
        this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      this.pending.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      if (!this.send({ type: 'request', id, op, device, session, params })) finish(failure(503, 'not_forwarded'));
    });
  }

  private armWatchdog(socket: WebSocket) {
    clearTimeout(this.watchdog);
    // The server sends a small application heartbeat in addition to WS pings.
    this.watchdog = setTimeout(() => socket.close(), socket.readyState === WebSocket.OPEN ? 65_000 : 12_000);
  }

  private async connect() {
    const controller = new AbortController();
    this.fetching = controller;
    const deadline = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch('/api/fleet/browser/ticket', { method: 'POST', mode: 'same-origin', referrerPolicy: 'origin', cache: 'no-store', signal: controller.signal,
        headers: this.token ? { Authorization: `Bearer ${this.token}` } : {} });
      if (!res.ok) throw Error(`Fleet ticket unavailable (${res.status})`);
      const { ticket } = await res.json();
      if (this.fetching !== controller || !this.subscriptions.size) return;
      if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw Error('Invalid Fleet ticket');
      const url = new URL('/api/fleet/browser/connect', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url, ['fleet.v1', `ticket.${ticket}`]);
      this.socket = socket;
      this.armWatchdog(socket);
      socket.onopen = () => {
        if (this.socket !== socket) return;
        if (socket.protocol !== 'fleet.v1') { socket.close(); return; }
        this.attempts = 0; this.armWatchdog(socket);
        for (const sub of this.subscriptions) { sub.retryAt = 0; this.attach(sub); }
        this.scheduleTopics();
      };
      socket.onmessage = ({ data }) => {
        if (this.socket !== socket || typeof data !== 'string') return;
        this.armWatchdog(socket);
        this.receive(data, socket);
      };
      socket.onclose = () => {
        if (this.socket !== socket) return;
        clearTimeout(this.watchdog);
        this.socket = undefined;
        this.connectionLost();
      };
    } catch {
      if (this.fetching === controller) this.connectionLost();
    } finally {
      clearTimeout(deadline);
      if (this.fetching === controller) this.fetching = undefined;
    }
  }

  private connectionLost() {
    this.active.clear();
    for (const call of this.pending.values()) call.finish(failure(503, 'outcome_unknown'));
    for (const sub of this.subscriptions) {
      sub.id = undefined; sub.readyState = false;
      this.notifyEnd(sub, disconnected);
    }
    clearTimeout(this.timer); this.timer = undefined;
    if (!this.subscriptions.size) { this.setSocketRetryAt(undefined); return; }
    const delay = retryDelay(this.attempts++);
    const retryAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.setSocketRetryAt(undefined);
      void this.connect();
    }, delay);
    this.setSocketRetryAt(retryAt);
  }

  private attach(sub: Subscription) {
    const topic = sub.topic();
    // A terminal waits for locally staged emulator writes before resuming.
    if (topic === null) { sub.retryAt = Date.now() + 1000; return; }
    const id = String(++this.sequence);
    sub.id = id; this.active.set(id, sub);
    if (!this.send({ type: 'subscribe', id, topic })) this.socket?.close();
  }

  private scheduleTopics() {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    let next = Infinity;
    for (const sub of this.subscriptions) if (!sub.id) next = Math.min(next, sub.retryAt);
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      for (const sub of this.subscriptions) if (!sub.id && sub.retryAt <= now) this.attach(sub);
      this.scheduleTopics();
    }, Math.max(0, next - Date.now()));
  }

  private notifyEnd(sub: Subscription, error: FleetStreamError) {
    if (sub.lastError === error.code) return;
    sub.lastError = error.code; sub.end(error);
  }

  private receive(raw: string, socket: WebSocket) {
    let frame;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!frame || typeof frame !== 'object' || typeof frame.id !== 'string') return;
    const { id, type, status, code } = frame;
    if (type === 'result') {
      this.pending.get(id)?.finish(frame.ok ? null : failure(status, code), frame.result);
      return;
    }
    const sub = this.active.get(id);
    if (!sub) return;
    if (type === 'ready') {
      sub.readyState = true; sub.attempts = 0; sub.lastError = undefined;
      sub.ready();
    } else if (type === 'event' && sub.readyState) {
      const seq = frame.seq;
      sub.event(frame.event, Number.isSafeInteger(seq) ? () => {
        if (this.socket === socket && sub.id === id) this.send({ type: 'ack', id, seq });
      } : noop);
    } else if (type === 'end') {
      this.active.delete(id); sub.id = undefined; sub.readyState = false;
      sub.retryAt = Date.now() + retryDelay(sub.attempts++);
      this.notifyEnd(sub, { status, code });
      this.scheduleTopics();
    }
  }

  private send(frame: object): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    try { this.socket.send(JSON.stringify(frame)); return true; } catch { return false; }
  }

  private dispose() {
    this.release();
    clearTimeout(this.timer); clearTimeout(this.watchdog);
    this.setSocketRetryAt(undefined);
    this.fetching?.abort(); this.fetching = undefined;
    const socket = this.socket; this.socket = undefined;
    socket?.close();
    for (const call of this.pending.values()) call.finish(failure(503, 'outcome_unknown'));
  }
}

const clients = new Map<string, FleetRealtime>();
export function fleetRealtime(token: string): FleetRealtime {
  let client = clients.get(token);
  if (!client) {
    client = new FleetRealtime(token, () => { if (clients.get(token) === client) clients.delete(token); });
    clients.set(token, client);
  }
  return client;
}

export function getFleetConnectionRetryAt(token: string): number | undefined {
  return clients.get(token)?.retryAt;
}

export function subscribeToFleetRetrySchedule(listener: () => void): () => void {
  retryScheduleListeners.add(listener);
  return () => { retryScheduleListeners.delete(listener); };
}

export function requestFleetOperation(token: string, op: Operation, device: string, session: string, params: object, signal?: AbortSignal): Promise<unknown> {
  return clients.get(token)?.request(op, device, session, params, signal) ?? Promise.reject(failure(503, 'not_forwarded'));
}
