// Scripted Pi worker, not a gateway double. The production Go gateway launches
// this process over its PTY and makes real worker RPCs over loopback.
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';
import images from '/repo/hub-fleet-gateway/pi-images.js';

const session = 'chat-open-large-session';
const transcript = Array.from({ length: 300 }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', timestamp: 1700000000000 + index * 1000,
  stopReason: 'stop', content: `${index === 299 ? 'the fresh tail reply' : `m${index}`} ${'x'.repeat(40 * 1024)}`,
}));

if (process.argv.includes('--seed')) {
  const dir = '/tmp/mock-device-agent/sessions/--tmp-cwd--';
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${dir}/${session}.jsonl`, [
    { type: 'session', id: session, cwd: '/tmp/cwd', timestamp: '2023-11-14T22:13:20.000Z', version: 3 },
    ...transcript.map(message => ({ type: 'message', message })),
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync('/tmp/messages-calls.json', '[]');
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
  if (op === 'messages') {
    const paged = Number.isSafeInteger(maxBytes) && maxBytes > 0;
    const calls = JSON.parse(fs.readFileSync('/tmp/messages-calls.json', 'utf8'));
    fs.writeFileSync('/tmp/messages-calls.json', JSON.stringify([...calls, { paged, before, maxBytes }]));
    // Mimic the production incident: serializing the whole transcript takes
    // longer than the Gateway timeout. Never silently accept a full request.
    if (!paged) await new Promise(resolve => setTimeout(resolve, 16_000));
    result = paged ? images.pageMessages(transcript, before, maxBytes) : transcript;
  }
  send({ id, result });
});
