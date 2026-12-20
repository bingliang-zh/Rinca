const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { IMAGE_ID, IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES } = require('./pi-images');
const { openKanbanStore, resolveKanban, fingerprintOf } = require('./kanban-db');
const exec = promisify(execFile);
const installedPi = async () => (await import('./pi-path.mjs')).installedPi();

function cleanDiagnostic(value) {
  return String(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|token|secret|authorization)(\s*[=:]\s*)[^\s,;]+/gi, '$1$2[redacted]')
    .replace(/\b(?:sk|ghp|github_pat)-[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/(?:\/[^\s:]+){2,}/g, '[local path]')
    .slice(0, 8192);
}

function trackClient(client, persisted = false, builtinCommands = null, onReplyCompleted) {
  const commands = (builtinCommands || []).filter(command => typeof command.name === 'string' && !['debug', 'arminsayshi', 'dementedelves'].includes(command.name))
    .map(command => ({ name: command.name.slice(0, 128), description: cleanDiagnostic(command.description || '').slice(0, 256), argumentHint: typeof command.argumentHint === 'string' ? command.argumentHint.slice(0, 128) : undefined, source: 'builtin', status: 'ready' }));
  const item = { client, persisted, streams: new Set(), changes: new Set(), checkSession: null, events: builtinCommands ? [] : ['Pi native command catalog unavailable.'], commands };
  client.onEvent(event => {
    if (event.type === 'reply.completed' && !item.closing) onReplyCompleted?.(event);
    let message;
    if (event.type === 'extension_error' && typeof event.error === 'string') message = event.error;
    if (event.type === 'extension_ui_request' && event.method === 'notify' && typeof event.message === 'string') message = event.message;
    if (message) { item.events.push(cleanDiagnostic(message).slice(0, 1000)); if (item.events.length > 20) item.events.shift(); }
    if (message || event.type === 'session_changed' || event.type === 'ui_changed') {
      for (const listener of item.changes) listener(event.type === 'ui_changed' ? { type: 'ui', ui: event.ui } : { type: 'changed' });
      if (event.type === 'session_changed') void item.checkSession?.();
    }
  });
  return item;
}

async function initializeClient(item) {
  await item.client.start();
  const state = await item.client.getState();
  try {
    const names = new Set(item.commands.map(command => command.name));
    item.commands.push(...(await item.client.getCommands()).filter(command => ['skill', 'prompt', 'extension'].includes(command.source) && typeof command.name === 'string' && !names.has(command.name))
      .slice(0, 100).map(command => ({ name: command.name.slice(0, 128), source: command.source, description: cleanDiagnostic(command.description || '').slice(0, 256), status: 'ready' })));
  } catch { /* A session can still be used when command discovery fails. */ }
  return state;
}

/* Display page over a worker-paged transcript window.

   `transcript` is either a full message array (a worker predating transcript
   paging) or the `{ messages, startIndex, prevUserTimestamp, historyComplete }`
   window that fetchTranscript assembled. Absolute indices, the seeding user
   timestamp for page-local e2e timing, and whether the walk reached the very
   beginning come from the window; `historyComplete: false` must never be
   reported to the browser as “start of the conversation”, so an exhausted
   window with older history still hands back the oldest fetched index. */
