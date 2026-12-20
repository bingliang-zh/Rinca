const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPiHandler } = require('../pi-state');

async function kanbanFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-kanban-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'sessions'), live = path.join(dir, '.fleet-kanban-live');
  await fs.mkdir(root); await fs.mkdir(live);
  const sessions = await Promise.all(['fresh', 'leased', 'stored-done', 'stale-done'].map(async (id, index) => {
    const file = path.join(root, `${id}.jsonl`);
    await fs.writeFile(file, 'x');
    return { id, path: file, created: new Date(0), modified: new Date(index + 1), messageCount: 2 };
  }));
  const handler = createPiHandler(undefined, {
    loadPi: async () => ({ getAgentDir: () => dir, SessionManager: { listAll: async () => sessions } }),
    kanbanDbPath: path.join(dir, 'kanban.db'),
  });
  const send = (op, params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), resolve));
  const lease = async id => fs.writeFile(path.join(live, `${id}.json`), JSON.stringify({ id, expiresAt: Date.now() + 60000 }));
  // A stored verdict written at the current fingerprint, plus a stale one.
  const { openKanbanStore } = require('../kanban-db');
  const store = openKanbanStore(path.join(dir, 'kanban.db'));
  const { lstat } = fs;
  store.setStatus('stored-done', 'done', `${(await lstat(sessions[2].path)).mtimeMs}:${(await lstat(sessions[2].path)).size}`);
  store.setStatus('stale-done', 'done', '1:1');
  store.close();
  await lease('leased');
  return { sessions, send, dir };
}

test('sessions.list resolves the three-value column enum from lease, stored verdict and default', async t => {
  const { send } = await kanbanFixture(t);
  const { result } = await send('sessions.list', {});
  assert.deepEqual(result.sessions.map(({ id, status }) => [id, status]), [
    ['fresh', 'todo'], ['leased', 'running'], ['stored-done', 'done'], ['stale-done', 'todo'],
  ]);
  assert.ok(result.sessions.every(session => !('path' in session) && !('mtimeMs' in session)));
});

test('kanban.move writes an equal-rights verdict and rejects running sessions and the running column', async t => {
  const { sessions, send } = await kanbanFixture(t);
  assert.equal((await send('kanban.move', { session: 'fresh', column: 'done' })).ok, true);
  assert.deepEqual((await send('sessions.list', {})).result.sessions.map(({ id, status }) => [id, status]), [
    ['fresh', 'done'], ['leased', 'running'], ['stored-done', 'done'], ['stale-done', 'todo'],
  ]);
  // Position: every moved column gets pinned; the rendered order is stored
  // position order, so 'before' lands the session directly ahead.
  assert.equal((await send('kanban.move', { session: 'stale-done', column: 'done', before: 'fresh' })).ok, true);
  const done = (await send('sessions.list', { limit: 100 })).result.sessions
    .filter(session => session.status === 'done');
  assert.deepEqual(done.every(session => Number.isInteger(session.position)), true);
  assert.deepEqual([...done].sort((a, b) => a.position - b.position).map(session => session.id),
    ['stored-done', 'stale-done', 'fresh']);
  assert.equal((await send('kanban.move', { session: 'leased', column: 'todo' })).ok, false);
  assert.equal((await send('kanban.move', { session: 'fresh', column: 'running' })).ok, false);
  assert.equal((await send('kanban.move', { session: 'missing', column: 'todo' })).ok, false);
  void sessions;
});

test('kanban.order replaces a column order atomically and cannot touch running', async t => {
  const { send } = await kanbanFixture(t);
  assert.equal((await send('kanban.order', { column: 'todo', ids: ['fresh', 'stale-done'] })).ok, true);
  const todo = (await send('sessions.list', {})).result.sessions.filter(session => session.status === 'todo');
  assert.ok(todo.every(session => Number.isInteger(session.position)));
  assert.deepEqual([...todo].sort((a, b) => a.position - b.position).map(session => session.id), ['fresh', 'stale-done']);
  assert.equal((await send('kanban.order', { column: 'todo', ids: ['fresh'] })).ok, false);
  assert.equal((await send('kanban.order', { column: 'running', ids: [] })).ok, false);
});

