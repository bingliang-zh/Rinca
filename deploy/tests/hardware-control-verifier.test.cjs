const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const source = readFileSync(join(__dirname, '../scripts/verify-hardware-control.cjs'), 'utf8');

async function verify({ monitor, control, argv = [] }) {
  const output = [];
  const process = { exitCode: 0, argv: ['node', 'verify-hardware-control.cjs', ...argv] };
  const modules = {
    'hardwareControl.js': control === null ? null : { getHardwareControlStatus: async () => control },
    'hardwareRuntimeConfig.js': monitor === null && control === null
      ? null : { readHardwareConfigSection: section => (section === 'monitor' ? monitor : undefined) },
  };
  const result = runInNewContext(source, {
    require: name => {
      const found = Object.entries(modules).find(([file]) => name.endsWith(file));
      if (!found || found[1] === null) throw new Error('Cannot find module ' + name);
      return found[1];
    },
    process,
    console: { log: text => output.push(text), error: text => output.push(text) },
  });
  await result;
  return { code: process.exitCode, output: output.join('\n') };
}
const target = (errorCode = null) => ({ targetId: 'rebecca', errorCode });

test('skips rather than failing when the running image predates the reader', async () => {
  const result = await verify({ monitor: null, control: null });
  assert.equal(result.code, 0);
  assert.match(result.output, /predates the hardware runtime reader/);
});

test('passes when every configured control target is reachable', async () => {
  const result = await verify({ monitor: {}, control: { enabled: true, targets: [target()] } });
  assert.equal(result.code, 0);
  assert.match(result.output, /Verified hardware control status for 1 target/);
});
test('accepts telemetry without an optional engine service config', async () => {
  const result = await verify({ monitor: {}, control: { enabled: false, targets: [] } });
  assert.equal(result.code, 0);
  assert.match(result.output, /No optional engine service control/);
});
test('accepts an absent control section only when explicitly allowed', async () => {
  const result = await verify({
    monitor: {}, control: { enabled: false, targets: [] }, argv: ['--allow-missing-control'],
  });
  assert.equal(result.code, 0);
});
test('accepts an instance with no hardware runtime at all', async () => {
  const result = await verify({ monitor: null, control: { enabled: false, targets: [] } });
  assert.equal(result.code, 0);
  assert.match(result.output, /not configured on this instance/);
});
test('fails when a configured control target is unreachable, naming only the code', async () => {
  const result = await verify({
    monitor: {}, control: { enabled: true, targets: [target(), target('hardware_control_timeout')] },
  });
  assert.equal(result.code, 1);
  assert.match(result.output, /1 target\(s\) are unreachable/);
  assert.match(result.output, /control target rebecca: hardware_control_timeout/);
});
