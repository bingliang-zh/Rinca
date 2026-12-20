const { spawn } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { ensureDeviceCredential, Gateway } = require('../index');

test('onboard, authenticate discovery, connect and reconnect', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-gateway-'));
  const token = 'a'.repeat(43); let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/fleet/enroll/tailnet-key') {
      // No managed Headscale: admission answers 404 and enrollment goes plain.
      assert.equal(req.headers.authorization, 'Bearer enrollment-token');
      return res.writeHead(404).end();
    }
    if (req.url === '/api/fleet/enroll') {
      assert.equal(req.headers.authorization, 'Bearer enrollment-token');
      res.end(JSON.stringify({ device_token: token }));
    } else {
      assert.equal(req.url, '/api/fleet/device/transports');
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      res.end(JSON.stringify({ protocol_version: 1, transports: ['quic', 'websocket'] }));
    }
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (socket, req) => { assert.equal(req.url, '/api/fleet/device/connect'); assert.equal(socket.protocol, ''); connections++; if (connections === 1) socket.close(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { wss.clients.forEach(c => c.terminate()); wss.close(); server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await ensureDeviceCredential(dir, url, 'enrollment-token');
  assert.equal((await fs.stat(path.join(dir, 'credentials.yaml'))).mode & 0o777, 0o600);
  assert.ok(!(await fs.readFile(path.join(dir, 'credentials.yaml'), 'utf8')).includes('enrollment-token'));
  await fs.writeFile(path.join(dir, 'config.yaml'), `hubs:\n  - ${url}\n`);
  const gateway = new Gateway(dir, { retryDelay: () => 10, log: () => {} });
  t.after(() => gateway.stop());
  await gateway.reload();
  await new Promise((resolve, reject) => { const timer = setInterval(() => { if (connections >= 2) { clearInterval(timer); resolve(); } }, 10); setTimeout(() => { clearInterval(timer); reject(Error('reconnect timed out')); }, 3000).unref(); });
  assert.equal(connections, 2);
});

test('reload keeps a valid configuration and rejects unadvertised QUIC without fallback', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-reload-'));
  let upgrades = 0;
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ protocol_version: 1, transports: ['websocket'] })));
  server.on('upgrade', (_req, socket) => { upgrades++; socket.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(dir, 'credentials.yaml'), `${url}: ${'a'.repeat(43)}\n`);
  await fs.writeFile(path.join(dir, 'config.yaml'), `hubs:\n  - url: ${url}\n    protocol: quic\n`);
  let failure;
  const failed = new Promise(resolve => { failure = resolve; });
  const gateway = new Gateway(dir, { log: message => { if (message.startsWith('Hub connection failed')) failure(message); }, retryDelay: () => 60000 });
  t.after(() => gateway.stop());
  await gateway.reload();
  assert.match(await failed, /Selected QUIC transport unavailable/);
  assert.equal(upgrades, 0);
  const state = [...gateway.connections.values()][0];
  await gateway.reload();
  assert.equal([...gateway.connections.values()][0], state);
  await fs.writeFile(path.join(dir, 'config.yaml'), 'hubs: invalid\n');
  await assert.rejects(gateway.reload());
  assert.equal([...gateway.connections.values()][0], state);
});

test('WebSocket transport pings the Hub and drops a zombie connection when pongs stop', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-ws-heartbeat-'));
  const token = 'c'.repeat(43);
  const server = http.createServer((_req, res) => res.end(JSON.stringify({ protocol_version: 1, transports: ['websocket'] })));
  const wss = new WebSocketServer({ server, autoPong: false });
  let pings = 0, closed = false;
  wss.on('connection', socket => { socket.on('ping', () => { pings++; }); socket.on('close', () => { closed = true; }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { wss.clients.forEach(c => c.terminate()); wss.close(); server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(dir, 'credentials.yaml'), `${url}: ${token}\n`);
  await fs.writeFile(path.join(dir, 'config.yaml'), `hubs:\n  - ${url}\n`);
  const gateway = new Gateway(dir, { retryDelay: () => 60000, heartbeatInterval: 25, log: () => {} });
  t.after(() => gateway.stop());
  await gateway.reload();
  await new Promise((resolve, reject) => { const timer = setInterval(() => { if (pings >= 1 && closed) { clearInterval(timer); resolve(); } }, 10); setTimeout(() => { clearInterval(timer); reject(Error('heartbeat teardown timed out')); }, 3000).unref(); });
  assert.ok(pings >= 1);
  // terminate() is async: CLOSING (2) or CLOSED (3) both prove the zombie link was dropped and a retry scheduled.
  assert.ok([2, 3].includes([...gateway.connections.values()][0].socket.readyState));
});

test('installer re-pairs on an explicit key and keeps the old token if pairing fails', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-pairing-'));
  const dir = path.join(home, '.hub-fleet-gateway');
  const old = 'a'.repeat(43), next = 'b'.repeat(43);
  const file = path.join(dir, 'credentials.yaml');
  let discoveryStatus = 200, pairings = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/fleet/enroll/tailnet-key') return res.writeHead(404).end();
    if (req.url === '/api/fleet/device/transports') return res.writeHead(discoveryStatus).end('{}');
    pairings++;
    if (req.headers.authorization === 'Bearer bad-key') return res.writeHead(401).end();
    res.end(JSON.stringify({ device_token: next }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await fs.rm(home, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const original = `${url}: ${old}\nhttps://other.example: ${old}\n`;
  await fs.mkdir(dir);
  await fs.writeFile(file, original);
  await ensureDeviceCredential(dir, url, '');
  discoveryStatus = 503;
  await assert.rejects(ensureDeviceCredential(dir, url, ''), /HTTP 503/);
  assert.equal(pairings, 0);
  await assert.rejects(ensureDeviceCredential(dir, url, 'bad-key'), /HTTP 401/);
  assert.equal(await fs.readFile(file, 'utf8'), original);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve('../setup'), 'setup', url, home], {
      env: { ...process.env, HOME: home }, stdio: ['pipe', 'ignore', 'inherit'],
    });
    child.on('error', reject).on('close', resolve);
    child.stdin.end('new-key');
  });
  assert.equal(result, 0);
  const replaced = `${url}: ${next}\nhttps://other.example: ${old}\n`;
  assert.equal(await fs.readFile(file, 'utf8'), replaced);
  assert.equal(pairings, 2);
  await fs.writeFile(file, original);
  discoveryStatus = 401;
  // An authoritative 401 retires the local credential instead of silently
  // re-pairing (spec 63): the entry is cleared and enrolling again requires a
  // fresh enrollment token.
  await assert.rejects(ensureDeviceCredential(dir, url, ''), /enroll again/);
  const retired = await fs.readFile(file, 'utf8');
  assert.ok(!retired.includes(url));
  assert.ok(retired.includes('https://other.example'));
  assert.equal(pairings, 2);
  await ensureDeviceCredential(dir, url, 'fresh-enrollment-token');
  assert.match(await fs.readFile(file, 'utf8'), new RegExp(url));
  assert.equal(pairings, 3);
});
