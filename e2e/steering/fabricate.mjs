// Runs inside the hermetic container with the freshly npm-installed Pi.
// Registers a fixture model against the local fake server and fabricates one
// persisted session, then records the ids the spec asserts against.
process.env.PI_CODING_AGENT_DIR ||= '/tmp/pi-agent';

const fs = await import('node:fs');
const { installedPi } = await import('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-path.mjs');

const dir = '/tmp/cwd';
fs.mkdirSync(dir, { recursive: true });
// The fixture provider speaks enough OpenAI for the real Pi streaming client.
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
const timestamp = Date.now();
manager.appendMessage({ role: 'user', content: 'Hello from the fixture', timestamp });

fs.writeFileSync('/tmp/expected.json', JSON.stringify({ session: manager.getSessionId() }));
console.log('[fabricate] session', manager.getSessionId());
