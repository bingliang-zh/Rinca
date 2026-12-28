import { fleetRealtime, requestFleetOperation } from '../fleet/realtime';

export interface AgentState {
  id: string; title: string; status: string; reason?: string; updatedAt: number; temporary?: boolean;
  // Device-resolved board column (spec 66): the gateway's truth, never judged here.
  kanban?: 'running' | 'todo' | 'done'; position?: number;
  active?: { operation: { kind: string }; unresolvedTools: string[] };
  queue: Array<{ id: string; kind: string }>;
  compact: string; compactError?: string;
  autoRename: { enabled: boolean; turns: number; checking: boolean };
  selection?: { modelKey: string; thinkingLevel?: string };
  needsRecovery: boolean; interrupted: boolean;
  goal?: { objective: string; criteria: string[]; progress: string; nextAction: string;
    complete?: boolean; blocker?: string; evidence: Array<{ criterion: string; observation: string }> };
  budget: { tokens?: number; timeMs?: number; usedTokens: number; elapsedMs: number };
}
export interface AgentAttachment { id: string; name: string; mimeType: string; bytes: number }
export interface AgentArtifact {
  version: 1; id: string; type: 'download'; title: string; filename: string; format: 'file' | 'zip';
  mimeType: string; bytes: number; downloadPath: string; available: boolean; error?: string;
  preview?: { entry: string; expiresAt: number; revision: string };
}
export interface AgentMessage {
  id: string; role: string; text: string; entryId?: string; thinking?: string; isError?: boolean; toolCallId?: string; toolName?: string; partial?: boolean;
  start?: number; end?: number;
  model?: string; thinkingLevel?: string; e2eMs?: number;
  /** Unix ms when the message started (from the Pi session transcript). */
  timestamp?: number;
  /** Unix ms when the assistant reply finished (timestamp + durationMs). */
  endTime?: number;
  attachments?: AgentAttachment[];
  images?: Array<{ id: string }>;
  artifacts?: AgentArtifact[];
  toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}
export type PiDialog = { id: string; kind: 'select' | 'confirm' | 'input' | 'editor'; title: string; options?: string[]; description?: string; message?: string; placeholder?: string; prefill?: string };
export type PiComponent = { id: string; componentId: string; kind: 'component'; title: string; options?: string[]; lines?: string[]; auth?: boolean; secret?: boolean; url?: string; search?: { query: string; canChangeScope: boolean } };
export type PiTerminalOutput = { type: 'terminal'; cursor: number; data: string; reset: boolean; stream: string; exited?: boolean; replayComplete?: boolean };
export type PiUiState = { revision: number; prompt: PiDialog | PiComponent | null };
export type PiUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
export type PiStatus = { phase: 'idle' | 'working' | 'tool' | 'compacting' | 'summarizing' | 'retrying';
  elapsedMs?: number; note?: string; noteKind?: 'info' | 'warn' | 'error'; queued?: number; attempt?: number; maxAttempts?: number; toolName?: string };
type PiSessionEvent = PiTerminalOutput | { type: 'ready' } | { type: 'changed' | 'deleted' } | { type: 'ui'; ui: PiUiState };
export interface AgentDetail {
  state: AgentState; workspace: string; revision: number; messages: AgentMessage[];
  before?: string | null;
  /** Messages queued by Pi but not yet delivered, in queue order. */
  queued?: { steering: string[]; followUp: string[] };
  status?: PiStatus;
  pi?: { sessionVersion?: number; commands: Array<{ name: string; source: 'builtin' | 'skill' | 'prompt' | 'extension'; description?: string; argumentHint?: string; status?: 'ready' | 'unsupported' }>; diagnostics: string; events: string[]; ui?: PiUiState; usage?: PiUsage; extensionStatuses?: Array<{ key: string; text: string }> };
  artifacts?: AgentArtifact[];
  context: { tokens: number | null; contextWindow: number; percent: number | null; estimated?: boolean;
    autoCompactThresholdTokens: number | null } | null;
}
export interface AgentSettings {
  compaction: { enabled: boolean; thresholdTokens: number; keepRecentTokens: number };
  retry: { enabled: boolean; maxRetries: number; baseDelayMs: number };
  steeringMode: string; followUpMode: string;
  images: { autoResize: boolean; blockImages: boolean };
}
export type CommandAvailability = 'always' | 'idle' | 'hasMessages';
export interface AgentCommand {
  name: string; description: string; argumentHint?: string;
  source: 'builtin' | 'extension' | 'prompt' | 'skill';
  status: 'ready' | 'unsupported'; availability?: CommandAvailability;
  sourceInfo?: { path: string; source: string };
}
export type CommandMessage = AgentMessage & { entryId: string };
export type CommandAction =
  | { kind: 'done' } | { kind: 'notice'; text: string } | { kind: 'copy'; text: string }
  | { kind: 'picker'; command: 'model' | 'thinking' } | { kind: 'close' } | { kind: 'new' }
  | { kind: 'control'; action: string }
  | { kind: 'fork'; messages: CommandMessage[] }
  | { kind: 'tree'; messages: CommandMessage[] }
  | { kind: 'resume'; sessions: AgentState[] };
