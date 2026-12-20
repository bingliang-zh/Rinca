const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createDialogBroker, attachPiDialogs } = require('../../pi-ui-dialogs');

test('a Pi extension receives the browser-selected value through the dialog bridge', { timeout: 30000 }, async t => {
  try { await (await import('../pi-path.mjs')).installedPi(); } catch { t.skip('Installed Pi SDK is unavailable'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-ui-dialog-'));
  const before = { agent: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE };
  process.env.PI_CODING_AGENT_DIR = dir; process.env.PI_OFFLINE = '1';
  await fs.mkdir(path.join(dir, 'extensions'));
  await fs.writeFile(path.join(dir, 'extensions', 'probe.js'), `import { writeFileSync } from 'node:fs'; export default function(pi) { pi.registerCommand('probe', { handler: async (_args, ctx) => { const value = await ctx.ui.select('Choose', ['Alpha', 'Beta']); writeFileSync(process.env.PI_CODING_AGENT_DIR + '/result', value || 'cancel'); } }); }`);
  const pi = await (await import('../pi-path.mjs')).installedPi();
  const manager = pi.SessionManager.create(dir);
  for (let n = 0; n < 30; n++) manager.appendMessage({ role: 'user', content: [{ type: 'text', text: `Probe message ${n} ` + 'word '.repeat(20) }], timestamp: Date.now() });
  let input;
  const terminal = { columns: 80, rows: 24, kittyProtocolActive: false, start(callback) { input = callback; }, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
  const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await pi.createAgentSessionServices({ cwd, agentDir });
    return { ...await pi.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
  };
  const runtime = await pi.createAgentSessionRuntime(factory, { cwd: dir, agentDir: dir, sessionManager: manager });
  const ui = new pi.InteractiveMode(runtime, { terminal, tuiMode: 'fullscreen' });
  const broker = createDialogBroker(); attachPiDialogs(ui, broker);
  try {
    await ui.init(); void ui.run();
    for (let n = 0; n < 100 && !ui.renderer.currentLayout; n++) await new Promise(resolve => setTimeout(resolve, 20));
    const frame = ui.renderer.currentLayout;
    const findScroll = box => box.scrollView === frame.primaryScrollView ? box : box.children.map(findScroll).find(Boolean);
    const scroll = findScroll(frame.root);
    assert.ok(scroll.scrollContentLines.length > terminal.rows);
    assert.ok(scroll.scrollContentLines.some(line => line.includes('Probe message 0')));
    for (const char of '/probe') input(char); input('\r');
    for (let n = 0; n < 100 && !broker.snapshot().prompt; n++) await new Promise(resolve => setTimeout(resolve, 20));
    const prompt = broker.snapshot().prompt;
    assert.deepEqual(prompt.options, ['Alpha', 'Beta']);
    assert.equal(broker.respond(prompt.id, 'Beta'), true);
    let result;
    for (let n = 0; n < 100 && !result; n++) { await new Promise(resolve => setTimeout(resolve, 20)); try { result = await fs.readFile(path.join(dir, 'result'), 'utf8'); } catch {} }
    assert.equal(result, 'Beta');
    await fs.unlink(path.join(dir, 'result'));
    for (const char of '/probe') input(char); input('\r');
    for (let n = 0; n < 100 && !broker.snapshot().prompt; n++) await new Promise(resolve => setTimeout(resolve, 20));
    const handoffId = broker.snapshot().prompt.id;
    const native = broker.handoff();
    assert.equal(broker.respond(handoffId, 'Beta'), false);
    await new Promise(resolve => setTimeout(resolve, 20));
    input('\r');
    await native;
    for (let n = 0; n < 100 && result !== 'Alpha'; n++) { await new Promise(resolve => setTimeout(resolve, 20)); try { result = await fs.readFile(path.join(dir, 'result'), 'utf8'); } catch {} }
    assert.equal(result, 'Alpha');
  } finally {
    broker.close(); ui.stop(); await runtime.dispose();
    for (const [key, value] of Object.entries({ PI_CODING_AGENT_DIR: before.agent, PI_OFFLINE: before.offline })) value === undefined ? delete process.env[key] : process.env[key] = value;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