function messagePage(transcript, before, metadataBytes = 0) {
  const { messages, startIndex = 0, prevUserTimestamp, historyComplete = true } =
    Array.isArray(transcript) ? { messages: transcript } : transcript;
  const rawEnd = startIndex + messages.length - 1;
  let userTimestamp = prevUserTimestamp;
  const visible = messages.map((message, offset) => {
    const index = startIndex + offset;
    if (message.role === 'user') userTimestamp = Number.isFinite(message.timestamp) ? message.timestamp : undefined;
    const assistant = message.role === 'assistant';
    const duration = message.durationMs;
    const elapsed = assistant && message.stopReason && message.stopReason !== 'toolUse'
      && userTimestamp !== undefined && Number.isFinite(message.timestamp) && Number.isFinite(duration) && duration >= 0
      ? message.timestamp + duration - userTimestamp : undefined;
    const parts = Array.isArray(message.content) ? message.content : [];
    const text = (typeof message.content === 'string' ? message.content : parts.filter(part => part.type === 'text').map(part => part.text || '').join(''))
      + (message.stopReason === 'error' && message.errorMessage ? `\n${cleanDiagnostic(message.errorMessage)}` : '');
    const thinking = parts.filter(part => part.type === 'thinking').map(part => part.thinking || '').join('').slice(-4096);
    const toolCalls = parts.filter(part => part.type === 'toolCall').slice(0, 16).map(part => ({ id: String(part.id || '').slice(0, 256), name: String(part.name || '').slice(0, 128), args: {} }));
    return { index, role: message.role, isError: message.stopReason === 'error' || !!message.isError,
      text: message.role === 'toolResult' ? text.slice(-4096) : text,
      ...(thinking ? { thinking } : {}), ...(toolCalls.length ? { toolCalls } : {}),
      ...(message.images?.length ? { images: message.images } : {}),
      ...(assistant && typeof message.model === 'string' && message.model ? { model: message.model.slice(0, 256) } : {}),
      ...(assistant && typeof message.thinkingLevel === 'string' && message.thinkingLevel ? { thinkingLevel: message.thinkingLevel.slice(0, 32) } : {}),
      ...(Number.isSafeInteger(elapsed) && elapsed >= 0 ? { e2eMs: elapsed } : {}),
      ...(Number.isSafeInteger(message.timestamp) && message.timestamp >= 0 ? { timestamp: message.timestamp } : {}),
      ...(Number.isSafeInteger(message.timestamp) && message.timestamp >= 0 && Number.isFinite(duration) && duration >= 0 ? { endTime: message.timestamp + duration } : {}),
      ...(typeof message.toolCallId === 'string' ? { toolCallId: message.toolCallId.slice(0, 256) } : {}),
      ...(typeof message.toolName === 'string' ? { toolName: message.toolName.slice(0, 128) } : {}),
      ...(message.partial ? { partial: true } : {}) };
  }).filter(message => ['user', 'assistant', 'toolResult'].includes(message.role));
  let position = visible.length - 1, end = position >= 0 ? visible[position].text.length : 0;
  if (before !== undefined) {
    if (typeof before !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(before)) throw Error('Invalid cursor');
    const match = /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(Buffer.from(before, 'base64url').toString());
    if (!match) throw Error('Invalid cursor');
    const [cursorIndex, cursorEnd] = [Number(match[1]), Number(match[2])];
    position = visible.findIndex(message => message.index === cursorIndex);
    end = cursorEnd;
    if (position >= 0 && end > visible[position].text.length) throw Error('Invalid cursor');
    if (position < 0 || end === 0) {
      // An offset-0 cursor was only ever minted for window exhaustion: it
      // addresses the oldest unserved raw message, served in full by the
      // page this cursor requests. Resolve it to that message (visible-role
      // filtering may have dropped it from the list, in which case the
      // newest visible message under the cursor is the next candidate) or
      // reject it: a mid-text offset into a missing message, or an index
      // outside the fetched window — a rebuilt transcript invalidated it.
      if (end !== 0) throw Error('Invalid cursor');
      if (cursorIndex < startIndex || cursorIndex > rawEnd) throw Error('Invalid cursor');
      if (position >= 0) {
        end = visible[position].text.length;
      } else {
        position = -1;
        for (let candidate = visible.length - 1; candidate >= 0; candidate--) {
          if (visible[candidate].index < cursorIndex) {
            position = candidate;
            end = visible[candidate].text.length;
            break;
          }
        }
      }
    }
  }
  // Leave room for the response envelope and session metadata.
  let remaining = before === undefined ? Math.max(1024, 126 * 1024 - metadataBytes) : 700 * 1024;
  const page = [];
  while (position >= 0 && remaining > 1024) {
    const message = visible[position];
    const { index, text: fullText, ...metadata } = message;
    let overhead = Buffer.byteLength(JSON.stringify(metadata)) + 256;
    if (remaining <= overhead + 4 && page.length) break;
    if (remaining <= overhead + 4) {
      delete metadata.thinking; delete metadata.toolCalls;
      overhead = Buffer.byteLength(JSON.stringify(metadata)) + 256;
    }
    let lo = 0, hi = end;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (Buffer.byteLength(JSON.stringify(fullText.slice(mid, end))) <= Math.max(0, remaining - overhead)) hi = mid;
      else lo = mid + 1;
    }
    let start = lo;
    if (start > 0 && /[\uDC00-\uDFFF]/.test(fullText[start]) && /[\uD800-\uDBFF]/.test(fullText[start - 1])) start++;
    const text = fullText.slice(start, end);
    page.unshift({ id: String(index), ...metadata, text, start, end });
    remaining -= Buffer.byteLength(JSON.stringify(text)) + overhead;
    if (start > 0) { end = start; break; }
    position--;
    end = position >= 0 ? visible[position].text.length : 0;
  }
  return { messages: page, before: position >= 0
    ? Buffer.from(`${visible[position].index}:${end}`).toString('base64url')
    // The walk consumed everything fetched: when the oldest fetched raw
    // message is visible it was served, so the history is claimed complete
    // only at index 0; otherwise hand back the next older raw index — every
    // cursor keeps the walk strictly shrinking, so paging terminates.
    : historyComplete ? null
      : Buffer.from(`${Math.max(0, (visible.length ? visible[0].index : startIndex) - 1)}:0`).toString('base64url') };
}

