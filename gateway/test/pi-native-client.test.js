const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { NativePiClient } = require('../pi-native-client');
const { createPiHandler } = require('../pi-state');

test('terminal reads wait for new output and unblock immediately on data', async () => {
  const client = new NativePiClient({ cwd: os.tmpdir() });
  const pending = client.waitTerminal(0, 1000);
  client.appendTerminal('next frame');
  assert.equal((await pending).data, 'next frame');
  assert.equal((await client.waitTerminal(1, 10)).data, '');
});

test('a saved Pi read result is available as a session image without sending bytes in the snapshot', { timeout: 30000 }, async t => {
  let pi;
  try { pi = await (await import('../pi-path.mjs')).installedPi(); } catch { t.skip('Installed Pi SDK is unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-pi-image-'));
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = dir; process.env.PI_OFFLINE = '1';
  const handler = createPiHandler();
  try {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC';
    await fs.writeFile(path.join(dir, 'screenshot.png'), Buffer.from(png, 'base64'));
    const read = await pi.createReadTool(dir).execute('read-1', { path: 'screenshot.png' });
    const raster = read.content.find(part => part.type === 'image');
    assert.equal(raster?.mimeType, 'image/png');
    await fs.unlink(path.join(dir, 'screenshot.png')); // The preview uses session content, not the original path.
    const manager = pi.SessionManager.create(dir);
    const timestamp = Date.now();
    manager.appendMessage({ role: 'user', content: 'Show me the screenshot', timestamp });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'screenshot.png' } }],
      api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', timestamp,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    manager.appendMessage({ role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: read.content, isError: false, timestamp });
    const session = manager.getSessionId();
    const request = async (op, params) => {
      let response;
      await handler(JSON.stringify({ v: 1, type: 'request', id: 'test', op, params: { session, ...params } }), value => { response = value; });
      return response;
    };
    const snapshot = await request('session.snapshot');
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot.error));
    assert.ok(!JSON.stringify(snapshot).includes(raster.data));
    const image = snapshot.result.messages.find(message => message.role === 'toolResult').images[0].id;
    const result = await request('session.image', { image, offset: 0 });
    assert.deepEqual(result.result, { mimeType: raster.mimeType, data: raster.data, bytes: Buffer.from(raster.data, 'base64').length });
    assert.equal((await request('session.image', { session: 'other-session', image, offset: 0 })).error.code, 'not_found');
    assert.equal((await request('session.image', { image, offset: 3 })).error.code, 'invalid_request');
  } finally {
    handler.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Chat queues and interrupts on the same Pi turn started by native TUI Enter', { timeout: 15000 }, async t => {
  try { await (await import('../pi-path.mjs')).installedPi(); } catch { t.skip('Installed Pi SDK is unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-pi-abort-'));
  let started = false, closed = false;
  const provider = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': keep open\n\n');
    started = true;
    res.on('close', () => { closed = true; });
  });
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = dir; process.env.PI_OFFLINE = '1';
  const handler = createPiHandler(undefined, { workingDirectory: () => dir });
  t.after(async () => {
    handler.stop();
    if (provider.listening) {
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
    }
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  await fs.writeFile(path.join(dir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'abort-model' }],
  } } }));
  const request = async (op, params = {}) => {
    let response;
    await handler(JSON.stringify({ v: 1, type: 'request', id: 'test', op, params }), value => { response = value; });
    assert.equal(response.ok, true, JSON.stringify(response.error));
    return response.result;
  };
  const { id: session } = await request('sessions.create');
  await request('session.set_model', { session, provider: 'fixture', model: 'abort-model' });
  await request('session.terminal_input', { session, data: 'Start a streaming reply from TUI\r' });
  for (let i = 0; i < 100 && !started; i++) await delay(30);
  assert.equal(started, true);
  await request('session.ui_enable', { session });
  assert.equal((await request('session.snapshot', { session })).streaming, true);
  const first = 'Queue this from Chat', second = 'Then check the second item';
  assert.deepEqual(await request('session.prompt', { session, message: first }), { disposition: 'queued' });
  assert.deepEqual(await request('session.prompt', { session, message: second }), { disposition: 'queued' });
  const working = await request('session.snapshot', { session });
  assert.deepEqual(working.queued, { steering: [first, second], followUp: [] });
  assert.ok(working.messages.some(message => message.text === 'Start a streaming reply from TUI'));
  assert.ok(!working.messages.some(message => message.text === first || message.text === second));
  await request('session.abort', { session });
  for (let i = 0; i < 100 && !closed; i++) await delay(30);
  assert.equal(closed, true);
  const snapshot = await request('session.snapshot', { session });
  assert.equal(snapshot.id, session);
  assert.equal(snapshot.streaming, false);
  assert.ok(snapshot.pi.ui);
  await request('session.abort', { session }); // A stale Escape is harmless once idle.
  assert.deepEqual(await request('session.prompt', { session, message: 'Start a new turn from Chat' }), { disposition: 'accepted' });
  assert.equal((await request('session.snapshot', { session })).streaming, true);
  await request('session.abort', { session });
});

