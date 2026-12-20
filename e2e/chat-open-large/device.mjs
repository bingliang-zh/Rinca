// Runs inside the hermetic container: a mock Fleet DEVICE for the
// "a day-long session no longer opens forever" story (the real incident was
// a ~40 MB session whose chat pane spun in the Fleet web app). It embeds the
// REAL gateway RPC layer (createPiHandler with transcript paging) and a
// scripted transcript that is large in total but small in its newest window,
// the shape a long working session has: hundreds of chunky messages behind a
// fresh tail.
//
// The mock also plays the part of physics: serving the WHOLE transcript is
// modelled as a 16-second serialization stall — just past the hub's 15-second
// device RPC timeout — so a gateway that regresses to full-list questions
// makes the pane hang again and this spec goes red on the user-visible
// symptom, not just on a wire-detail assertion. Every `messages` question the
// gateway asks is recorded to /tmp/messages-calls.json for the spec to read.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WebSocket = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/node_modules/ws');
const fs = require('node:fs');
const YAML = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/node_modules/yaml');
const { createPiHandler } = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-state');
const { pageMessages } = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-images');
const { ensureDeviceCredential } = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/index');

const hub = 'http://127.0.0.1:4000';
const home = '/tmp/mock-device-home';
const session = 'chat-open-large-session';
const sessionFile = '/tmp/chat-open-large-session.jsonl';
// ~40 KB x 300 ≈ 12 MB of transcript: above the size where the real worker's
// full-list serialization passed the hub timeout, while a byte-budgeted
// window stays small. The tail must read like a session that just finished
// working, since that is what the opened pane must show.
const big = (tag, size) => `${tag} ${'x'.repeat(size)}`;
const transcript = Array.from({ length: 300 }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', timestamp: 1700000000000 + index * 1000,
  stopReason: 'stop', content: big(index === 299 ? 'the fresh tail reply' : `m${index}`, 40 * 1024),
}));

class MockPiClient {
  constructor() {
    this.listeners = []; this.messages = transcript; this.exited = false; this.calls = [];
  }
  onEvent(listener) { this.listeners.push(listener); }
  emit(event) { for (const listener of this.listeners) listener(event); }
  async start() {}
  async stop() { this.exited = true; }
  async getCommands() { return []; }
  getStderr() { return ''; }
  async getState() { return { sessionId: session, sessionFile, isStreaming: false }; }
  async getMessages(params = {}) {
    const paged = params.before !== undefined || params.maxBytes !== undefined;
    this.calls.push({ paged, ...(paged ? { before: params.before, maxBytes: params.maxBytes } : {}) });
    fs.writeFileSync('/tmp/messages-calls.json', JSON.stringify(this.calls));
    if (!paged) await new Promise(resolve => setTimeout(resolve, 16_000)); // The serialization stall.
    return paged ? pageMessages(this.messages, params.before, params.maxBytes)
      : this.messages.map(message => ({ ...message }));
  }
  async enableUi() { return { revision: 1, prompt: null }; }
  async prompt(message) {
    this.messages.push({ role: 'user', timestamp: Date.now(), stopReason: 'stop', content: message });
    this.emit({ type: 'session_changed' });
    return 'completed';
  }
}

fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(`${home}/config.yaml`, `hubs:\n  - ${hub}\n`);
fs.writeFileSync(sessionFile, 'session');
fs.writeFileSync('/tmp/messages-calls.json', '[]');
// Auth-off container Hub (spec 63): credential-free enrollment onto the
// trusted-LAN identity, matching the browser-side fixture identity.
await ensureDeviceCredential(home, hub, '');
const credential = YAML.parse(fs.readFileSync(`${home}/credentials.yaml`, 'utf8'))[hub];

const handler = createPiHandler(async () => new MockPiClient(), {
  workingDirectory: () => '/tmp/cwd',
  loadPi: async () => ({
    RpcClient: MockPiClient, builtinCommands: [],
    SessionManager: { listAll: async () => [{ id: session, path: sessionFile, cwd: '/tmp/cwd',
      created: new Date(1700000000000), modified: new Date(1701000000000), messageCount: 1 }] },
    getAgentDir: () => '/tmp/mock-device-agent',
  }),
});

const socket = new WebSocket(hub.replace('http', 'ws') + '/api/fleet/device/connect',
  { headers: { Authorization: `Bearer ${credential}` } });
socket.on('open', () => {
  socket.send(JSON.stringify({ v: 1, type: 'event', op: 'gateway.revision', revision: 'e'.repeat(64) }));
  console.log('[mock-device] connected');
});
socket.on('message', data => handler(data, reply => {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply));
}, socket));
socket.on('close', () => { console.error('[mock-device] hub connection closed'); process.exit(1); });
fs.writeFileSync('/tmp/expected.json', JSON.stringify({ session }));
console.log('[mock-device] session', session);