test('imports the retired kanban snapshot with recomputed fingerprints on first run', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-kanban-import-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'sessions');
  await fs.mkdir(root);
  const sessions = await Promise.all(['done', 'idle', 'unknown'].map(async id => {
    const file = path.join(root, `${id}.jsonl`);
    await fs.writeFile(file, 'x');
    return { id, path: file, created: new Date(0), modified: new Date(1), messageCount: 2 };
  }));
  await fs.writeFile(path.join(root, '.fleet-kanban.json'), JSON.stringify({ version: 1, sessions: {
    done: { status: 'completed' }, idle: { status: 'idle' }, unknown: { status: 'waiting' },
  } }));
  const handler = createPiHandler(undefined, {
    loadPi: async () => ({ getAgentDir: () => dir, SessionManager: { listAll: async () => sessions } }),
    kanbanDbPath: path.join(dir, 'kanban.db'),
  });
  const send = (op, params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), resolve));
  assert.deepEqual((await send('sessions.list', {})).result.sessions.map(({ id, status }) => [id, status]), [
    ['done', 'done'], ['idle', 'todo'], ['unknown', 'todo'],
  ]);
  // The import is durable: the verdict survives a handler restart.
  const again = createPiHandler(undefined, {
    loadPi: async () => ({ getAgentDir: () => dir, SessionManager: { listAll: async () => sessions } }),
    kanbanDbPath: path.join(dir, 'kanban.db'),
  });
  const restarted = await new Promise(resolve => again(JSON.stringify({ v: 1, type: 'request', id: 'l', op: 'sessions.list', params: {} }), resolve));
  assert.deepEqual(restarted.result.sessions.map(({ id, status }) => [id, status]), [['done', 'done'], ['idle', 'todo'], ['unknown', 'todo']]);
});

test('handles state requests with a disposable mocked Pi client', async () => {
  const calls = [], replies = [];
  const handle = createPiHandler(async () => ({
    start: async () => calls.push('start'),
    getState: async () => ({ isStreaming: false }),
    stop: async () => calls.push('stop'),
  }));
  await handle(JSON.stringify({ v: 1, type: 'request', id: 'a', op: 'pi.get_state', params: {} }), reply => replies.push(reply));
  assert.deepEqual(calls, ['start', 'stop']);
  assert.deepEqual(replies, [{ v: 1, type: 'response', id: 'a', ok: true, result: { isStreaming: false } }]);
});

test('returns a sanitized error when Pi fails', async () => {
  const replies = []; let stopped = false;
  const handle = createPiHandler(async () => ({ start: async () => { throw Error('/private/path'); }, stop: async () => { stopped = true; } }));
  await handle(JSON.stringify({ v: 1, type: 'request', id: 'a', op: 'pi.get_state', params: {} }), reply => replies.push(reply));
  assert.equal(stopped, true);
  assert.equal(replies[0].error.code, 'unavailable');
  assert.ok(!JSON.stringify(replies).includes('/private/path'));
});

