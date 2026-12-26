const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const source = readFileSync(join(__dirname, '../scripts/verify-hub-health.cjs'), 'utf8');
const id = '11111111-1111-4111-8111-111111111111';
const hub = { name: `compat-${id}`, online: true, tags: ['tag:hub'], ipAddresses: ['100.64.0.1'] };
const managed = { HUB_HEADSCALE_API_URL: 'http://hs:8080', HUB_HEADSCALE_TOKEN_FILE: '/private',
  HUB_HEADSCALE_LOGIN_URL: 'https://hs.example', HUB_HEADSCALE_TAG: 'tag:engine', HUB_DEVICE_LISTEN_PORT: '4100' };
async function check(nodes, { env = managed, healthy = true, stage = 'predeploy' } = {}) {
  const process = { env, argv: ['node', '-', stage], exitCode: 0 };
  const output = [];
  const log = line => output.push(line);
  const fetch = async url => ({ ok: true, json: async () => url.endsWith('/health') ? { ok: healthy }
    : url.endsWith('/key?v=130') ? { publicKey: 'present' } : { nodes } });
  await runInNewContext(source, { process, fetch, AbortSignal, URL, require: name => name === 'node:net' ? require(name) : ({
    readFileSync: file => file === '/private' ? 'private-token' : id,
  }), console: { log, error: log } });
  assert.doesNotMatch(output.join('\n'), /private-token|hs\.example/);
  return process.exitCode;
}
test('only this Hub must be online, not the other tagged peers', async () => {
  assert.equal(await check([hub, { online: false, tags: ['tag:engine'] }]), 0);
  assert.equal(await check([{ ...hub, online: false }, { ...hub, name: 'other' }]), 1);
  assert.equal(await check([hub, hub]), 1);
  assert.equal(await check([{ ...hub, tags: ['tag:engine'] }]), 1);
  assert.equal(await check([{ ...hub, ipAddresses: ['192.168.0.1'] }]), 1);
  assert.equal(await check(undefined), 1);
});
test('legacy link settings work only before the switch', async () => {
  const env = { DEVICE_COMPAT_LINK_PORT: '9193', DEVICE_COMPAT_HEADSCALE_API_URL: 'http://hs:8080',
    DEVICE_COMPAT_HEADSCALE_LOGIN_URL: 'https://hs.example', DEVICE_COMPAT_HEADSCALE_TOKEN_FILE: '/private' };
  const nodes = [{ ...hub, tags: ['tag:legacy-hub'] }];
  assert.equal(await check(nodes, { env }), 0);
  assert.equal(await check(nodes, { env, stage: 'postdeploy' }), 1);
});
test('LAN still requires Hub health; incomplete managed configuration fails closed', async () => {
  const env = { TRUSTED_LAN_MODE: '1' };
  assert.equal(await check([], { env }), 0);
  assert.equal(await check([], { env, healthy: false }), 1);
  assert.equal(await check([hub], { env: { ...managed, HUB_HEADSCALE_TOKEN_FILE: '' } }), 1);
});
