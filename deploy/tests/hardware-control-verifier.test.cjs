const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const source = readFileSync(join(__dirname, '../scripts/verify-hardware-control.cjs'), 'utf8');

async function verify(codes, { sections = { monitor: {} }, missing = false, stage = 'postdeploy' } = {}) {
  const output = [];
  const process = { exitCode: 0, argv: ['node', '-', stage, '--allow-missing-control'] };
  const log = text => output.push(text);
  function load(path) {
    if (missing) throw Object.assign(new Error(`Cannot find module '${path}'`), { code: 'MODULE_NOT_FOUND' });
    if (path.endsWith('hardwareRuntimeConfig.js')) return { readHardwareConfigSection(key) { return sections[key] ?? null; } };
    return { getHardwareControlStatus: async () => ({ enabled: !!codes.length,
      targets: codes.map(errorCode => ({ targetId: 'rebecca', errorCode })) }) };
  }
  await runInNewContext(source, { require: load, process, console: { log, warn: log, error: log } });
  return { code: process.exitCode, output: output.join('\n') };
}

test('only legacy preflight permits a missing reader', async () => {
  assert.equal((await verify([], { missing: true, stage: 'predeploy' })).code, 0);
  assert.equal((await verify([], { missing: true })).code, 1);
});
test('absent runtime, telemetry alone and healthy control are valid', async () => {
  for (const sections of [{}, { monitor: {} }]) assert.equal((await verify([], { sections })).code, 0);
  assert.match((await verify([null])).output, /Verified hardware control/);
});
test('unavailable targets warn even if every device is offline, including control-only installs', async () => {
  for (const stage of ['predeploy', 'postdeploy']) {
    const result = await verify(['hardware_control_timeout', 'hardware_control_unavailable'], { sections: { control: {} }, stage });
    assert.equal(result.code, 0);
    assert.match(result.output, /control target rebecca: hardware_control_timeout/);
    assert.match(result.output, /warning.*2 target/i);
  }
});
test('a warning never masks malformed responses or local reader failures', async () => {
  const bad = await verify(['hardware_control_timeout', 'hardware_control_invalid_response']);
  assert.equal(bad.code, 1);
  const unreadable = await verify([], { sections: { get control() { throw Error('private details'); } } });
  assert.equal(unreadable.code, 1);
  assert.doesNotMatch(unreadable.output, /Error: private details/);
  const unknown = await verify(['https://private.example']);
  assert.equal(unknown.code, 1);
  assert.doesNotMatch(unknown.output, /private.example/);
});