test('ignores a startup session event before creation has registered the session', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-start-'));
  class Client {
    constructor() { this.id = 'session-created'; this.listeners = []; }
    onEvent(listener) { this.listeners.push(listener); }
    async start() { for (const listener of this.listeners) listener({ type: 'session_changed' }); }
    async getCommands() { return []; }
    async getState() { return { sessionId: this.id, sessionFile: path.join(dir, this.id), isStreaming: false }; }
    async stop() {}
  }
  const handler = createPiHandler(undefined, { workingDirectory: () => dir, loadPi: async () => ({ RpcClient: Client, cliPath: 'pi', VERSION: '1.6.1', builtinCommands: [] }) });
  try {
    const reply = await new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: 'create', op: 'sessions.create', params: {} }), resolve));
    assert.equal(reply.ok, true);
    assert.equal(reply.result.id, 'session-created');
  } finally { handler.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('collects abandoned temporary sessions after independent references expire', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-lease-'));
  let current, stopped = 0, attempts = 0, next = 0;
  class Client {
    constructor() { current = this; this.id = `session-${++next}`; this.model = { provider: 'example', id: 'first' }; }
    onEvent() {} async start() {} async getCommands() { return []; } getStderr() { return ''; }
    async getState() { return { sessionId: this.id, sessionFile: path.join(dir, this.id), isStreaming: false, model: this.model, thinkingLevel: 'high' }; }
    async getAvailableModels() { return [this.model, { provider: 'example', id: 'second' }]; }
    async setModel(provider, id) { this.model = { provider, id }; }
    async getMessages() { return []; }
    async stop() { attempts++; if (this.failOnce) { this.failOnce = false; throw Error('temporary failure'); } stopped++; }
  }
  const handler = createPiHandler(undefined, { workingDirectory: () => dir, loadPi: async () => ({ RpcClient: Client, cliPath: 'pi', VERSION: '1.6.1', builtinCommands: [{ name: 'model', description: 'Select model' }, { name: 'login', description: 'Log in' }] }), leaseMs: 100, graceMs: 60, collectIntervalMs: 10 });
  const request = (op, params = {}, scope = {}) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), resolve, scope));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    const a = {}, b = {}, created = await request('sessions.create'), session = created.result.id;
    const snapshot = await request('session.snapshot', { session, reference: 'a' }, a);
    assert.equal(snapshot.result.thinkingLevel, 'high');
    assert.deepEqual(snapshot.result.pi.commands.map(command => [command.name, command.status]), [['model', 'ready'], ['login', 'ready']]);
    assert.equal((await request('session.models', { session }, a)).result.models.length, 2);
    assert.equal((await request('session.set_model', { session, provider: 'example', model: 'second' }, a)).ok, true);
    assert.equal((await request('session.snapshot', { session, reference: 'a' }, a)).result.model.id, 'second');
    await request('session.snapshot', { session, reference: 'c' }, a);
    await request('session.snapshot', { session, reference: 'b' }, b);
    await request('session.release', { session, reference: 'a' }, a);
    const close = await request('session.close', { session }, a);
    assert.equal(close.error.code, 'conflict', 'an active reference prevents explicit close');
    await request('session.release', { session, reference: 'c' }, a);
    await pause(75);
    assert.equal(stopped, 0, 'another reference keeps the process alive');
    await pause(130);
    assert.equal(stopped, 1, 'a lost release expires and the unreferenced process stops');
    await request('sessions.create');
    current.failOnce = true;
    await pause(140);
    assert.equal(stopped, 2, 'an abandoned creation is collected after a failed stop is retried');
    assert.equal(attempts, 3);
    const persisted = await request('sessions.create');
    await fs.writeFile(path.join(dir, current.id), 'persisted');
    await pause(100);
    assert.equal(stopped, 2, 'a persisted session is retained');
    assert.equal(persisted.ok, true);
  } finally { handler.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});


test('forwards Pi UI projections to chat subscribers', async () => {
  let client;
  class Client {
    constructor() { client = this; }
    onEvent(listener) { this.emit = listener; } async start() {} async getCommands() { return []; }
    async getState() { return { sessionId: 'push', isStreaming: false }; } async stop() {}
  }
  const handler = createPiHandler(undefined, { workingDirectory: () => os.tmpdir(), loadPi: async () => ({ RpcClient: Client, builtinCommands: [] }) });
  const messages = [], scope = {};
  const request = (op, params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), message => { messages.push(message); if (message.type === 'response') resolve(message); }, scope));
  try {
    const created = await request('sessions.create', {});
    await request('session.subscribe', { session: created.result.id, subscription: 'sub', mode: 'chat' });
    const ui = { revision: 3, prompt: { id: 'p', kind: 'component', componentId: 'c', title: 'Pi', lines: ['next'] } };
    client.emit({ type: 'ui_changed', ui });
    assert.deepEqual(messages.at(-1).event, { type: 'ui', ui });
  } finally { handler.stop(); }
});

