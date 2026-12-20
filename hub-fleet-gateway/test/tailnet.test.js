/**
 * Fleet tailnet admission (spec 63): the Gateway asks the Hub for the tagged
 * admission key, joins the Hub's tailnet with the Tailscale client, and the
 * joined address travels in the redeem body. A Hub without Headscale (404)
 * enrolls plain.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ensureDeviceCredential } = require('../index');

const FAKE_TAILSCALE = `#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'status --json') printf '{"BackendState":"%s"}\\n' "$(cat "$FAKE_TAILSCALE_STATE")" ;;
  'up --login-server=https://headscale.example.test --auth-key=fixture-admission-key-0123')
    printf 'Running\\n' > "$FAKE_TAILSCALE_STATE"
    printf '%s\\n' "up $2 $3" >> "$FAKE_TAILSCALE_LOG" ;;
  'ip -4') printf '100.64.0.42\\n' ;;
  'debug prefs') printf '{"ControlURL":"%s"}\\n' "$(cat "$FAKE_TAILSCALE_CONTROL" 2>/dev/null || true)" ;;
  *) echo "unexpected tailscale call: $*" >&2; exit 2 ;;
esac
`;

async function fakeTailscale(dir, { state, control } = {}) {
  const binary = path.join(dir, 'tailscale');
  const stateFile = path.join(dir, 'state');
  const controlFile = path.join(dir, 'control');
  const logFile = path.join(dir, 'calls');
  await fs.writeFile(binary, FAKE_TAILSCALE, { mode: 0o755 });
  await fs.writeFile(stateFile, `${state}\n`);
  if (control) await fs.writeFile(controlFile, `${control}\n`);
  await fs.writeFile(logFile, '');
  return {
    binary,
    calls: async () => (await fs.readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean),
    // defaultBinary() prefers this variable, so flows that resolve the client
    // themselves (ensureDeviceCredential) end up on the same fake binary.
    env: {
      FAKE_TAILSCALE_STATE: stateFile, FAKE_TAILSCALE_CONTROL: controlFile, FAKE_TAILSCALE_LOG: logFile,
      HUB_FLEET_GATEWAY_TAILSCALE_BIN: binary,
    },
  };
}

/** A Hub stand-in that records the redeem body and hands out an admission key. */
function hubStub({ admission = true, onRedeem } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, authorization: req.headers.authorization, body });
      if (req.url === '/api/fleet/enroll/tailnet-key') {
        if (!admission) return res.writeHead(404).end();
        return res.end(JSON.stringify({ login_url: 'https://headscale.example.test', key: 'fixture-admission-key-0123' }));
      }
      if (req.url === '/api/fleet/enroll') {
        onRedeem?.(JSON.parse(body || '{}'));
        return res.end(JSON.stringify({ device_token: 'b'.repeat(43) }));
      }
      res.writeHead(404).end();
    });
  });
  return { server, seen };
}

async function listening(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('enrollment joins the Hub tailnet with the issued key and redeems with the joined address', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-tailnet-'));
  const stub = hubStub();
  const url = await listening(stub.server);
  const tailscale = await fakeTailscale(dir, { state: 'NeedsLogin' });
  t.after(async () => {
    stub.server.close();
    await fs.rm(dir, { recursive: true, force: true });
    for (const key of Object.keys(tailscale.env)) delete process.env[key];
  });
  Object.assign(process.env, tailscale.env);
  const { joinFleetTailnet } = require('../tailnet');
  const address = await joinFleetTailnet(url, 'enrollment-token', { tailscaleBinary: tailscale.binary });
  assert.equal(address, '100.64.0.42');
  assert.deepEqual(await tailscale.calls(), ['up --login-server=https://headscale.example.test --auth-key=fixture-admission-key-0123']);
  const admission = stub.seen.find(entry => entry.url === '/api/fleet/enroll/tailnet-key');
  assert.equal(admission.authorization, 'Bearer enrollment-token');

  // The same flow through ensureDeviceCredential carries the address in redeem.
  await ensureDeviceCredential(dir, url, 'enrollment-token');
  const redeem = stub.seen.find(entry => entry.url === '/api/fleet/enroll');
  assert.deepEqual(JSON.parse(redeem.body).tailnetAddress, '100.64.0.42');
  assert.ok((await fs.readFile(path.join(dir, 'credentials.yaml'), 'utf8')).includes('b'.repeat(43)));
});

test('a Hub without a managed Headscale enrolls without any tailscale call', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-tailnet-plain-'));
  const stub = hubStub({ admission: false });
  const url = await listening(stub.server);
  const tailscale = await fakeTailscale(dir, { state: 'NeedsLogin' });
  Object.assign(process.env, tailscale.env);
  t.after(async () => {
    stub.server.close();
    await fs.rm(dir, { recursive: true, force: true });
    for (const key of Object.keys(tailscale.env)) delete process.env[key];
  });
  const { joinFleetTailnet } = require('../tailnet');
  assert.equal(await joinFleetTailnet(url, 'enrollment-token', { tailscaleBinary: tailscale.binary }), null);
  assert.deepEqual(await tailscale.calls(), []);
  await ensureDeviceCredential(dir, url, 'enrollment-token');
  const redeem = stub.seen.find(entry => entry.url === '/api/fleet/enroll');
  assert.equal(JSON.parse(redeem.body).tailnetAddress, undefined);
});

test('a tailnet already joined elsewhere is never disconnected and blocks enrollment', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-tailnet-conflict-'));
  const stub = hubStub();
  const url = await listening(stub.server);
  const tailscale = await fakeTailscale(dir, { state: 'Running', control: 'https://control.tailscale.com' });
  Object.assign(process.env, tailscale.env);
  t.after(async () => {
    stub.server.close();
    await fs.rm(dir, { recursive: true, force: true });
    for (const key of Object.keys(tailscale.env)) delete process.env[key];
  });
  const { joinFleetTailnet } = require('../tailnet');
  await assert.rejects(
    joinFleetTailnet(url, 'enrollment-token', { tailscaleBinary: tailscale.binary }),
    /connected to https:\/\/control\.tailscale\.com/,
  );
  // Nothing was spent: no up call, and the Hub never saw a redeem attempt.
  assert.deepEqual(await tailscale.calls(), []);
  assert.ok(!stub.seen.some(entry => entry.url === '/api/fleet/enroll'));
});

test('a node already joined on the Hub tailnet redeems without a second up', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-tailnet-joined-'));
  const stub = hubStub();
  const url = await listening(stub.server);
  const tailscale = await fakeTailscale(dir, { state: 'Running', control: 'https://headscale.example.test' });
  Object.assign(process.env, tailscale.env);
  t.after(async () => {
    stub.server.close();
    await fs.rm(dir, { recursive: true, force: true });
    for (const key of Object.keys(tailscale.env)) delete process.env[key];
  });
  const { joinFleetTailnet } = require('../tailnet');
  assert.equal(await joinFleetTailnet(url, 'enrollment-token', { tailscaleBinary: tailscale.binary }), '100.64.0.42');
  assert.deepEqual(await tailscale.calls(), []);
});