export function agentApi(token: string, deviceId?: string, fleet = false) {
  const device = deviceId ?? '';
  const base = `/api/fleet/devices/${encodeURIComponent(deviceId || '')}`;
  async function responseFor(path: string, options: RequestInit) {
    const response = await fetch(base + path, { ...options, cache: 'no-store', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers } });
    if (!response.ok) { const data = await response.json().catch(() => ({})); throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status, code: data.code }); }
    return response;
  }
  async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await responseFor(path, { method, signal, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return response.json() as Promise<T>;
  }
  async function stream(id: string, query: URLSearchParams, signal: AbortSignal, onEvent: (event: PiSessionEvent) => void) {
    const response = await responseFor(`/sessions/${encodeURIComponent(id)}/events?${query}`, { signal, headers: { Accept: 'text/event-stream' } });
    if (!response.body) throw Error('Missing Pi event stream');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while (!signal.aborted && (end = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith('data: ')) onEvent(JSON.parse(frame.slice(6)) as PiSessionEvent);
        }
      }
    } finally { await reader.cancel().catch(() => {}); }
  }
  const state = (id: string, title = '', streaming = false, temporary = false): AgentState => ({ id, title, status: streaming ? 'working' : 'idle', updatedAt: Date.now(), queue: [], compact: '', autoRename: { enabled: false, turns: 0, checking: false }, needsRecovery: false, interrupted: false, budget: { usedTokens: 0, elapsedMs: 0 }, ...(temporary ? { temporary: true } : {}) });
  const detail = (data: { id: string; name?: string; streaming?: boolean; temporary?: boolean; before?: string | null;
    messages?: AgentMessage[]; queued?: AgentDetail['queued']; pi?: AgentDetail['pi']; model?: { provider: string; id: string }; thinkingLevel?: string }): AgentDetail => {
    const selection = data.model ? { modelKey: `${data.model.provider}/${data.model.id}`, thinkingLevel: data.thinkingLevel } : undefined;
    return { state: { ...state(data.id, data.name, data.streaming, data.temporary), ...(selection ? { selection } : {}) },
      workspace: '', revision: Date.now(), messages: data.messages || [], before: data.before ?? null,
      ...(data.queued ? { queued: data.queued } : {}), pi: data.pi, context: null };
  };
  return {
    sessions: async (options?: { signal?: AbortSignal; onPage?: (sessions: AgentState[]) => void }) => {
      const result: AgentState[] = []; let cursor: string | null = null;
      do {
        const query = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
        const page: { sessions: Array<{ id: string; name?: string; modified: string; status?: string; position?: number }>; nextCursor: string | null } = await request(`/sessions${query}`, 'GET', undefined, options?.signal);
        result.push(...page.sessions.map((item): AgentState => {
          const { status, position } = item;
          return { ...state(item.id, item.name), updatedAt: Date.parse(item.modified),
            ...(status === 'running' || status === 'todo' || status === 'done' ? { kanban: status } : {}),
            ...(Number.isInteger(position) ? { position } : {}) };
        }));
        cursor = page.nextCursor;
        if (cursor && options?.onPage) options.onPage([...result]);
      } while (cursor);
      return result;
    },
    session: async (id: string, before?: string, reference?: string, signal?: AbortSignal) => {
      const query = new URLSearchParams();
      if (before) query.set('before', before);
      if (reference) query.set('reference', reference);
      return detail(await request(`/sessions/${encodeURIComponent(id)}${query.size ? `?${query}` : ''}`, 'GET', undefined, signal));
    },
    sessionImage: async (session: string, image: string, signal?: AbortSignal) =>
      (await responseFor(`/sessions/${encodeURIComponent(session)}/images/${encodeURIComponent(image)}`, { signal })).blob(),
    releaseReference: async (id: string, reference: string) => {
      const response = await fetch(`${base}/sessions/${encodeURIComponent(id)}/references/${encodeURIComponent(reference)}`, { method: 'DELETE', keepalive: true, headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    },
    models: (id: string) => request<{ models: Array<{ provider: string; id: string }> }>(`/sessions/${encodeURIComponent(id)}/models`),
    setModel: (id: string, provider: string, model: string) => request(`/sessions/${encodeURIComponent(id)}/model`, 'POST', { provider, model }),
    enableUi: (id: string) => fleet ? requestFleetOperation(token, 'ui.enable', device, id, {}) : request(`/sessions/${encodeURIComponent(id)}/ui`, 'POST', {}),
    respondUi: (id: string, dialogId: string, value: string | boolean | null) => fleet
      ? requestFleetOperation(token, 'ui.respond', device, id, { dialogId, value })
      : request(`/sessions/${encodeURIComponent(id)}/ui/response`, 'POST', { dialogId, value }),
    watchTerminal: (id: string, resume: () => { cursor: number; terminalStream?: string } | null,
      onEvent: (event: PiTerminalOutput, ack: () => void) => void, onEnd: (error: { status: number; code: string }) => void, onReady: () => void) =>
      fleetRealtime(token).subscribe(() => {
        const from = resume();
        return from && { kind: 'session', mode: 'terminal', device, session: id, ...from };
      }, { ready: onReady, end: onEnd, event: (value, ack) => { const event = value as PiSessionEvent; if (event?.type === 'terminal') onEvent(event, ack); } }),
    abortSession: (id: string) => requestFleetOperation(token, 'session.abort', device, id, {}),
    terminalInput: (id: string, data: string, signal?: AbortSignal) => requestFleetOperation(token, 'terminal.input', device, id, { data }, signal),
    terminalResize: (id: string, cols: number, rows: number, signal?: AbortSignal) => requestFleetOperation(token, 'terminal.resize', device, id, { cols, rows }, signal),
    create: async (_modelKey?: string, _thinkingLevel?: string) => { const created = await request<{ id: string }>('/sessions', 'POST', {}); return detail({ id: created.id, temporary: true, messages: [] }); },
    // The pickers are local state; a send carries the pair it wants answered
    // with, so switching never needs its own request.
    send: (id: string, text: string, attachments: string[], selection?: { modelKey: string; thinkingLevel: string }) => {
      if (attachments.length || selection) return Promise.reject(new Error('Attachments and model selection are not available'));
      return request<{ operationId?: string }>(`/sessions/${encodeURIComponent(id)}/prompt`, 'POST', { message: text });
    },
    closeTemporary: (id: string) => request(`/sessions/${encodeURIComponent(id)}/close`, 'POST', {}),
    // Commands are whatever the upstream agent exposes; the palette renders this list and native built-ins route by semantics.
    commands: (id: string) => request<{ commands: AgentCommand[] }>(`/sessions/${id}/commands`),
    executeCommand: (id: string, text: string) => request<{ action: CommandAction; detail: AgentDetail }>(`/sessions/${id}/commands`, 'POST', { text }),
    control: (id: string, action: string, note?: string) => request<AgentState>(`/sessions/${id}/control`, 'POST', { action, note }),
    autoRename: (id: string, enabled: boolean) => request<AgentDetail>(`/sessions/${id}/auto-rename`, 'PUT', { enabled }),
    remove: async (id: string) => { await responseFor(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }); },
    // Board mutation (spec 66): device-resolved columns; In progress rejects.
    kanbanMove: (id: string, column: 'todo' | 'done', before: string | null) =>
      request('/kanban', 'POST', { session: id, column, before }),
    artifact: (id: string, signal?: AbortSignal) => request<AgentArtifact>(`/artifacts/${encodeURIComponent(id)}`, 'GET', undefined, signal),
    watchSession: (id: string, onChange: (revision: number) => void, onEnd: (error?: { status: number; code: string }) => void, onUi?: (ui: PiUiState) => void, onReady?: () => void): (() => void) => {
      if (fleet) return fleetRealtime(token).subscribe(() => ({ kind: 'session', mode: 'chat', device, session: id }), {
        ready: () => { if (onReady) onReady(); else onChange(Date.now()); }, end: onEnd,
        event: value => {
          const event = value as PiSessionEvent;
          if (event?.type === 'ui' && onUi) onUi(event.ui);
          else if (event?.type === 'changed') onChange(Date.now());
        },
      });
      const controller = new AbortController();
      void stream(id, new URLSearchParams({ mode: 'chat' }), controller.signal, event => {
        if (event.type === 'deleted') { controller.abort(); onEnd({ status: 404, code: 'session_not_found' }); }
        else if (event.type === 'ready' && onReady) onReady();
        else if (event.type === 'ui' && onUi) onUi(event.ui);
        else if (event.type !== 'terminal') onChange(Date.now());
      })
        .catch(() => {}).finally(() => { if (!controller.signal.aborted) onEnd(); });
      return () => controller.abort();
    },
    settings: () => request<AgentSettings>('/settings'),
    saveSettings: (value: AgentSettings) => request<AgentSettings>('/settings', 'PUT', value),
    upload: (name: string, mimeType: string, data: string) => request<AgentAttachment>('/attachments', 'POST', { name, mimeType, data }),
    async blob(_path: string, _signal?: AbortSignal): Promise<Blob> {
      throw new Error('Device gateway is not available');
    },
  };
}
export type AgentApi = ReturnType<typeof agentApi>;
export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
}