test('carries pending steering and follow-up queues in the session snapshot', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-queue-'));
  const file = path.join(dir, 'session.jsonl');
  await fs.writeFile(file, 'session');
  const state = { sessionId: 'queued', sessionFile: file, isStreaming: true,
    steering: ['Check the failing test first', 42], followUp: ['y'.repeat(3000)] };
  class Client {
    onEvent() {} async start() {} async getCommands() { return []; } async stop() {}
    getStderr() { return ''; }
    async getState() { return { ...state }; } async getMessages() { return []; }
  }
  const handler = createPiHandler(undefined, { loadPi: async () => ({ RpcClient: Client, builtinCommands: [], SessionManager: {
    listAll: async () => [{ id: 'queued', path: file, cwd: dir }],
  } }) });
  try {
    const reply = await new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: 's', op: 'session.snapshot', params: { session: 'queued' } }), resolve));
    assert.equal(reply.ok, true);
    // Non-string entries are dropped and texts are bounded to the snapshot budget.
    assert.deepEqual(reply.result.queued, { steering: ['Check the failing test first'], followUp: ['y'.repeat(2048)] });
    // Nothing pending (or an older worker without queue reporting) omits the field.
    state.isStreaming = false; delete state.steering; delete state.followUp;
    const quiet = await new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: 's2', op: 'session.snapshot', params: { session: 'queued' } }), resolve));
    assert.equal(quiet.ok, true);
    assert.equal('queued' in quiet.result, false);
  } finally { handler.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('deletes a streaming session opened by two subscribers even while a prompt is pending', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-delete-open-'));
  const file = path.join(dir, 'session.jsonl');
  let client, finishPrompt, promptStarted;
  const started = new Promise(resolve => { promptStarted = resolve; });
  class Client {
    constructor() { client = this; }
    onEvent() {} async start() {} async getCommands() { return []; }
    async getState() { return { sessionId: 'one', sessionFile: file, isStreaming: true }; }
    async prompt() { promptStarted(); return new Promise(resolve => { finishPrompt = resolve; }); }
    async stopAndWait() { throw Error('delete must not stop the worker'); }
    async stop() { this.exited = true; }
  }
  await fs.writeFile(file, 'session');
  const handler = createPiHandler(undefined, { loadPi: async () => ({ RpcClient: Client, builtinCommands: [], SessionManager: {
    listAll: async () => [{ id: 'one', path: file, cwd: dir }],
  } }) });
  const events = [];
  const request = (op, params, scope = {}) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), message => {
    if (message.type === 'response') resolve(message); else events.push(message);
  }, scope));
  try {
    const a = {}, b = {};
    assert.equal((await request('session.subscribe', { session: 'one', subscription: 'a', mode: 'chat' }, a)).ok, true);
    assert.equal((await request('session.subscribe', { session: 'one', subscription: 'b', mode: 'chat' }, b)).ok, true);
    const prompt = request('session.prompt', { session: 'one', message: 'hello' }, a);
    await started;
    assert.equal((await request('sessions.delete', { session: 'one' }, b)).ok, true);
    assert.notEqual(client.exited, true, 'the Pi worker stays running');
    finishPrompt('completed');
    assert.equal((await prompt).ok, true, 'the in-flight prompt is not interrupted');
    await assert.rejects(fs.access(file), { code: 'ENOENT' });
    assert.deepEqual(events.filter(event => event.event?.type === 'deleted').map(event => event.subscription).sort(), ['a', 'b']);
  } finally { handler.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('deletes a symlink catalog entry without deleting its target', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-mutation-'));
  const file = path.join(dir, 'session.jsonl'), other = path.join(dir, 'other.jsonl');
  const link = path.join(dir, 'linked.jsonl');
  const handler = createPiHandler(undefined, { loadPi: async () => ({ SessionManager: {
    listAll: async () => [{ id: 'one', path: file }, { id: 'linked', path: link }],
  } }) });
  const request = (op, params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), resolve));
  try {
    await fs.writeFile(file, 'session'); await fs.writeFile(other, 'keep'); await fs.symlink(other, link);
    assert.equal((await request('sessions.delete', { session: 'linked' })).ok, true);
    await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
    assert.equal(await fs.readFile(other, 'utf8'), 'keep');
  } finally { handler.stop(); await fs.rm(dir, { recursive: true, force: true }); }
});