test('SDK session and native terminal share an interactive extension', { timeout: 30000 }, async t => {
  try { await (await import('../pi-path.mjs')).installedPi(); } catch { t.skip('Installed Pi SDK is unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-pi-'));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE, result: process.env.PI_NATIVE_TEST_RESULT };
  process.env.PI_CODING_AGENT_DIR = dir; process.env.PI_OFFLINE = '1'; process.env.PI_NATIVE_TEST_RESULT = path.join(dir, 'result.json');
  await fs.writeFile(path.join(dir, 'models.json'), JSON.stringify({ providers: { fixture: {
    baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'ui-model-alpha' }, { id: 'ui-model-beta' }],
  } } }));
  await fs.mkdir(path.join(dir, 'extensions'));
  await fs.writeFile(path.join(dir, 'extensions', 'nativecheck.js'), `import { writeFileSync } from 'node:fs'; export default function(pi) { pi.registerCommand('nativecheck', { handler: async (_args, ctx) => { const choice = await ctx.ui.select('NATIVE_CHECK', ['Alpha', 'Beta']); writeFileSync(process.env.PI_NATIVE_TEST_RESULT, JSON.stringify({ choice, id: ctx.sessionManager.getSessionId() })); } }); }`);
  await fs.writeFile(path.join(dir, 'extensions', 'customcheck.js'), `export default function(pi) {
    pi.registerCommand('customcheck', { handler: async (_args, ctx) => {
      await ctx.ui.custom((tui, theme, keys, done) => {
        let index = 0;
        return { render: () => [theme.fg('accent', 'CUSTOM_CHECK ' + index)], invalidate() {},
          handleInput: key => { if (key === 'j') index++; if (key === '\\r') done(index); } };
      }, { overlay: true });
    } });
  }`);
  const client = new NativePiClient({ cwd: dir });
  const uiEvents = []; client.onEvent(event => { if (event.type === 'ui_changed') uiEvents.push(event.ui); });
  try {
    await client.start(); const before = await client.getState();
    assert.equal(typeof before.thinkingLevel, 'string');
    await client.prompt('/nativecheck');
    let cursor = 0, output = '';
    for (let i = 0; i < 100 && !output.includes('NATIVE_CHECK'); i++) {
      await new Promise(resolve => setTimeout(resolve, 30)); const page = client.readTerminal(cursor); cursor = page.cursor; output += page.data;
    }
    assert.ok(output.includes('NATIVE_CHECK'));
    client.writeTerminal('\r');
    let result;
    for (let i = 0; i < 100 && !result; i++) {
      await new Promise(resolve => setTimeout(resolve, 30));
      try { result = JSON.parse(await fs.readFile(process.env.PI_NATIVE_TEST_RESULT, 'utf8')); } catch {}
    }
    assert.deepEqual(result, { choice: 'Alpha', id: before.sessionId });
    assert.equal((await client.getState()).sessionId, before.sessionId);
    await fs.rm(process.env.PI_NATIVE_TEST_RESULT);
    await client.enableUi(); await client.prompt('/nativecheck');
    let dialog;
    for (let i = 0; i < 100 && !dialog; i++) { await new Promise(resolve => setTimeout(resolve, 30)); dialog = (await client.getState()).ui?.prompt; }
    assert.deepEqual(dialog.options, ['Alpha', 'Beta']);
    await client.respondUi(dialog.id, 'Beta');
    result = undefined;
    for (let i = 0; i < 100 && !result; i++) { await new Promise(resolve => setTimeout(resolve, 30)); try { result = JSON.parse(await fs.readFile(process.env.PI_NATIVE_TEST_RESULT, 'utf8')); } catch {} }
    assert.deepEqual(result, { choice: 'Beta', id: before.sessionId });
    const waitForPrompt = async predicate => {
      for (let i = 0; i < 100; i++) {
        const prompt = (await client.getState()).ui?.prompt;
        if (predicate(prompt)) return prompt;
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.fail('Expected Pi component was not published');
    };
    await client.prompt('/customcheck');
    const custom = await waitForPrompt(prompt => prompt?.lines?.includes('CUSTOM_CHECK 0'));
    await client.respondUi(custom.id, 'key:j');
    const updated = await waitForPrompt(prompt => prompt?.lines?.includes('CUSTOM_CHECK 1'));
    assert.notEqual(updated.id, custom.id);
    assert.equal(updated.componentId, custom.componentId);
    assert.ok(uiEvents.some(ui => ui.prompt?.lines?.includes('CUSTOM_CHECK 1')), 'updated UI is pushed');
    await assert.rejects(client.respondUi(custom.id, 'key:j'));
    await client.respondUi(updated.id, 'key:Enter');
    await waitForPrompt(prompt => !prompt);
    await client.prompt('/model');
    const models = await waitForPrompt(prompt => prompt?.search && prompt.lines.some(line => line.includes('ui-model-alpha')));
    await client.respondUi(models.id, 'query:ui-model-beta');
    const filtered = await waitForPrompt(prompt => prompt?.search?.query === 'ui-model-beta');
    assert.ok(filtered.lines.some(line => line.includes('ui-model-beta')));
    assert.ok(!filtered.lines.some(line => line.includes('ui-model-alpha')));
    await client.respondUi(filtered.id, 'key:Ctrl:s');
    await waitForPrompt(prompt => !prompt);
    assert.equal((await client.getState()).model.id, 'ui-model-beta');
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8')).defaultModel, 'ui-model-beta');
    await client.prompt('/login');
    const login = await waitForPrompt(prompt => prompt?.options?.some(option => /sign in/i.test(option)));
    await client.respondUi(login.id, null);
    await waitForPrompt(prompt => !prompt);
    await client.activateTerminal();
    client.writeTerminal('/quit\r');
    let page = client.readTerminal(client.cursor);
    const deadline = Date.now() + 5000;
    while (!page.exited && Date.now() < deadline) page = await client.waitTerminal(page.cursor, 1000);
    assert.equal(page.exited, true);
  } finally {
    await client.stop();
    for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: previous.agent, PI_OFFLINE: previous.offline, PI_NATIVE_TEST_RESULT: previous.result })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a long saved transcript snapshots newest-first and pages older content through the real worker', { timeout: 30000 }, async t => {
  let pi;
  try { pi = await (await import('../pi-path.mjs')).installedPi(); } catch { t.skip('Installed Pi SDK is unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-pi-paging-'));
  const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = dir; process.env.PI_OFFLINE = '1';
  const handler = createPiHandler();
  t.after(() => {
    handler.stop();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    return fs.rm(dir, { recursive: true, force: true });
  });
  const manager = pi.SessionManager.create(dir);
  const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  const transcript = Array.from({ length: 200 }, (_, index) => index % 2
    ? { role: 'assistant', timestamp: 1700000000000 + index * 1000, stopReason: 'stop',
      content: [{ type: 'text', text: `m${index} ${'x'.repeat(6000)}` }],
      api: 'openai-completions', provider: 'fixture', model: 'fixture', usage: usage() }
    : { role: 'user', timestamp: 1700000000000 + index * 1000, stopReason: 'stop', content: `m${index} ${'x'.repeat(6000)}` });
  for (const message of transcript) manager.appendMessage(message);
  const session = manager.getSessionId();
  const request = async (op, params) => {
    let response;
    await handler(JSON.stringify({ v: 1, type: 'request', id: 'test', op, params: { session, ...params } }), value => { response = value; });
    return response;
  };
  const head = await request('session.snapshot');
  assert.equal(head.ok, true, JSON.stringify(head.error));
  assert.ok(Buffer.byteLength(JSON.stringify(head)) < 140 * 1024, 'the head snapshot is a window, not the transcript');
  assert.ok(head.result.before, 'a long transcript offers an older-page cursor');
  const seen = [...head.result.messages];
  let before = head.result.before, pages = 1;
  while (before && pages < 120) {
    const older = await request('session.snapshot', { before });
    assert.equal(older.ok, true, JSON.stringify(older.error));
    seen.unshift(...older.result.messages);
    before = older.result.before;
    pages += 1;
  }
  assert.equal(before, null, 'the walk reaches the beginning');
  // Reassemble every message from its slices and compare against the transcript.
  const sourceText = message => typeof message.content === 'string' ? message.content : message.content.map(part => part.text || '').join('');
  for (const [index, source] of transcript.entries()) {
    const parts = seen.filter(message => message.id === String(index)).sort((a, b) => a.start - b.start);
    assert.ok(parts.length, `message ${index} arrived`);
    assert.equal(parts[0].start ?? 0, 0, `message ${index} starts at its beginning`);
    for (const [position, part] of parts.entries()) {
      if (position) assert.equal(part.start, parts[position - 1].end, `message ${index} seam ${position}`);
      assert.equal(sourceText(source).slice(part.start, part.end), part.text, `message ${index} slice ${position}`);
    }
    assert.equal(parts.at(-1).end ?? parts.at(-1).text.length, sourceText(source).length, `message ${index} reaches its end`);
  }
});
