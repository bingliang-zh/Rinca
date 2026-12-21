// Scripted Pi worker for the REAL Go gateway: a plain conversation of short
// user/assistant pairs where every assistant reply also carries a tool call
// — the working-session shape whose chat pane duplicated messages when a
// scrolled reader paged back to the very top.
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';
import images from '/repo/hub-fleet-gateway/pi-images.js';

const session = 'chat-scroll-top-session';
const TURNS = 600;
const transcript = [];
for (let turn = 0; turn < TURNS; turn++) {
  const at = (offset) => 1700000000000 + (turn * 2 + offset) * 60_000;
  transcript.push({ role: 'user', timestamp: at(0), stopReason: 'stop', content: `u${turn}: check the logs please` });
  transcript.push({ role: 'assistant', timestamp: at(1), stopReason: 'toolUse', durationMs: 300,
    content: [{ type: 'text', text: `a${turn}: all clear` }, { type: 'toolCall', id: `c${turn}`, name: 'bash', args: {} }] });
  transcript.push({ role: 'toolResult', toolCallId: `c${turn}`, toolName: 'bash', timestamp: at(1) + 1000, stopReason: 'stop', content: `done ${turn}: clean` });
}

if (process.argv.includes('--seed')) {
  const dir = '/tmp/mock-device-agent/sessions/--tmp-cwd--';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/${session}.jsonl`, [
    { type: 'session', id: session, cwd: '/tmp/cwd', timestamp: '2023-11-14T22:13:20.000Z', version: 3 },
    ...transcript.map(message => ({ type: 'message', message })),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync('/tmp/expected.json', JSON.stringify({ session }));
  process.exit(0);
}

const options = JSON.parse(Buffer.from(process.env.HUB_PI_WORKER_OPTIONS, 'base64url'));
const socket = net.connect(options.port, '127.0.0.1');
const send = message => socket.write(`${JSON.stringify(message)}\n`);
socket.on('connect', () => { send({ token: options.token }); send({ ready: true }); });
readline.createInterface({ input: socket }).on('line', async line => {
  const { id, op, before, maxBytes } = JSON.parse(line);
  let result = null;
  if (op === 'commands') result = [];
  if (op === 'state') result = { sessionId: session, sessionFile: options.sessionFile, isStreaming: false };
  if (op === 'messages') result = images.pageMessages(transcript, before, maxBytes);
  send({ id, result });
});