/* Fetch the transcript window a snapshot needs, newest-first.

   One raw window rarely fills the display budget: projection strips tool
   arguments, thinking and images, so a tool-heavy session can shrink an
   order of magnitude. Older windows are therefore fetched until the raw
   bytes covering the window bound the display budget (projection only ever
   shrinks), the history runs out, or the round cap trips — a capped walk
   still pages correctly, just from a cursor. A worker that does not know
   the paging parameters answers with the full array (or an error), and the
   snapshot falls back to the pre-paging path. */
const RAW_WINDOW_BYTES = 768 * 1024, RAW_WINDOW_ROUNDS = 8;
async function fetchTranscript(client, before) {
  let cursorIndex;
  if (typeof before === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(before)) {
    const match = /^(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(Buffer.from(before, 'base64url').toString());
    if (match) cursorIndex = Number(match[1]);
  }
  const merged = { messages: [], startIndex: 0, prevUserTimestamp: undefined, historyComplete: true };
  for (let round = 0; round < RAW_WINDOW_ROUNDS; round++) {
    let raw;
    try {
      raw = await client.getMessages({ maxBytes: RAW_WINDOW_BYTES, ...(cursorIndex === undefined ? {} : { before: cursorIndex }) });
    } catch (error) {
      if (round > 0 && merged.messages.length) break; // Keep the newer windows already fetched.
      raw = await client.getMessages(); // A worker predating transcript paging answers with everything.
      merged.messages = Array.isArray(raw) ? raw : [];
      merged.startIndex = 0;
      break;
    }
    if (Array.isArray(raw)) { // A worker that ignored the paging parameters.
      merged.messages = raw;
      merged.startIndex = 0;
      break;
    }
    if (!raw || !Array.isArray(raw.messages) || !Number.isSafeInteger(raw.startIndex) || raw.startIndex < 0) throw Error('Invalid transcript window');
    if (merged.messages.length) merged.messages = [...raw.messages, ...merged.messages];
    else merged.messages = raw.messages;
    // The seed is the last user message before this (now oldest) window:
    // exactly the page-local boundary the merged array starts at.
    merged.prevUserTimestamp = raw.prevUserTimestamp;
    merged.startIndex = raw.startIndex;
    if (raw.startIndex === 0 || !raw.messages.length) break;
    merged.historyComplete = false;
    cursorIndex = raw.startIndex - 1;
    const bytes = Number.isSafeInteger(raw.bytes) ? raw.bytes : Buffer.byteLength(JSON.stringify(raw.messages));
    if (bytes >= (before === undefined ? 126 * 1024 : 700 * 1024)) break;
  }
  merged.historyComplete ||= merged.startIndex === 0;
  return merged;
}

async function defaultClient() {
  const { NativePiClient } = require('./pi-native-client');
  return new NativePiClient({ cwd: process.cwd() });
}
function createPiHandler(createClient = defaultClient, options = {}) {
  const managed = new Map();
  const opening = new Map();
  const mutations = new Map();
  const subscriptions = new Map();
  const leaseMs = options.leaseMs ?? 300000, graceMs = options.graceMs ?? 120000;
  const loadPi = options.loadPi || installedPi;
  // Device-local board truth lives beside the gateway's own state (spec 66).
  const kanbanDbPath = options.kanbanDbPath || path.join(os.homedir(), '.hub-gateway', 'kanban.db');
  let kanban;
  const openKanban = () => { kanban ??= openKanbanStore(kanbanDbPath); return kanban; };
  async function kanbanBoard() {
    const { SessionManager, getAgentDir } = await loadPi();
    const agentDir = getAgentDir?.();
    if (!agentDir) throw Error('Pi agent directory unavailable');
    return resolveKanban({ agentDir, store: openKanban(), sessions: await SessionManager.listAll() });
  }
  // Column order as rendered: unpinned sessions newest-modified first, then
  // pinned ones by stored position. A fresh session therefore enters on top.
  function columnIds(rows, positions, column, order) {
    const inColumn = rows.filter(row => row.status === column);
    const unpinned = inColumn.filter(row => positions.get(row.session.id) === undefined)
      .sort((a, b) => b.session.modified - a.session.modified).map(row => row.session.id);
    const pinned = inColumn.filter(row => positions.get(row.session.id) !== undefined)
      .sort((a, b) => positions.get(a.session.id) - positions.get(b.session.id)).map(row => row.session.id);
    const ids = order ? order.filter(id => pinned.includes(id)) : [];
    if (order && ids.length !== pinned.length) throw Error('Order does not cover the column');
    return [...unpinned, ...(ids.length ? ids : pinned)];
  }
  const defaultScope = {};
  function prune(item, now = Date.now()) {
    let lastExpiry = 0;
    for (const [scope, leases] of item.references) {
      for (const [id, expires] of leases) if (expires <= now) { leases.delete(id); lastExpiry = Math.max(lastExpiry, expires); }
      if (!leases.size) item.references.delete(scope);
    }
    const references = item.references.size + item.streams.size;
    if (!references && item.unreferencedAt === null) {
      item.unreferencedAt = lastExpiry || now;
      scheduleCollect(item, graceMs);
    }
    return references;
  }
  function unsubscribe(scope, id) {
    const group = subscriptions.get(scope), stream = group?.get(id);
    if (!stream) return;
    group.delete(id);
    if (!group.size) subscriptions.delete(scope);
    stream.stop();
    stream.item.streams.delete(stream);
    if (!stream.item.persisted) prune(stream.item);
  }
  function cancelCollect(item) { clearTimeout(item.collectTimer); item.collectTimer = undefined; }
  function scheduleCollect(item, delay = 0) {
    if (item.persisted || item.closing || stopped) return;
    cancelCollect(item);
    const timer = setTimeout(() => { item.collectTimer = undefined; void collectItem(item); }, Math.max(0, delay));
    timer.unref();
    item.collectTimer = timer;
  }
  async function collectItem(item) {
    if (item.persisted || item.busy || item.closing || prune(item) || stopped) return;
    const wait = graceMs - (Date.now() - item.unreferencedAt);
    if (wait > 0) { scheduleCollect(item, wait); return; }
    if (item.client.exited) { if (managed.get(item.id) === item) managed.delete(item.id); return; }
    item.busy = true;
    try {
      const state = await item.client.getState();
      if (state.isStreaming) return;
      if (state.sessionFile) {
        try { await fs.access(state.sessionFile); item.persisted = true; item.unreferencedAt = null; return; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (prune(item) || Date.now() - item.unreferencedAt < graceMs) { scheduleCollect(item, graceMs); return; }
      item.closing = true;
      await item.client.stop();
      if (managed.get(item.id) === item) managed.delete(item.id);
    } catch { item.closing = false; scheduleCollect(item, options.collectIntervalMs ?? 25); }
    finally {
      item.busy = false;
      if (item.persisted) item.unreferencedAt = null;
    }
  }
  let stopped = false;
  async function openSession(id) {
    if (mutations.has(id)) throw Error('Session mutation in progress');
    if (managed.has(id)) return managed.get(id);
    if (opening.has(id)) return opening.get(id);
    const pending = (async () => {
      const { SessionManager, RpcClient, cliPath, builtinCommands } = await loadPi();
      const matches = (await SessionManager.listAll()).filter(session => session.id === id);
      if (!matches.length) return null;
      if (matches.length !== 1) throw Error('Ambiguous session');
      const session = matches[0];
      const cwd = session.cwd || options.workingDirectory?.();
      const client = options.loadPi ? new RpcClient({ cliPath, cwd, args: ['--session', session.path] }) : new (require('./pi-native-client').NativePiClient)({ cwd, sessionFile: session.path });
      const item = trackClient(client, true, builtinCommands, options.onReplyCompleted);
      try {
        const state = await initializeClient(item);
        if (state.sessionId !== id || stopped) throw Error('Session unavailable');
        item.sessionFile = state.sessionFile;
        managed.set(id, item);
        return item;
      } catch (error) { try { await client.stop(); } catch {} throw error; }
    })();
    opening.set(id, pending);
    try { return await pending; } finally { opening.delete(id); }
  }
  let running = false;
  const handler = async (raw, send, scope = defaultScope) => {

    let request;
    try { request = JSON.parse(String(raw)); } catch { return; }
    if (request?.v !== 1 || request.type !== 'request' || typeof request.id !== 'string' || request.id.length > 128) return;
    const reply = (ok, data) => send({ v: 1, type: 'response', id: request.id, ok, ...(ok ? { result: data } : { error: data }) });
    if (request.op === 'session.unsubscribe') {
      unsubscribe(scope, request.params?.subscription);
      return reply(true, {});
    }
    if (request.op === 'session.subscribe') {
      const { session, subscription, mode, cursor = 0, terminalStream } = request.params || {};
      if (typeof session !== 'string' || !session || session.length > 256 ||
        typeof subscription !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(subscription) ||
        !['chat', 'terminal'].includes(mode) || !Number.isSafeInteger(cursor) || cursor < 0 ||
        (terminalStream !== undefined && (typeof terminalStream !== 'string' || terminalStream.length > 64))) {
        return reply(false, { code: 'invalid_request', message: 'Invalid session subscription' });
      }
      try {
        if (mutations.has(session)) return reply(false, { code: 'conflict', message: 'Session mutation in progress' });
        const previous = managed.get(session);
        if (mode === 'terminal' && cursor === 0 && previous?.persisted && previous.client.exited) managed.delete(session);
        const item = await openSession(session);
        if (!item) return reply(false, { code: 'not_found', message: 'Session not found' });
        if (item.closing || (typeof scope.readyState === 'number' && scope.readyState !== 1) || stopped) return;
        if (mode === 'terminal') await item.client.activateTerminal?.();
        if (item.closing || (typeof scope.readyState === 'number' && scope.readyState !== 1) || stopped) return;
        const group = subscriptions.get(scope) || new Map();
        if (group.size >= 128 || group.has(subscription)) return reply(false, { code: 'unavailable', message: 'Subscription unavailable' });
        const publish = event => send({ v: 1, type: 'event', op: 'session.event', subscription, event });
        const stream = { item, stop: () => {}, deleted: () => publish({ type: 'deleted' }) };
        if (mode === 'terminal') {
          const key = item.client.terminalStream;
          let reset = !!terminalStream && terminalStream !== key;
          let nextCursor = reset ? 0 : cursor;
          const flush = () => {
            let output;
            do {
              output = item.client.readTerminal(nextCursor);
              nextCursor = output.cursor;
              if (output.data || output.reset || output.exited || reset) publish({ type: 'terminal', ...output, reset: reset || output.reset, stream: key });
              reset = false;
            } while (output.data && !output.exited);
          };
          stream.stop = item.client.onTerminal(flush);
          stream.replay = () => {
            flush();
            publish({ type: 'terminal', cursor: nextCursor, data: '', reset: false, stream: key, replayComplete: true });
          };
        } else {
          const changed = event => publish(event || { type: 'changed' });
          item.changes.add(changed);
          const stopTerminal = item.client.onTerminal?.(() => { if (item.client.exited) changed(); });
          stream.stop = () => { item.changes.delete(changed); stopTerminal?.(); };
        }
        subscriptions.set(scope, group);
        group.set(subscription, stream);
        item.streams.add(stream);
        if (!item.persisted) item.unreferencedAt = null;
        reply(true, {});
        stream.replay?.();
      } catch {
        unsubscribe(scope, subscription);
        reply(false, { code: 'unavailable', message: 'Subscription unavailable' });
      }
      return;
    }
    if (request.op === 'sessions.create') {
      let client;
      try {
        const cwd = options.workingDirectory?.();
        if (!cwd || !path.isAbsolute(cwd)) throw Error('Invalid working directory');
        await fs.mkdir(cwd, { recursive: true });
        const { RpcClient, cliPath, builtinCommands } = await loadPi();
        client = options.loadPi ? new RpcClient({ cliPath, cwd }) : new (require('./pi-native-client').NativePiClient)({ cwd });
        const item = trackClient(client, false, builtinCommands, options.onReplyCompleted);
        item.references = new Map(); item.unreferencedAt = Date.now();
        let checkingSession = false;
        item.checkSession = async () => {
          if (checkingSession || item.persisted || item.closing || stopped) return;
          checkingSession = true;
          try {
            const current = await item.client.getState();
            if (!item.id || item.closing || mutations.has(item.id)) return;
            if (current.sessionId && current.sessionId !== item.id && !managed.has(current.sessionId)) {
              managed.delete(item.id); managed.set(current.sessionId, item); item.id = current.sessionId;
            }
            if (!current.sessionFile || current.isStreaming) return;
            await fs.access(current.sessionFile);
            item.persisted = true; item.unreferencedAt = null; cancelCollect(item);
          } catch { /* Pi sends another session event after persistence. */ }
          finally { checkingSession = false; }
        };
        const state = await initializeClient(item);
        if (!state.sessionId || managed.has(state.sessionId)) throw Error('Invalid session');
        item.sessionFile = state.sessionFile;
        item.id = state.sessionId;
        managed.set(state.sessionId, item);
        scheduleCollect(item, graceMs);
        reply(true, { id: state.sessionId, status: 'temporary' });
      } catch {
        if (client) { try { await client.stop(); } catch {} }
        reply(false, { code: 'unavailable', message: 'Session creation unavailable' });
      }
      return;
    }
    if (request.op === 'sessions.delete') {
      const { session: id } = request.params || {};
      if (typeof id !== 'string' || !id || id.length > 256) {
        return reply(false, { code: 'invalid_request', message: 'Invalid session mutation' });
      }
      const conflict = () => reply(false, { code: 'conflict', message: 'Session is busy or has changed' });
      const missing = () => reply(false, { code: 'not_found', message: 'Session not found' });
      if (mutations.has(id)) return conflict();
      mutations.set(id, 'delete');
      let item, deleted = false;
      try {
        await opening.get(id);
        item = managed.get(id);
        const { SessionManager } = await loadPi();
        const matches = (await SessionManager.listAll()).filter(session => session.id === id);
        if (!matches.length) return missing();
        if (matches.length !== 1) return conflict();
        const file = matches[0].path;
        if (!path.isAbsolute(file) || path.extname(file) !== '.jsonl') return conflict();
        try {
          await exec('trash', [file], { timeout: 3000, killSignal: 'SIGKILL' });
        } catch {
          try { await fs.unlink(file); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        deleted = true;
        return reply(true, {});
      } catch {
        return reply(false, { code: 'unavailable', message: 'Session mutation unavailable' });
      } finally {
        mutations.delete(id);
        if (deleted && item) {
          for (const [subscriber, group] of subscriptions) for (const [subscription, stream] of group) {
            if (stream.item === item) { stream.deleted(); unsubscribe(subscriber, subscription); }
          }
        }
        if (deleted) options.onSessionsChanged?.();
      }
    }
    if (['session.prompt', 'session.abort', 'session.close', 'session.snapshot', 'session.image', 'session.release', 'session.models', 'session.set_model', 'session.ui_enable', 'session.ui_response', 'session.terminal_read', 'session.terminal_input', 'session.terminal_resize'].includes(request.op)) {
      const id = request.params?.session;
      if (typeof id !== 'string' || !id || id.length > 256) return reply(false, { code: 'invalid_request', message: 'Invalid session' });
      if (mutations.get(id) === 'delete') return reply(false, { code: 'conflict', message: 'Session is being deleted' });
      let item = managed.get(id);
      if (request.op === 'session.terminal_read' && (request.params?.cursor ?? 0) === 0 && item?.persisted && item.client.exited) {
        managed.delete(id);
        item = undefined;
      }
      if (!item && ['session.snapshot', 'session.terminal_read'].includes(request.op)) {
        try { item = await openSession(id); }
        catch { return reply(false, { code: 'unavailable', message: 'Session unavailable' }); }
      }
      if (!item) return reply(false, { code: 'not_found', message: 'Session not found' });
      if (item.closing) return reply(false, { code: 'unavailable', message: 'Session unavailable' });
      if (request.op === 'session.image') {
        const { image, offset } = request.params;
        if (typeof image !== 'string' || !IMAGE_ID.test(image) || !Number.isSafeInteger(offset) ||
            offset < 0 || offset >= MAX_IMAGE_BYTES || offset % IMAGE_CHUNK_BYTES !== 0) {
          return reply(false, { code: 'invalid_request', message: 'Invalid image request' });
        }
        try {
          const chunk = await item.client.getImage(id, image, offset);
          if (item.closing || mutations.get(id) === 'delete' || !chunk) return reply(false, { code: 'not_found', message: 'Image not found' });
          return reply(true, chunk);
        } catch { return reply(false, { code: 'unavailable', message: 'Image unavailable' }); }
      }
      if (request.op === 'session.abort') {
        try { await item.client.abortSession(id); return reply(true, {}); }
        catch { return reply(false, { code: 'unavailable', message: 'Pi interruption unavailable' }); }
      }
      if (request.op === 'session.ui_enable') {
        try { return reply(true, await item.client.enableUi()); }
        catch { return reply(false, { code: 'unavailable', message: 'Local UI unavailable' }); }
      }
      if (request.op === 'session.ui_response') {
        const { dialogId, value } = request.params || {};
        if (typeof dialogId !== 'string' || dialogId.length > 128 || !(value === null || typeof value === 'boolean' || typeof value === 'string') || (typeof value === 'string' && Buffer.byteLength(value) > 262144)) return reply(false, { code: 'invalid_request', message: 'Invalid dialog response' });
        try { await item.client.respondUi(dialogId, value); return reply(true, {}); }
        catch { return reply(false, { code: 'conflict', message: 'Dialog is no longer available' }); }
      }
      if (request.op === 'session.terminal_read') {
        const cursor = request.params?.cursor ?? 0;
        if (!Number.isSafeInteger(cursor) || cursor < 0 || typeof item.client.readTerminal !== 'function') return reply(false, { code: 'invalid_request', message: 'Invalid terminal cursor' });
        const wait = request.params?.wait ?? 0;
        if (!Number.isInteger(wait) || wait < 0 || wait > 1000) return reply(false, { code: 'invalid_request', message: 'Invalid terminal wait' });
        try {
          if (cursor === 0) await item.client.activateTerminal?.();
          return reply(true, await (typeof item.client.waitTerminal === 'function' ? item.client.waitTerminal(cursor, wait) : item.client.readTerminal(cursor)));
        } catch { return reply(false, { code: 'unavailable', message: 'Terminal unavailable' }); }
      }
      if (request.op === 'session.terminal_input') {
        const data = request.params?.data;
        if (typeof data !== 'string' || Buffer.byteLength(data) > 16384 || typeof item.client.writeTerminal !== 'function') return reply(false, { code: 'invalid_request', message: 'Invalid terminal input' });
        try {
          await item.client.activateTerminal?.();
          if (item.closing || mutations.get(id) === 'delete') return reply(false, { code: 'conflict', message: 'Session is being deleted' });
          item.client.writeTerminal(data); return reply(true, {});
        } catch { return reply(false, { code: 'unavailable', message: 'Terminal input unavailable' }); }
      }
      if (request.op === 'session.terminal_resize') {
        const { cols, rows } = request.params || {};
        if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 300 || typeof item.client.resizeTerminal !== 'function') return reply(false, { code: 'invalid_request', message: 'Invalid terminal size' });
        item.client.resizeTerminal(cols, rows); return reply(true, {});
      }
      const reference = request.params?.reference;
      if (reference !== undefined && (typeof reference !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(reference))) return reply(false, { code: 'invalid_request', message: 'Invalid reference' });
      if (request.op === 'session.release') {
        if (!reference) return reply(false, { code: 'invalid_request', message: 'Invalid reference' });
        const leases = item.references?.get(scope);
        leases?.delete(reference);
        if (leases && !leases.size) item.references.delete(scope);
        if (item.references && !item.references.size) { item.unreferencedAt = Date.now(); scheduleCollect(item, graceMs); }
        return reply(true, {});
      }
      if (request.op === 'session.models') {
        try { const models = await item.client.getAvailableModels(); return reply(true, { models: models.slice(0, 1000).map(model => ({ provider: model.provider, id: model.id })) }); }
        catch { return reply(false, { code: 'unavailable', message: 'Models unavailable' }); }
      }
      if (request.op === 'session.snapshot') {
        if (reference && !item.persisted) {
          prune(item);
          const leases = item.references.get(scope) || new Map();
          if (!leases.has(reference) && leases.size >= 256) return reply(false, { code: 'unavailable', message: 'Too many references' });
          const created = !leases.has(reference);
          leases.set(reference, Date.now() + leaseMs); item.references.set(scope, leases); item.unreferencedAt = null; if (created) scheduleCollect(item, leaseMs);
        }
        try {
          const state = await item.client.getState();
          const transcript = await fetchTranscript(item.client, request.params?.before);
          if (item.closing || mutations.get(id) === 'delete') return reply(false, { code: 'conflict', message: 'Session is being deleted' });
          // Messages typed into a running Pi (for example via its TUI) wait in
          // the steering/follow-up queues until Pi consumes them; expose them
          // so Chat shows what is pending rather than hiding the user's words.
          const queueList = value => Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : [];
          const queued = { steering: queueList(state.steering), followUp: queueList(state.followUp) };
          const hasQueued = queued.steering.length > 0 || queued.followUp.length > 0;
          if (hasQueued) {
            for (const key of ['steering', 'followUp']) {
              queued[key] = queued[key].slice(0, 20).map(entry => entry.slice(0, 2048));
            }
          }
          if (state.sessionId !== id) {
            if (!state.sessionId || (managed.has(state.sessionId) && managed.get(state.sessionId) !== item)) throw Error('Session conflict');
            managed.delete(id); managed.set(state.sessionId, item); item.persisted = false; item.id = state.sessionId;
            item.references ||= new Map(); item.unreferencedAt = item.references.size ? null : Date.now();
          }
          if (!item.persisted && state.sessionFile) {
            try { await fs.access(state.sessionFile); item.persisted = true; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
          }
          const diagnostics = request.params?.before === undefined ? cleanDiagnostic(item.client.getStderr()).slice(-8192) : '';
          const pi = request.params?.before === undefined ? {
            ...(Number.isSafeInteger(state.sessionVersion) ? { sessionVersion: state.sessionVersion } : {}),
            commands: item.commands, diagnostics, events: item.events, ...(state.ui ? { ui: state.ui } : {}),
          } : undefined;
          let page;
          try { page = messagePage(transcript, request.params?.before, Buffer.byteLength(JSON.stringify(pi || {}))); }
          catch { return reply(false, { code: 'invalid_request', message: 'Invalid cursor' }); }
          return reply(true, {
            id: state.sessionId, name: state.sessionName?.slice(0, 256), streaming: state.isStreaming, temporary: !item.persisted,
            ...(state.model ? { model: { provider: state.model.provider, id: state.model.id } } : {}),
            ...(typeof state.thinkingLevel === 'string' && state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}),
            ...(hasQueued ? { queued } : {}),
            ...(pi ? { pi } : {}), ...page,
          });
        }
        catch { return reply(false, { code: 'unavailable', message: 'Session unavailable' }); }
      }
      if (item.busy) return reply(false, { code: 'conflict', message: 'Session is busy' });
      if (request.op === 'session.close' && item.references && prune(item)) return reply(false, { code: 'conflict', message: 'Session is in use' });
      item.busy = true;
      try {
        if (request.op === 'session.set_model') {
          const { provider, model } = request.params || {};
          if (typeof provider !== 'string' || !provider || provider.length > 256 || typeof model !== 'string' || !model || model.length > 256) return reply(false, { code: 'invalid_request', message: 'Invalid model' });
          const state = await item.client.getState();
          if (state.isStreaming) return reply(false, { code: 'conflict', message: 'Session is busy' });
          await item.client.setModel(provider, model);
          return reply(true, {});
        }
        if (request.op === 'session.prompt') {
          const message = request.params?.message;
          if (typeof message !== 'string' || !message.trim() || Buffer.byteLength(message) > 262144) return reply(false, { code: 'invalid_request', message: 'Invalid message' });
          const result = await item.client.prompt(message);
          return reply(true, { disposition: result });
        }
        const state = await item.client.getState();
        if (state.isStreaming) return reply(false, { code: 'conflict', message: 'Session is busy' });
        try { if (state.sessionFile) { await fs.access(state.sessionFile); return reply(false, { code: 'conflict', message: 'Session has already started' }); } }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (item.references && prune(item)) return reply(false, { code: 'conflict', message: 'Session is in use' });
        item.closing = true;
        await item.client.stop();
        managed.delete(request.params.session);
        return reply(true, {});
      } catch (error) {
        item.closing = false;
        if (request.op === 'session.prompt' && error instanceof Error) {
          item.events.push(cleanDiagnostic(error.message).slice(0, 1000));
          if (item.events.length > 20) item.events.shift();
        }
        return reply(false, { code: 'unavailable', message: 'Session unavailable' });
      }
      finally { item.busy = false; }
    }
    if (request.op === 'sessions.list') {
      try {
        const { SessionManager } = await loadPi();
        const params = request.params || {};
        const limit = params.limit === undefined ? 50 : params.limit;
        const cursor = params.cursor === undefined ? '0' : params.cursor;
        if (!Number.isInteger(limit) || limit < 1 || limit > 100 || typeof cursor !== 'string' || !/^(0|[1-9][0-9]{0,8})$/.test(cursor)) return reply(false, { code: 'invalid_request', message: 'Invalid pagination' });
        const { rows } = await kanbanBoard();
        const offset = Number(cursor);
        const sessions = rows.slice(offset, offset + limit).map(({ session, status, position }) => (
          { id: session.id, ...(session.name ? { name: session.name.slice(0, 256) } : {}), created: session.created.toISOString(), modified: session.modified.toISOString(), messageCount: session.messageCount,
            status, ...(position !== undefined ? { position } : {}) }));
        return reply(true, { sessions, nextCursor: offset + limit < rows.length ? String(offset + limit) : null });
      } catch { return reply(false, { code: 'unavailable', message: 'Sessions unavailable' }); }
    }
    if (request.op === 'kanban.move' || request.op === 'kanban.order') {
      // In progress is a mirror of live leases: never a drag source, target
      // or reorder scope. Only the two judgment columns are writable.
      try {
        const params = request.params || {};
        if (params.column !== 'todo' && params.column !== 'done') return reply(false, { code: 'invalid_request', message: 'Column must be todo or done' });
        const { rows, positions } = await kanbanBoard();
        const store = openKanban();
        if (request.op === 'kanban.order') {
          if (!Array.isArray(params.ids) || params.ids.some(id => typeof id !== 'string')) return reply(false, { code: 'invalid_request', message: 'Invalid order' });
          columnIds(rows, positions, params.column, params.ids);
          store.replaceColumnPositions(params.ids);
        } else {
          const { session, status } = rows.find(row => row.session.id === params.session) ?? {};
          if (!session) return reply(false, { code: 'not_found', message: 'Session not found' });
          if (status === 'running') return reply(false, { code: 'conflict', message: 'Running sessions cannot be moved' });
          const stat = await fs.lstat(session.path);
          store.setStatus(session.id, params.column, fingerprintOf(stat));
          const moved = await kanbanBoard();
          const ids = columnIds(moved.rows, moved.positions, params.column, undefined);
          ids.splice(ids.indexOf(session.id), 1);
          if (params.before === undefined || params.before === null) ids.push(session.id);
          else {
            if (!ids.includes(params.before)) return reply(false, { code: 'invalid_request', message: 'Unknown neighbour' });
            ids.splice(ids.indexOf(params.before), 0, session.id);
          }
          store.replaceColumnPositions(ids);
        }
        options.onSessionsChanged?.();
        return reply(true, {});
      } catch (error) {
        return reply(false, { code: 'invalid_request', message: error instanceof Error && error.message.includes('Order') ? 'Order does not cover the column' : 'Kanban update failed' });
      }
    }
    if (request.op !== 'pi.get_state') return reply(false, { code: 'unsupported', message: 'Unsupported operation' });
    if (running) return reply(false, { code: 'unavailable', message: 'Pi is busy' });
    running = true;
    let client, timer;
    try {
      client = await createClient();
      const state = await Promise.race([
        (async () => { await client.start(); return client.getState(); })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), 10000); }),
      ]);
      reply(true, state);
    } catch { reply(false, { code: 'unavailable', message: 'Pi state unavailable' }); }
    finally {
      clearTimeout(timer);
      if (client) { try { await client.stop(); } catch {} }
      running = false;
    }
  };
  handler.releaseScope = scope => {
    for (const id of subscriptions.get(scope)?.keys() ?? []) unsubscribe(scope, id);
    for (const item of managed.values()) if (!item.persisted && item.references.delete(scope)) prune(item);
  };
  handler.stop = () => { stopped = true; for (const scope of subscriptions.keys()) handler.releaseScope(scope); for (const item of managed.values()) { cancelCollect(item); void item.client.stop().catch(() => {}); } managed.clear(); };
  return handler;
}
module.exports = { createPiHandler };
