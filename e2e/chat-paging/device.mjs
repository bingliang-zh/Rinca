// Runs inside the hermetic container: a mock Fleet DEVICE speaking the real
// gateway protocol to the hub. It embeds the REAL gateway RPC layer
// (createPiHandler, including its messagePage pagination and cursor rules)
// and injects a mock Pi client whose transcript is scripted. That keeps the
// wire behavior production-accurate while making one operator event — an
// auto-compaction — a deterministic, instant operation: sending "/compact"
// as a prompt rebuilds the session history to a fresh small transcript and
// publishes Pi's session_changed, exactly like the real worker, so the pane
// is left holding the pagination cursor a rebuilt transcript invalidated.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WebSocket = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/node_modules/ws');
const fs = require('node:fs');
const YAML = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/node_modules/yaml');
const { createPiHandler } = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/pi-state');
const { ensureDeviceCredential } = require('/repo/e2e/vendor/hub-fleet-gateway-legacy/index');

const hub = 'http://127.0.0.1:4000';
const home = '/tmp/mock-device-home';
const session = 'chat-paging-session';
const sessionFile = '/tmp/chat-paging-session.jsonl';
const big = (tag, size) => `${tag} ${'x'.repeat(size)}`;
// ~400 x 6 KiB: the head snapshot pages at the 126 KiB budget, so a chat pane
// opened on this session starts deep and its first upward scroll walks back.
const longTranscript = () => Array.from({ length: 400 }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', timestamp: 1700000000000 + index * 1000,
  stopReason: 'stop', content: big(`m${index}`, 6000),
}));
// The compacted transcript Pi would leave behind: a summary plus a working
// tail, ~24 x 8 KiB — still large enough that the head snapshot carries a
// fresh `before` cursor, so the pane must page upward to reach the summary.
const compactedTranscript = () => [
  { role: 'assistant', timestamp: 1700100000000, stopReason: 'stop', content: big('Compacted summary of the earlier conversation', 10000) },
  ...Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', timestamp: 1700100100000 + index * 1000,
    stopReason: 'stop', content: big(`c${index}`, 8000),
  })),
];

class MockPiClient {
  constructor() {
    this.listeners = []; this.messages = longTranscript(); this.exited = false;
  }
  onEvent(listener) { this.listeners.push(listener); }
  emit(event) { for (const listener of this.listeners) listener(event); }
  async start() {}
  async stop() { this.exited = true; }
  async getCommands() { return []; }
  getStderr() { return ''; }
  async getState() { return { sessionId: session, sessionFile, isStreaming: false }; }
  async getMessages(params = {}) {
    // Mirror the real worker: parameterless answers carry the full list;
    // paging parameters answer with a byte-budgeted raw window.
    if (params.before === undefined && params.maxBytes === undefined) return this.messages.map(message => ({ ...message }));
    return pageMessages(this.messages, params.before, params.maxBytes);
  }
  async enableUi() { return { revision: 1, prompt: null }; }
  async prompt(message) {
    if (message.trim() === '/compact') {
      this.messages = compactedTranscript();
      this.emit({ type: 'session_changed' });
      return 'completed';
    }
    this.messages.push({ role: 'user', timestamp: Date.now(), stopReason: 'stop', content: message });
    this.emit({ type: 'session_changed' });
    return 'completed';
  }
}

fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(`${home}/config.yaml`, `hubs:\n  - ${hub}\n`);
fs.writeFileSync(sessionFile, 'session');
const { owner } = JSON.parse(fs.readFileSync('/tmp/keys.json', 'utf8'));
// Spec 63 hard cut: redeem a minted enrollment token, not the owner key.
const mint = await fetch(`${hub}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${owner}` } });
if (!mint.ok) throw Error(`enrollment mint failed (HTTP ${mint.status})`);
const { token } = await mint.json();
await ensureDeviceCredential(home, hub, token);
const credential = YAML.parse(fs.readFileSync(`${home}/credentials.yaml`, 'utf8'))[hub];

const handler = createPiHandler(async () => new MockPiClient(), {
  workingDirectory: () => '/tmp/cwd',
  loadPi: async () => ({
    RpcClient: MockPiClient, builtinCommands: [],
    // The session catalog the gateway opens against: one fabricated session.
    SessionManager: { listAll: async () => [{ id: session, path: sessionFile, cwd: '/tmp/cwd',
      created: new Date(1700000000000), modified: new Date(1700100000000), messageCount: 1 }] },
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
