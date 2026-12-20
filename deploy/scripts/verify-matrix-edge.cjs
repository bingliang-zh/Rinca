// Run inside the Matrix Hub with its instance-owned CA. Never print credentials.
const assert = require('node:assert/strict');
const { WebSocket } = require('/app/server/node_modules/ws');
const { version } = require('/app/app-metadata.json');
const base = new URL(process.env.MATRIX_BASE_URL || 'https://ai.matrix.local.com');

async function snapshot(origin, expectedStatus) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(new URL('/admin/api/preflight/ws', base).href.replace(/^http/, 'ws'), { origin });
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('WebSocket deadline exceeded')); }, 15000);
    function finish(error, value) {
      clearTimeout(timer);
      socket.terminate();
      if (error) reject(error); else resolve(value);
    }
    socket.on('error', error => finish(error));
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      finish(response.statusCode === expectedStatus ? null : new Error('Unexpected upgrade response'), response.statusCode);
    });
    socket.once('message', data => {
      try {
        assert.equal(expectedStatus, 101);
        const value = JSON.parse(data.toString());
        assert.ok(Number.isSafeInteger(value.revision) && Array.isArray(value.nodes));
        finish(null, value);
      } catch (error) { finish(error); }
    });
  });
}

(async () => {
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const response = await fetch(new URL('/health', base), { signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, version);
  assert.equal(health.accessMode, 'trusted-lan', 'Matrix must retain its explicit private Trusted-LAN mode');
  await snapshot(base.origin, 101);
  await snapshot('https://foreign.invalid', 403);
  console.log('Verified Matrix HTTPS version and actual WebSocket snapshot; foreign origin rejected. Existing private Trusted-LAN exception retained.');
})().catch(() => { console.error('Matrix public-edge verification failed; private details omitted.'); process.exitCode = 1; });
