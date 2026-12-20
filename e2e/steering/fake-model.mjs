#!/usr/bin/env node
// Runs inside the hermetic container. A tiny OpenAI-compatible streaming
// endpoint: it starts a reply slowly (a few tokens), stalls while the turn is
// active — long enough for the test to steer through the Pi TUI — then
// finishes. Control endpoint: POST /finish ends the stall immediately.
import http from 'node:http';

const PORT = 5100;
let finish;
const finished = new Promise(resolve => { finish = resolve; });

const chunk = (content, stop = false) => `data: ${JSON.stringify({
  id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture',
  choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: stop ? 'stop' : null }],
})}\n\n`;

http.createServer((request, response) => {
  if (request.method === 'POST' && request.url === '/finish') {
    finish();
    response.writeHead(204).end();
    return;
  }
  if (request.method !== 'POST' || !request.url.endsWith('/chat/completions')) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  response.write(chunk('Working '));
  response.write(chunk('on it'));
  // Hold the turn open so the assistant is streaming while the test steers.
  const stall = setTimeout(() => { response.write(chunk(null, true)); response.write('data: [DONE]\n\n'); response.end(); }, 120_000);
  void finished.then(() => {
    clearTimeout(stall);
    if (!response.writableEnded) { response.write(chunk(null, true)); response.write('data: [DONE]\n\n'); response.end(); }
  });
}).listen(PORT, '127.0.0.1', () => console.log(`[fake-model] listening on ${PORT}`));
