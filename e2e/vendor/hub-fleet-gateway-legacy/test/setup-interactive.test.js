const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const pty = require('node-pty');

test('interactive enrollment hides the token and pressing Enter skips Pi setup', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-interactive-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.mkdir(path.join(home, '.hub-fleet-gateway'));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    // No managed Headscale: admission answers 404 and enrollment goes plain.
    if (req.url === '/api/fleet/enroll/tailnet-key') return res.writeHead(404).end();
    res.end(JSON.stringify({ device_token: 'a'.repeat(43) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const proc = pty.spawn(process.execPath, [require.resolve('../setup'), 'setup-interactive', origin, home], { env: { ...process.env, HOME: home } });
  t.after(() => { try { proc.kill(); } catch {} });
  let output = '', enteredToken = false, answered = false;
  proc.onData(data => {
    output += data;
    if (!enteredToken && output.includes('Enrollment token for')) { enteredToken = true; proc.write('fixture-token\r'); }
    if (!answered && output.includes('[y/N]')) { answered = true; proc.write('\r'); }
  });
  const result = await new Promise(resolve => proc.onExit(resolve));
  assert.equal(result.exitCode, 0, output);
  assert.ok(enteredToken && answered);
  assert.doesNotMatch(output, /fixture-token/);
  assert.deepEqual(seen, ['/api/fleet/enroll/tailnet-key', '/api/fleet/enroll']);
  assert.match(await fs.readFile(path.join(home, '.hub-fleet-gateway', 'config.yaml'), 'utf8'), /127\.0\.0\.1/);
});