test('sends a replay boundary after terminal catch-up, including an empty replay', async () => {
  class Client {
    constructor() { this.terminalStream = 'stream'; }
    onEvent() {} async start() {} async getCommands() { return []; }
    async getState() { return { sessionId: 'terminal', isStreaming: false }; } async stop() {}
    async activateTerminal() {} onTerminal() { return () => {}; }
    readTerminal(cursor) { return cursor === 0 ? { cursor: 3, data: 'abc', reset: false } : { cursor, data: '', reset: false }; }
  }
  const handler = createPiHandler(undefined, { workingDirectory: () => os.tmpdir(), loadPi: async () => ({ RpcClient: Client, builtinCommands: [] }) });
  const messages = [], scope = {};
  const request = (op, params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: op, op, params }), message => { messages.push(message); if (message.type === 'response') resolve(message); }, scope));
  try {
    const created = await request('sessions.create', {});
    await request('session.subscribe', { session: created.result.id, subscription: 'one', mode: 'terminal' });
    assert.deepEqual(messages.filter(m => m.type === 'event').map(m => [m.event.data, m.event.cursor, !!m.event.replayComplete]), [['abc', 3, false], ['', 3, true]]);
    messages.length = 0;
    await request('session.subscribe', { session: created.result.id, subscription: 'two', mode: 'terminal', cursor: 3, terminalStream: 'stream' });
    assert.deepEqual(messages.filter(m => m.type === 'event').map(m => [m.event.data, m.event.cursor, !!m.event.replayComplete]), [['', 3, true]]);
  } finally { handler.stop(); }
});

/* The Fleet chat transcript pages older content through opaque `before` cursors
   (spec 62). A long session scrolled to its beginning walks the whole chain, so
   a page boundary that drops or repeats content strands the reader, and a
   cursor invalidated by a rebuilt history must be reported as an invalid
   cursor rather than silently paging from the wrong position. */
function pagedPi(messages, id = 'paged') {
  class Client {
    onEvent() {} async start() {} async getCommands() { return []; } async stop() {}
    getStderr() { return ''; }
    async getState() { return { sessionId: id, isStreaming: false }; }
    async getMessages() { return messages.map(message => ({ ...message })); }
  }
  return Client;
}

async function pagedHandler(messages, t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-paging-'));
  const file = path.join(dir, 'paged.jsonl');
  await fs.writeFile(file, 'session');
  const handler = createPiHandler(undefined, { loadPi: async () => ({ RpcClient: pagedPi(messages), builtinCommands: [], SessionManager: {
    listAll: async () => [{ id: 'paged', path: file, cwd: dir }],
  } }) });
  t.after(() => { handler.stop(); return fs.rm(dir, { recursive: true, force: true }); });
  let requestId = 0;
  const request = (params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: 'snapshot-' + (++requestId), op: 'session.snapshot', params }), resolve));
  return { request };
}

const longTranscript = (count, size) => Array.from({ length: count }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', timestamp: 1000 + index, stopReason: 'stop',
  content: `m${index} ` + 'x'.repeat(size),
}));

