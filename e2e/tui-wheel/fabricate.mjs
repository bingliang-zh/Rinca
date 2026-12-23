// Runs inside the hermetic container with the freshly npm-installed Pi.
// Registers the fixture provider and fabricates ONE persisted session whose
// transcript is long enough that the Pi TUI renders more history than one
// terminal viewport holds; the browser spec then wheel-scrolls upward in the
// real xterm pane and must find the earliest marker near the top of the log.
process.env.PI_CODING_AGENT_DIR ||= '/tmp/pi-agent';

const fs = await import('node:fs');
const { installedPi } = await import('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-path.mjs');

const dir = '/tmp/cwd';
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(`${process.env.PI_CODING_AGENT_DIR}/models.json`, JSON.stringify({
  providers: {
    fixture: {
      baseUrl: 'http://127.0.0.1:5100/v1',
      api: 'openai-completions',
      apiKey: 'fixture',
      models: [{ id: 'fixture', name: 'Fixture', supportsUsageInStreaming: false }],
    },
  },
}, null, 2));

const pi = await installedPi();
const manager = pi.SessionManager.create(dir);
// ~120 short turns: comfortably more rendered history than a ~40-row
// viewport, so the wheel has somewhere to go. Messages must be structurally
// real Pi messages: string content crashes the TUI (message.content.some is
// not a function) and usage-less assistant messages crash the footer totals
// (addUsageToTotals reads usage.input/cost.total unconditionally).
const usage = {
  input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 1500,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};
for (let index = 0; index < 120; index++) {
  const role = index % 2 ? 'assistant' : 'user';
  const text = `${role === 'user' ? 'question' : 'answer'} MSG${String(index).padStart(3, '0')} ${'lorem ipsum dolor sit amet '.repeat(2)}`;
  if (role === 'user') {
    manager.appendMessage({ role, content: [{ type: 'text', text }], timestamp: Date.now() });
  } else {
    manager.appendMessage({ role, content: [{ type: 'text', text }], api: 'openai-completions', provider: 'fixture', model: 'fixture', usage, stopReason: 'stop', timestamp: Date.now() });
  }
}

fs.writeFileSync('/tmp/expected.json', JSON.stringify({ session: manager.getSessionId() }));
console.log('[fabricate] session', manager.getSessionId());
