import { randomUUID } from 'node:crypto';
import type { FleetSessionEvent, FleetSessionStream } from './fleetConnections';

function validUi(ui: any): ui is { revision: number; prompt: Record<string, unknown> | null } {
  if (!ui || !Number.isSafeInteger(ui.revision) || ui.revision < 0 || Buffer.byteLength(JSON.stringify(ui)) > 128 * 1024) return false;
  const p = ui.prompt;
  if (p === null) return true;
  if (!p || typeof p !== 'object' || !['component', 'select', 'confirm', 'input', 'editor'].includes(p.kind) || typeof p.id !== 'string' || p.id.length > 128 || typeof p.title !== 'string') return false;
  if (p.kind === 'component' && typeof p.componentId !== 'string') return false;
  for (const key of ['options', 'lines']) if (p[key] !== undefined && (!Array.isArray(p[key]) || p[key].length > 2000 || !p[key].every((value: unknown) => typeof value === 'string'))) return false;
  for (const key of ['description', 'message', 'placeholder', 'prefill', 'url']) if (p[key] !== undefined && typeof p[key] !== 'string') return false;
  for (const key of ['auth', 'secret']) if (p[key] !== undefined && typeof p[key] !== 'boolean') return false;
  if (p.search !== undefined && (!p.search || typeof p.search.query !== 'string' || typeof p.search.canChangeScope !== 'boolean')) return false;
  return true;
}

export function createFleetPiRpc(send: (message: string) => void) {
  const notForwarded = () => Object.assign(new Error('Device unavailable'), { code: 'not_forwarded' });
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const streams = new Map<string, { mode: FleetSessionStream['mode']; onEvent: (event: FleetSessionEvent) => void; onClose: () => void }>();
  const lateSubscriptions = new Map<string, string>();
  let closed = false;
  function unsubscribe(subscription: string): void {
    if (closed) return;
    try { send(JSON.stringify({ v: 1, type: 'request', id: randomUUID(), op: 'session.unsubscribe', params: { subscription } })); }
    catch { /* The Gateway also releases subscriptions on socket close. */ }
  }
  function request(op: string, params: object, subscription?: string): Promise<unknown> {
    if (closed || pending.size >= 32) return Promise.reject(notForwarded());
    const id = randomUUID();
    const timeoutMs = subscription || op === 'sessions.create' ? 45_000 : 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        // Pi may still be starting. A late successful attach must be released
        // again even if the initial unsubscribe reached the Gateway too early.
        if (subscription) {
          if (lateSubscriptions.size >= 128) lateSubscriptions.delete(lateSubscriptions.keys().next().value!);
          lateSubscriptions.set(id, subscription);
        }
        console.warn(`[hub] Fleet RPC timeout: op=${op} timeoutMs=${timeoutMs}`);
        reject(new Error('Device timeout'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { send(JSON.stringify({ v: 1, type: 'request', id, op, params })); }
      catch { clearTimeout(timer); pending.delete(id); reject(notForwarded()); }
    });
  }
  return {
    requestState(): Promise<unknown> { return request('pi.get_state', {}); },
    sessionSnapshot(session: string, before?: string, reference?: string): Promise<unknown> { return request('session.snapshot', { session, before, reference }); },
    sessionImage(session: string, image: string, offset: number): Promise<unknown> { return request('session.image', { session, image, offset }); },
    releaseSession(session: string, reference: string): Promise<unknown> { return request('session.release', { session, reference }); },
    sessionModels(session: string): Promise<unknown> { return request('session.models', { session }); },
    setSessionModel(session: string, provider: string, model: string): Promise<unknown> { return request('session.set_model', { session, provider, model }); },
    abortSession(session: string): Promise<unknown> { return request('session.abort', { session }); },
    enableSessionUi(session: string): Promise<unknown> { return request('session.ui_enable', { session }); },
    respondSessionUi(session: string, dialogId: string, value: string | boolean | null): Promise<unknown> { return request('session.ui_response', { session, dialogId, value }); },
    terminalRead(session: string, cursor: number, wait = 0): Promise<unknown> { return request('session.terminal_read', { session, cursor, wait }); },
    terminalInput(session: string, data: string): Promise<unknown> { return request('session.terminal_input', { session, data }); },
    terminalResize(session: string, cols: number, rows: number): Promise<unknown> { return request('session.terminal_resize', { session, cols, rows }); },
    async subscribeSession(session: string, stream: FleetSessionStream, onEvent: (event: FleetSessionEvent) => void, onClose: () => void): Promise<() => void> {
      if (streams.size >= 128) throw Error('Too many session streams');
      const subscription = randomUUID();
      streams.set(subscription, { mode: stream.mode, onEvent, onClose });
      const stop = () => {
        if (streams.delete(subscription)) unsubscribe(subscription);
      };
      try { await request('session.subscribe', { session, subscription, ...stream }, subscription); return stop; }
      catch (error) { stop(); throw error; }
    },
    promptSession(session: string, message: string): Promise<unknown> { return request('session.prompt', { session, message }); },
    closeSession(session: string): Promise<unknown> { return request('session.close', { session }); },
    createSession(): Promise<unknown> { return request('sessions.create', {}); },
    deleteSession(session: string): Promise<unknown> { return request('sessions.delete', { session }); },
    listSessions(params: { cursor?: string; limit?: number }): Promise<unknown> { return request('sessions.list', params); },
    kanbanMove(params: { session: string; column: string; before?: string }): Promise<unknown> { return request('kanban.move', { ...params }); },
    kanbanOrder(params: { column: string; ids: string[] }): Promise<unknown> { return request('kanban.order', { ...params }); },
    receive(raw: string): void {
      let response: any;
      try { response = JSON.parse(raw); } catch { return; }
      if (response?.v === 1 && response.type === 'event' && response.op === 'session.event') {
        const stream = streams.get(response.subscription), event = response.event;
        if (stream && event?.type === 'deleted') { streams.delete(response.subscription); stream.onEvent({ type: 'deleted' }); }
        if (stream?.mode === 'chat' && event?.type === 'changed') stream.onEvent({ type: 'changed' });
        if (stream?.mode === 'chat' && event?.type === 'ui' && validUi(event.ui)) stream.onEvent({ type: 'ui', ui: event.ui });
        if (stream?.mode === 'terminal' && event?.type === 'terminal' && Number.isSafeInteger(event.cursor) && event.cursor >= 0 &&
          typeof event.data === 'string' && typeof event.reset === 'boolean' && typeof event.stream === 'string' && event.stream.length <= 64) {
          stream.onEvent({ type: 'terminal', cursor: event.cursor, data: event.data, reset: event.reset, stream: event.stream, ...(event.exited === true ? { exited: true } : {}), ...(event.replayComplete === true ? { replayComplete: true } : {}) });
        }
        return;
      }
      if (response?.v !== 1 || response.type !== 'response' || typeof response.id !== 'string' || typeof response.ok !== 'boolean') return;
      const call = pending.get(response.id);
      if (!call) {
        const subscription = lateSubscriptions.get(response.id);
        if (subscription) {
          lateSubscriptions.delete(response.id);
          if (response.ok) unsubscribe(subscription);
        }
        return;
      }
      pending.delete(response.id); clearTimeout(call.timer);
      if (response.ok && response.result && typeof response.result === 'object') call.resolve(response.result);
      else call.reject(Object.assign(new Error('Device request failed'), { code: response.error?.code }));
    },
    close(): void {
      closed = true;
      for (const stream of streams.values()) stream.onClose();
      streams.clear(); lateSubscriptions.clear();
      for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Device disconnected')); }
      pending.clear();
    },
  };
}