test('before cursors walk a long transcript without dropping or repeating content', async t => {
  const messages = longTranscript(200, 10 * 1024);
  const { request } = await pagedHandler(messages, t);
  const slices = [];
  let before, pages = 0;
  for (;;) {
    const reply = await request(before ? { session: 'paged', before } : { session: 'paged' });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    pages += 1;
    assert.ok(pages < 100, 'paging terminates');
    slices.push(...reply.result.messages);
    if (!reply.result.before) break;
    before = reply.result.before;
  }
  assert.deepEqual([...new Set(slices.map(message => message.id))].sort((a, b) => Number(a) - Number(b)),
    messages.map((_, index) => String(index)), 'every message appears');
  // Rebuild each message from its slices: the walk must cover every byte exactly once.
  for (const [index, source] of messages.entries()) {
    const parts = slices.filter(message => message.id === String(index)).sort((a, b) => a.start - b.start);
    assert.equal(parts[0].start ?? 0, 0, `message ${index} starts at its beginning`);
    for (const [position, part] of parts.entries()) {
      if (position) assert.equal(part.start, parts[position - 1].end, `message ${index} slices join at the exact seam`);
      assert.equal(source.content.slice(part.start, part.end), part.text, `message ${index} slice ${position} carries its text`);
    }
    assert.equal(parts.at(-1).end ?? parts.at(-1).text.length, source.content.length, `message ${index} reaches its end`);
  }
});

test('a before cursor into a rebuilt transcript reports an invalid cursor', async t => {
  let messages = longTranscript(200, 10 * 1024);
  const { request } = await pagedHandler(messages, t);
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true);
  assert.ok(head.result.before, 'a long transcript pages');
  // Pi compacts the session: the transcript collapses to a summary plus a tail,
  // so the deep cursor a scrolled reader held addresses a position that no
  // longer exists.
  messages.length = 0;
  messages.push({ role: 'assistant', timestamp: 5000, stopReason: 'stop', content: 'Compacted summary ' + 's'.repeat(4096) }, ...longTranscript(10, 1024));
  const retried = await request({ session: 'paged', before: head.result.before });
  assert.equal(retried.ok, false);
  assert.equal(retried.error.code, 'invalid_request');
  // The fresh snapshot without a cursor reflects the rebuilt history and is
  // scrollable again on its own terms.
  const fresh = await request({ session: 'paged' });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.result.before, null, 'the compacted transcript fits one page');
});

test('a before cursor whose slice offset exceeds the message text is invalid', async t => {
  const messages = longTranscript(4, 2048);
  const { request } = await pagedHandler(messages, t);
  const cursor = Buffer.from(`0:${messages[0].content.length + 1}`).toString('base64url');
  const reply = await request({ session: 'paged', before: cursor });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'invalid_request');
});

/* A worker that knows transcript paging answers `messages` with byte-budgeted
   windows; a worker that does not is called without parameters and answers
   with the full array. The Gateway must use the windows when offered and fall
   back transparently, keeping the snapshot contract (absolute message ids,
   cursors, e2e timing across window seams) identical. */
function pagedWorkerPi(messages, { id = 'paged', pageCap = Infinity, supportsPaging = true, rejectsPaging = false } = {}) {
  const { pageMessages } = require('../pi-images');
  const calls = [];
  class Client {
    static calls = calls;
    onEvent() {} async start() {} async getCommands() { return []; } async stop() {}
    getStderr() { return ''; }
    async getState() { return { sessionId: id, isStreaming: false }; }
    async getMessages(params = {}) {
      calls.push({ ...params });
      // Like the real worker: a parameterless question always answers with the
      // full list; a parameterless-capable worker never sees page arguments.
      if (params.before === undefined && params.maxBytes === undefined) return messages.map(message => ({ ...message }));
      if (rejectsPaging) throw Error('Unsupported operation');
      if (!supportsPaging) return messages.map(message => ({ ...message }));
      return pageMessages(messages, params.before, Math.min(params.maxBytes, pageCap));
    }
  }
  return Client;
}

