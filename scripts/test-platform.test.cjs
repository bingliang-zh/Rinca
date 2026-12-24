const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { join } = require('node:path');
const root = join(__dirname, '..');

test('Codex is discoverable only in the platform and combined selections', () => {
  const list = (...args) => execFileSync(process.execPath, [
    'node_modules/vitest/vitest.mjs', 'list', '--filesOnly', ...args,
  ], { cwd: join(root, 'e2e'), encoding: 'utf8' }).trim().split(/\r?\n/).map(path => path.replaceAll('\\', '/'));
  const config = ['--config', 'vitest.containers.config.ts'];
  const app = list();
  const codex = list(...config, 'tests/platform/codex/');
  assert.deepEqual(codex, ['../tests/platform/codex/windows.spec.ts']);
  assert.ok(app.length && app.every(file => !file.includes('codex')));
  assert.deepEqual(list(...config).sort(), [...app, ...codex].sort());
});

test('the local platform CLI rejects unsupported cells and cannot select native installation', () => {
  const status = (...args) => spawnSync(process.execPath, ['scripts/test-platform.cjs', ...args], { cwd: root }).status;
  assert.equal(status('codex', '--os', 'linux'), 3);
  assert.equal(status('fleet', '--os', 'macos'), 3);
  assert.equal(status('engine', '--auth', 'typo'), 2);
  assert.equal(status('engine', '--env', 'native'), 2);
});
