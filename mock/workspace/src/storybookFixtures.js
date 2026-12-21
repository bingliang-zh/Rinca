import { createStoryFleetTransport } from './storybookFleetTransport.js';

export function createStoryDevices(count = 3, upgradable = false) {
  return Array.from({ length: count }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    name: ['Work MacBook', 'Linux development workstation with a long device name', 'Home PC'][index % 3]
      + (index > 2 ? ` ${index + 1}` : ''),
    platform: ['macOS', 'Linux', 'Windows'][index % 3], online: index % 3 !== 2,
    ...(index === 0 && upgradable ? { gatewayUpgradable: true } : {}),
  }));
}

// Browser-only fixture boundary. Unsupported requests never fall through to a Hub.
/** @param {{ view?: 'sessions' | 'chat' | 'tui' | 'kanban' | 'devices', sessionCount?: number, deviceCount?: number, flow?: boolean, flowDevices?: boolean, modelCount?: number, workspaceId?: string | null, sharedOrder?: boolean, prepare?: 'loading' | 'error', rejectSessionDeletion?: boolean, piImagePreview?: boolean, replyNotification?: boolean, upgradableDevice?: boolean, touchDialogs?: boolean, emptyChat?: boolean, staleGatewayPrompt?: boolean, piState?: boolean, statusPlan?: string[] }} [options] */
export function createStoryFixture({ view = 'sessions', sessionCount = 6, deviceCount = 3, flow = false, flowDevices = false, modelCount = 0, workspaceId, sharedOrder = false, prepare, rejectSessionDeletion, piImagePreview = false, replyNotification = false, upgradableDevice = false, touchDialogs = false, emptyChat = false, staleGatewayPrompt = false, piState = false, statusPlan = null } = {}) {
  const localFetch = globalThis.fetch.bind(globalThis);
  const realtime = createStoryFleetTransport(value => {
    // The hub dropped the device link: every open session stream ends,
    // and the panes' watchers sit in their reconnecting retry loop.
    if (value) for (const close of [...sessionClosers]) close();
  });
  const devices = createStoryDevices(deviceCount, upgradableDevice);
  const models = Array.from({ length: modelCount }, (_, index) => ({
    id: `model-${String(index + 1).padStart(2, '0')}${index === 2 ? '-with-a-long-name-for-overflow-testing' : ''}`,
    provider: ['self-host', 'openai-codex', 'anthropic'][index % 3],
    supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
  }));
  const sessions = new Map(), streams = new Map();
  const commands = [{ name: 'model', description: 'Select model', source: 'builtin', status: 'ready' }];
  const modelOptions = models.map(({ id, provider }) => `${id} (${provider})`);
  let sequence = 0;
  // A chat pane reads the model pair its session answers with, so a seeded
  // session carries one; the third title is long enough to check the ellipsis.
  const selections = [{ modelKey: 'gpt-6.1-sol', thinkingLevel: 'high' },
    { modelKey: 'qwen3.8-flash-next', thinkingLevel: 'off' },
    { modelKey: 'a-really-long-model-key-to-check-ellipsis', thinkingLevel: 'medium' }];
  const addSession = (runtime, title = 'New session', status = 'idle', seeded = false) => {
    // Pi names its sessions UUIDv7 (spec 64): the row's id hint and the id
    // filter only look right at that shape, so the fixture fakes one with a
    // fixed time prefix and a sequence low field instead of a friendly slug.
    const id = `01a27de1-3dbe-7550-b59d-${String(++sequence).padStart(12, '0')}`;
    // Keep seeded ages away from the minute boundary used by the Fleet labels.
    const detail = { state: { id, title, status, updatedAt: Date.now() - (seeded ? sequence * 180000 + 5_000 : 0),
      queue: [], compact: '', autoRename: { enabled: false, turns: 0, checking: false },
      selection: selections[(sequence - 1) % selections.length],
      needsRecovery: false, interrupted: false, budget: { usedTokens: 0, elapsedMs: 0 } },
      revision: 1, context: null, workspace: 'Storybook fixture', messages: seeded ? [
        { id: `${id}-user`, role: 'user', text: 'Check the workspace on a narrow screen.' },
        { id: `${id}-assistant`, role: 'assistant', text: '### Layout review\n\nThis is the shipped chat renderer with in-memory data. Resize the preview to check wrapping and the composer.\n\n```sh\necho "Long code lines must scroll inside the message, never widen the pane"\n```' },
      ] : [] };
    if (seeded && piImagePreview) detail.messages = [
      { id: `${id}-user`, role: 'user', text: 'Can you show me the app icon?' },
      { id: `${id}-call`, role: 'assistant', text: '', toolCalls: [{ id: 'read-icon', name: 'read', args: { path: 'icon-192.png' } }] },
      { id: `${id}-result`, role: 'toolResult', text: '', toolCallId: 'read-icon', images: [{ id: 'storybook-app-icon' }] },
      { id: `${id}-reply`, role: 'assistant', text: 'Here’s the app icon from `icon-192.png`.' },
    ];
    if (modelCount || piImagePreview || piState) detail.pi = { ...(piImagePreview ? { sessionVersion: 3 } : {}), commands, diagnostics: '', events: [], ui: { revision: 0, prompt: null } };
    sessions.set(id, { runtime, detail, terminalInput: '', terminalPicker: false });
    return detail;
  };
  const titles = [piImagePreview ? 'Pi Image Preview' : 'Layout review', 'A long session title to check mobile-first wrapping and card alignment', 'AReallyLongUnbrokenSessionTitleToCheckOverflow'];
  const boardDevices = devices.filter(device => device.online);
  // Only the device-grouped views own sessions per runtime; a chat pane reads
  // the default runtime, so its seeded session must stay there.
  const deviceScoped = ['sessions', 'kanban'].includes(view) && boardDevices.length;
  const defaultRuntime = ['chat', 'tui'].includes(view) ? 'managed' : '';
  for (let index = 0; index < sessionCount; index++) {
    // A statusPlan repeats per device, so a story can weigh each column.
    const statuses = statusPlan ?? ['idle', 'running', 'completed'];
    const detail = addSession(deviceScoped ? boardDevices[index % boardDevices.length].id : defaultRuntime, titles[index % 3],
      statuses[(deviceScoped ? Math.floor(index / boardDevices.length) : index) % statuses.length], !emptyChat);
    // An untouched pane: a real Pi session with no turns, no draft, no dialog.
    if (emptyChat) detail.pi = { commands, diagnostics: '', events: [], ui: { revision: 0, prompt: null } };
  }
  const leaf = (id, nextView) => {
    const chat = ['chat', 'tui'].includes(nextView);
    return { type: 'pane', id, view: chat ? (sessionCount ? (nextView === 'chat' ? 'rich' : 'tui') : 'sessions') : nextView,
      session: chat && sessionCount ? sessions.keys().next().value : null,
      ...(chat && sessionCount ? { runtime: 'managed' } : {}) };
  };
  const layout = { root: sharedOrder ? { type: 'split', id: 'split', dir: 'h', ratio: .5,
    a: leaf('left', 'devices'), b: leaf('right', 'kanban') } : flow ? { type: 'split', id: 'split', dir: 'h', ratio: .5,
    a: leaf('left', 'sessions'), b: leaf('right', 'devices') } : leaf('preview', view) };
  let deviceOrder = null;
  /* Named Fleet workspaces (spec 64): the Hub shell preview mounts the real
     FleetPage, so the fixture also serves the workspace list and one layout
     document per id. Yagi opens split side by side, Maria stacked, so
     switching has to reload a tree instead of reusing the seeded one. */
  const fleet = [{ id: 'ws-yagi', name: replyNotification ? 'Pi workspace' : 'Yagi' }, { id: 'ws-maria', name: replyNotification ? 'Other workspace' : 'Maria' }];
  const split = (dir, a, b) => ({ type: 'split', id: `fleet-${dir}`, dir, ratio: .5, a, b });
  const pane = (id, view) => ({ type: 'pane', id, view, session: null });
  const fleetLayouts = new Map([
    ['story-preview', layout],
    ['ws-yagi', { root: split('h', pane('yagi-sessions', 'sessions'), pane('yagi-devices', 'devices')) }],
    ['ws-maria', { root: split('v', pane('maria-chat', 'sessions'), pane('maria-kanban', 'kanban')) }],
  ]);
  const replyDevice = devices[0]?.id ?? 'managed';
  let replySession;
  if (replyNotification) {
    const left = addSession(replyDevice, 'Build notes', 'idle');
    const right = addSession(replyDevice, 'Release checklist', 'running');
    for (const detail of [left, right]) detail.pi = { commands, diagnostics: '', events: [] };
    left.messages = [{ id: '1', role: 'user', text: 'What did you check in the build?' },
      { id: '2', role: 'assistant', text: 'The app compiles. This pane is idle.' }];
    right.messages = [{ id: '1', role: 'user', text: 'Is the staging checklist complete?' }];
    replySession = right;
    const chatPane = (id, detail) => ({ ...pane(id, 'rich'), session: detail.state.id, runtime: replyDevice });
    fleetLayouts.set('ws-yagi', { root: split('h', chatPane('reply-left', left), chatPane('reply-right', right)) });
  }
  /* The Gateway upgrade story mirrors the devices pane to the left so the
     dialog can be captured crossing both leaves. */
  if (flowDevices) fleetLayouts.set('ws-yagi', { root: split('h', pane('yagi-devices', 'devices'), pane('yagi-sessions', 'sessions')) });
  /* Story actions create transient workspaces: a copy inherits the source
     layout, while a blank one falls back to the app's default tree. */
  const syntheticLayout = id => {
    const copy = id.match(/^copy:(.+):\d+$/);
    const source = copy && fleetLayout(copy[1]);
    return copy ? source && structuredClone(source) : /^blank:\d+$/.test(id) ? { root: null } : undefined;
  };
  const fleetLayout = id => fleetLayouts.get(id) ?? syntheticLayout(id);
  const fleetTransactions = new Map();
  const eventStreams = new Map(), sessionClosers = new Set();
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const missing = () => json({ error: 'Unsupported Storybook fixture request' }, 404);
  const notify = key => { for (const close of eventStreams.get(key) ?? []) close.send(); realtime.notify(key); };
  /* A fresh stream always emits a baseline frame, matching the server. */
  const openEvents = (key, options) => new Response(new ReadableStream({ start(controller) {
    const send = () => { try { controller.enqueue(new TextEncoder().encode('data: {}\n\n')); } catch { /* closed */ } };
    const close = () => { eventStreams.get(key)?.delete(close); try { controller.close(); } catch { /* already closed */ } };
    close.send = send;
    if (!eventStreams.has(key)) eventStreams.set(key, new Set());
    eventStreams.get(key).add(close); send();
    if (options.signal?.aborted) close(); else options.signal?.addEventListener('abort', close, { once: true });
  } }), { headers: { 'content-type': 'text/event-stream' } });
  /* One guarded transaction against a document: a replay is a no-op, an
     out-of-order sequence conflicts, otherwise the change set is applied. */
  const commit = (tx, current, id) => {
    const seen = fleetTransactions.get(id)?.get(tx.clientId) || 0;
    if (tx.sequence <= seen) return { document: current, committed: false };
    if (tx.sequence !== seen + 1) return { error: 'Invalid transaction sequence', status: 409 };
    let next = structuredClone(current);
    for (const change of tx.changes) {
      let parent, value = next;
      for (const key of change.path) { if (!value || typeof value !== 'object') return { error: 'Conflict', status: 409 }; parent = value; value = value[key]; }
      const key = change.path.at(-1), present = key === undefined || Object.hasOwn(parent, key);
      const matches = cell => present === cell.present && (!present || JSON.stringify(value) === JSON.stringify(cell.value));
      if (!matches(change.before)) { if (matches(change.after)) continue; return { error: 'Conflict', status: 409 }; }
      if (key === undefined) next = structuredClone(change.after.value);
      else if (change.after.present) parent[key] = structuredClone(change.after.value); else delete parent[key];
    }
    return { document: next, committed: true };
  };
  const committed = (tx, current, id) => {
    const result = commit(tx, current, id);
    if (result.committed) return { body: { document: result.document, committed: true }, status: 200 };
    return result.error ? { body: { error: result.error }, status: result.status } : { body: { document: current, committed: false }, status: 200 };
  };
  return {
    realtime,
    dispose: () => { realtime.dispose(); for (const group of eventStreams.values()) for (const close of group) close(); for (const close of sessionClosers) close(); },
    fetch: async (url, options = {}) => {
      const target = new URL(String(url), 'http://storybook.invalid');
      if (['data:', 'blob:'].includes(target.protocol)) return localFetch(url, options);
      if (target.origin !== 'http://storybook.invalid') return missing();
      const path = target.pathname, method = options.method || 'GET';
      const selectedRuntime = new Headers(options.headers).get('X-Runtime-Id') || '';
      const runtime = selectedRuntime;
      const body = () => JSON.parse(options.body || '{}');
      if (path === '/__mock/reply-notification' && method === 'POST' && replySession) {
        await new Promise(resolve => setTimeout(resolve, 300));
        replySession.messages.splice(1, 1, { id: '2', role: 'assistant', text: 'Yes. The staging checklist is complete and ready for review.' });
        replySession.state.status = 'completed';
        replySession.revision++;
        const session = replySession.state.id;
        for (const announce of streams.get(session) ?? []) announce();
        realtime.notify('replies', { type: 'reply.completed', device: replyDevice, session, completionId: crypto.randomUUID() });
        return json({ ok: true });
      }
      if (path === '/api/v1/models' && method === 'GET') return json({ object: 'list', data: models });
      if (path === '/api/extra' && method === 'GET') return json({});
      if (path === '/api/fleet/browser/ticket' && method === 'POST') {
        const ticket = realtime.ticket();
        return ticket ? json(ticket) : json({ error: 'Mock Fleet connection unavailable' }, 503);
      }
      if (path === '/api/fleet/workspaces' && method === 'GET') return json({ workspaces: fleet, defaultId: fleet[0].id });
      if (path === '/api/fleet/workspaces/events' && method === 'GET') return openEvents('workspaces', options);
      const fleetMatch = path.match(/^\/api\/fleet\/workspaces\/([^/]+)\/pane-tree(?:\/(events|transactions))?$/);
      const fleetShell = fleetMatch && [decodeURIComponent(fleetMatch[1]), fleetMatch[2]];
      if (fleetShell && fleetLayout(fleetShell[0])) {
        const [id, action] = fleetShell, layout = fleetLayout(id), key = `workspaces/${id}`;
        if (action === 'events' && method === 'GET') return openEvents(key, options);
        if (action === 'transactions' && method === 'POST') {
          const tx = body(), result = committed(tx, layout, id);
          if (result.body.committed) { fleetLayouts.set(id, result.body.document); if (!fleetTransactions.has(id)) fleetTransactions.set(id, new Map()); fleetTransactions.get(id).set(tx.clientId, tx.sequence); notify(key); }
          return json(result.body, result.status);
        }
        if (!action) {
          return method === 'GET' ? json(layout) : missing();
        }
      }
      if (path === '/api/fleet/devices-order') {
        if (method === 'PUT') deviceOrder = body();
        return ['GET', 'PUT'].includes(method) ? json(deviceOrder) : missing();
      }
      if (['/__mock/devices', '/__mock/gateway/devices'].includes(path) && method === 'GET') return json({ devices });
      const deviceId = path.match(/^\/(?:__mock|__mock\/gateway)\/devices\/([^/]+)$/)?.[1];
      if (deviceId && ['PATCH', 'DELETE'].includes(method)) {
        const device = devices.find(item => item.id === deviceId);
        if (!device) return missing();
        if (method === 'DELETE') devices.splice(devices.indexOf(device), 1);
        else {
          const name = body().name;
          if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) return json({ error: 'Invalid device name' }, 400);
          device.name = name.trim();
        }
        return json({ ok: true });
      }
      if (path === '/__mock/gateway/sessions') {
        // Board rows carry the device-resolved column enum (spec 66); the
        // fixture's runtime status stands in for the gateway's resolution.
        if (method === 'GET') return json({ sessions: [...sessions.values()].filter(s => s.runtime === runtime)
          .map(s => ({ ...s.detail.state, kanban: s.detail.state.status === 'running' ? 'running' : s.detail.state.status === 'completed' ? 'done' : 'todo' })) });
        if (method === 'POST') {
          if (runtime && !devices.some(d => d.id === runtime && d.online)) return json({ error: 'Device offline' }, 503);
          if (prepare === 'error') return json({ error: 'Pi not ready' }, 503);
          if (prepare === 'loading') return new Promise(resolve => setTimeout(() => resolve(json(addSession(runtime))), 3000));
          return json(addSession(runtime));
        }
        return missing();
      }
      const imageMatch = path.match(/^\/__mock\/gateway\/sessions\/([^/]+)\/images\/storybook-app-icon$/);
      if (imageMatch && method === 'GET') {
        const entry = sessions.get(imageMatch[1]);
        if (entry?.runtime !== runtime || !entry?.detail.messages.some(message => message.images?.some(image => image.id === 'storybook-app-icon'))) return missing();
        return localFetch(new URL('./fixtures/pi-preview-icon.png', import.meta.url), { signal: options.signal });
      }
      if (path === '/__mock/gateway/kanban' && method === 'POST') {
        // Same rules as the gateway: only the judgment columns accept moves,
        // and leases (running) refuse to be dragged.
        const { session, column } = body();
        const entry = sessions.get(session);
        if (!entry || entry.runtime !== runtime) return json({ error: 'Session not found' }, 404);
        if (column !== 'todo' && column !== 'done') return json({ error: 'Invalid column' }, 400);
        if (entry.detail.state.status === 'running') return json({ error: 'Running sessions cannot be moved', code: 'conflict' }, 409);
        entry.detail.state.status = column === 'done' ? 'completed' : 'idle';
        entry.detail.state.updatedAt = Date.now();
        notify(`sessions/${runtime}`);
        return json({ ok: true });
      }
      const match = path.match(/^\/__mock\/gateway\/sessions\/([^/]+)(?:\/(events|send|commands|terminal|ui|rename))?$/);
      const entry = match && sessions.get(match[1]);
      if (!entry || entry.runtime !== runtime) return missing();
      // While the hub ends this session's stream, its reads and sends fail too:
      // the pane cannot reach the device it is reconnecting to.
      if (realtime.endSessions() && (!match[2] || match[2] === 'send'))
        return json({ error: 'Device unavailable', code: 'device_unavailable' }, 503);
      if (match[2] === 'events' && method === 'GET') return new Response(new ReadableStream({ start(controller) {
        const close = () => { sessionClosers.delete(close); streams.get(match[1])?.delete(announce); if (!streams.get(match[1])?.size) streams.delete(match[1]);
          options.signal?.removeEventListener('abort', close); controller.close(); };
        const announce = () => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ revision: entry.detail.revision, ui: entry.detail.pi?.ui })}\n\n`));
        if (!streams.has(match[1])) streams.set(match[1], new Set());
        streams.get(match[1]).add(announce); sessionClosers.add(close);
        if (options.signal?.aborted) close(); else options.signal?.addEventListener('abort', close, { once: true });
      } }), { headers: { 'content-type': 'text/event-stream' } });
      const announceChange = () => {
        entry.detail.revision++;
        for (const announce of streams.get(match[1]) ?? []) announce();
      };
      const setPrompt = prompt => {
        entry.detail.pi.ui = { revision: entry.detail.revision + 1, prompt };
        announceChange();
      };
      if (match[2] === 'ui' && method === 'POST' && entry.detail.pi) {
        const open = entry.detail.pi.ui.prompt;
        if (body().promptId !== open?.id) return missing();
        // A select answer names the model option verbatim; apply it like Pi would.
        if (open.kind === 'select' && typeof body().value === 'string' && modelOptions.includes(body().value)) {
          const provider = body().value.slice(body().value.indexOf('(') + 1, -1);
          const id = body().value.slice(0, body().value.indexOf(' ('));
          entry.detail.state.selection = { modelKey: `${provider}/${id}`, thinkingLevel: entry.detail.state.selection?.thinkingLevel ?? 'high' };
        }
        setPrompt(null);
        return new Response(null, { status: 204 });
      }
      if (match[2] === 'rename' && method === 'POST') {
        // A Pi-side rename (auto-rename or /name in the terminal) writes the
        // title through the session change stream alone: the session list is
        // left untouched so a pane can only follow it through its own watch.
        entry.detail.state.title = String(body().title ?? '');
        announceChange();
        return json({ ok: true });
      }
      if (match[2] === 'terminal' && ['GET', 'POST'].includes(method)) {
        if (method === 'POST') for (const char of body().text) {
          // Spec 65: with touch dialogs on, /model opens a browser-side select
          // (tappable sheet) instead of an in-terminal arrow-key picker.
          if (char === '\r' && touchDialogs && entry.terminalInput === '/model') {
            entry.terminalInput = '';
            setPrompt({ kind: 'select', id: `model-touch-${entry.detail.revision + 1}`, title: 'Choose a model', options: modelOptions });
          }
          else if (char === '\r') { entry.terminalPicker = entry.terminalInput === '/model'; entry.terminalInput = ''; }
          else if (char === '\x1b') { entry.terminalInput = ''; entry.terminalPicker = false; }
          else if (char === '\x7f') entry.terminalInput = entry.terminalInput.slice(0, -1);
          else if (char >= ' ') entry.terminalInput += char;
        }
        const input = entry.terminalInput;
        const tail = entry.terminalPicker ? ['Choose a model', ...modelOptions.slice(0, 12)]
          : [`❯ ${input}`, ...(modelCount && input === '/' ? ['/model  Select model'] : [])];
        const transcript = entry.detail.messages.flatMap(message => [
          ...(message.toolCalls ?? []).map(call => [call.name, call.args?.path].filter(Boolean).join(' ')),
          message.text.replace(/\r?\n/g, '\r\n'),
        ]);
        return json({ data: [entry.detail.state.title, '', ...transcript,
          '', ...tail].join('\r\n') });
      }
      if (match[2] === 'commands') {
        if (method === 'GET') return json({ commands: modelCount ? [{ name: 'model', description: 'Choose a model', source: 'builtin', status: 'ready' }] : [] });
        if (method === 'POST') {
          const text = body().text;
          if (text === '/model') return json({ action: { kind: 'picker', command: 'model' }, detail: entry.detail });
          if (typeof text === 'string' && text.startsWith('/model ')) {
            const key = text.slice(7);
            if (!models.some(model => `${model.provider}:${model.id}` === key)) return json({ error: 'Model not found' }, 404);
            entry.detail.state.selection = { ...entry.detail.state.selection, modelKey: key };
            entry.detail.revision++;
            for (const announce of streams.get(match[1]) ?? []) announce();
            return json({ action: { kind: 'done' }, detail: entry.detail });
          }
        }
        return missing();
      }
      if (match[2] === 'send' && method === 'POST') {
        // An outdated device worker rejects a prompt while Pi is streaming,
        // and the Hub can only report the outcome as unknown.
        if (staleGatewayPrompt) return json({ error: 'Session operation outcome unknown; refresh before retrying', code: 'outcome_unknown' }, 503);
        if (entry.detail.pi && body().text === '/model') {
          setPrompt({ kind: 'component', id: `model-${entry.detail.revision}`, componentId: 'model', title: 'Choose a model', options: modelOptions });
          return json({ operationId: `op-${entry.detail.revision}` });
        }
        // Every send is upstream's turn; the runtime
        // persists it and announces the revision like the real change stream.
        entry.detail.messages.push({ id: `message-${++entry.detail.revision}`, role: 'user', text: body().text },
          { id: `message-${++entry.detail.revision}`, role: 'assistant', text: 'Storybook fixture reply. No runtime was contacted.' });
        for (const announce of streams.get(match[1]) ?? []) announce();
        return json({ operationId: `op-${entry.detail.revision}` });
      }
      if (!match[2] && method === 'GET') return json(entry.detail);
      if (!match[2] && method === 'DELETE') {
        if (rejectSessionDeletion) return json({ error: 'Session deletion rejected' }, 409);
        sessions.delete(match[1]);
        notify(`sessions/${runtime}`);
        return new Response(null, { status: 204 });
      }
      return missing();
    },
  };
}