async function pagedWorkerHandler(messages, t, options) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-worker-paging-'));
  const file = path.join(dir, 'paged.jsonl');
  await fs.writeFile(file, 'session');
  const Client = pagedWorkerPi(messages, options);
  const handler = createPiHandler(undefined, { loadPi: async () => ({ RpcClient: Client, builtinCommands: [], SessionManager: {
    listAll: async () => [{ id: options?.id ?? 'paged', path: file, cwd: dir }],
  } }) });
  handler.Client = Client;
  t.after(() => { handler.stop(); return fs.rm(dir, { recursive: true, force: true }); });
  let requestId = 0;
  const request = (params) => new Promise(resolve => handler(JSON.stringify({ v: 1, type: 'request', id: 'snapshot-' + (++requestId), op: 'session.snapshot', params }), resolve));
  return { request, Client };
}

test('a paging worker is asked for windows, never the full transcript', async t => {
  const messages = longTranscript(400, 6 * 1024);
  const { request, Client } = await pagedWorkerHandler(messages, t);
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.ok(head.result.before, 'a long transcript still pages for the browser');
  // Every head snapshot must travel as a raw window: no parameterless call.
  assert.ok(Client.calls.length >= 1);
  assert.ok(Client.calls.every(call => call.maxBytes !== undefined || call.before !== undefined),
    'the Gateway never asks a capable worker for the whole transcript');
  assert.ok(Buffer.byteLength(JSON.stringify(head)) < 140 * 1024, 'the reply stays inside the display budget');
});

test('a paging worker still walks a long transcript without dropping or repeating content', async t => {
  const messages = longTranscript(200, 10 * 1024);
  const { request } = await pagedWorkerHandler(messages, t);
  const slices = [];
  let before, pages = 0;
  for (;;) {
    const reply = await request(before ? { session: 'paged', before } : { session: 'paged' });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    pages += 1;
    assert.ok(pages < 120, 'paging terminates');
    slices.push(...reply.result.messages);
    if (!reply.result.before) break;
    before = reply.result.before;
  }
  assert.deepEqual([...new Set(slices.map(message => message.id))].sort((a, b) => Number(a) - Number(b)),
    messages.map((_, index) => String(index)), 'every message appears');
  for (const [index, source] of messages.entries()) {
    const parts = slices.filter(message => message.id === String(index)).sort((a, b) => a.start - b.start);
    assert.equal(parts[0].start ?? 0, 0, `message ${index} starts at its beginning`);
    for (const [position, part] of parts.entries()) {
      if (position) assert.equal(part.start, parts[position - 1].end, `message ${index} slices join at the exact seam`);
      assert.equal(source.content.slice(part.start, part.end), part.text, `message ${index} slice ${position} carries its text`);
    }
    assert.equal(parts.at(-1).end ?? parts.at(-1).text.length, source.content.length, `message ${index} reaches its end`);
  }
});

test('end-to-end timing survives a raw window seam via the seed timestamp', async t => {
  // The assistant turn must land in the newest window while its user message
  // stays in an older window: only the prevUserTimestamp seed can time it.
  const messages = [
    { role: 'user', timestamp: 1000, stopReason: 'stop', content: 'do the thing' },
    { role: 'assistant', timestamp: 2000, durationMs: 500, stopReason: 'stop', content: 'x'.repeat(800 * 1024) },
  ];
  const { request } = await pagedWorkerHandler(messages, t, { pageCap: 10 * 1024 });
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.deepEqual(head.result.messages.map(message => message.role), ['assistant']);
  assert.equal(head.result.messages[0].e2eMs, 2000 + 500 - 1000, 'the page-local elapsed time spans the window boundary');
  assert.equal(head.result.messages[0].timestamp, 2000, 'the raw start timestamp rides along for per-message clocks');
  assert.equal(head.result.messages[0].endTime, 2500, 'the finished reply reports its end time');
});

