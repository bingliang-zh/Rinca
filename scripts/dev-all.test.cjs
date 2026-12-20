const { spawnSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

test('fails before starting a stack when the Storybook port is occupied', async () => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'dev-all.cjs')], {
      env: { ...process.env, HUB_DEBUG_PORT: '4100', HUB_DEBUG_APP_PORT: '5180', HUB_DEBUG_ADMIN_PORT: '5181', HUB_DEBUG_STORYBOOK_PORT: String(server.address().port) }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /EADDRINUSE/);
    assert.doesNotMatch(result.stdout, /\[debug\] Open/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