test('a capped window walk hands back a cursor instead of claiming the beginning', async t => {
  const messages = longTranscript(600, 8 * 1024);
  const { request } = await pagedWorkerHandler(messages, t, { pageCap: 10 * 1024 });
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.ok(head.result.before, 'a capped walk reports more history, not the beginning');
  // The cursor must keep the walk alive: older pages continue from it.
  let before = head.result.before, pages = 1, reached = false;
  while (before && pages < 400) {
    const reply = await request({ session: 'paged', before });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    pages += 1;
    before = reply.result.before;
    if (!before) reached = true;
  }
  assert.ok(reached, `the walk reaches the beginning through the cursor chain (pages: ${pages})`);
});

test('an older worker that ignores paging parameters pages from the full list it returns', async t => {
  const messages = longTranscript(200, 10 * 1024);
  const { request, Client } = await pagedWorkerHandler(messages, t, { supportsPaging: false });
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.ok(head.result.before);
  assert.ok(Client.calls.every(call => call.maxBytes !== undefined),
    'the optimistic windowed question is what an old worker answers in full');
  const older = await request({ session: 'paged', before: head.result.before });
  assert.equal(older.ok, true);
  const headIds = head.result.messages.map(message => Number(message.id));
  const olderIds = older.result.messages.map(message => Number(message.id));
  assert.ok(Math.max(...olderIds) <= Math.min(...headIds), 'older pages address no newer messages than the head page');
  assert.ok(Math.max(...olderIds) < Math.min(...headIds)
    || older.result.messages.at(-1).end >= head.result.messages[0].start, 'a shared message joins at a consistent seam');
});

test('a worker that rejects paging parameters falls back to the full-list question', async t => {
  const messages = longTranscript(40, 4096);
  const { request, Client } = await pagedWorkerHandler(messages, t, { rejectsPaging: true });
  const head = await request({ session: 'paged' });
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.ok(Client.calls.some(call => call.before === undefined && call.maxBytes === undefined),
    'the rejected window triggers the parameterless retry');
  assert.ok(head.result.before, 'the full list still pages for the browser');
});

test('a stale cursor against a paging worker reports an invalid cursor, not a wrong page', async t => {
  const messages = longTranscript(50, 2048);
  const { request } = await pagedWorkerHandler(messages, t);
  const stale = Buffer.from(`${messages.length + 25}:0`).toString('base64url');
  const reply = await request({ session: 'paged', before: stale });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'invalid_request');
});

test('a window boundary hidden by visible-role filtering still walks to the beginning', async t => {
  // Small windows plus a filtered role guarantee the exhaustion cursor often
  // addresses a message the chat view never shows; offset-0 cursors must keep
  // the walk moving instead of erroring or repeating.
  const messages = Array.from({ length: 90 }, (_, index) => index % 3 === 2
    ? { role: 'system', timestamp: 1000 + index, content: `s${index} ${'y'.repeat(1500)}` }
    : index % 2
      ? { role: 'assistant', timestamp: 1000 + index, stopReason: 'stop', content: `a${index} ${'z'.repeat(1500)}` }
      : { role: 'user', timestamp: 1000 + index, stopReason: 'stop', content: `u${index} ${'x'.repeat(1500)}` });
  const { request } = await pagedWorkerHandler(messages, t, { pageCap: 8 * 1024 });
  const seen = [];
  let before, pages = 0;
  for (;;) {
    const reply = await request(before ? { session: 'paged', before } : { session: 'paged' });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    pages += 1;
    assert.ok(pages < 200, 'paging terminates');
    seen.push(...reply.result.messages);
    if (!reply.result.before) break;
    before = reply.result.before;
  }
  const expected = messages.flatMap((message, index) =>
    ['user', 'assistant', 'toolResult'].includes(message.role) ? [String(index)] : []);
  assert.deepEqual([...new Set(seen.map(message => message.id))].sort((a, b) => Number(a) - Number(b)),
    expected, 'every visible message appears exactly once');
});
