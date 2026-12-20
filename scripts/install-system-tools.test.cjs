'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installSystemTools } = require('./install-system-tools.cjs');

const silent = () => {};
test('leaves non-macOS systems untouched without a message', () => {
  const options = { platform: 'linux', log: () => { throw Error('unexpected message'); }, run: () => { throw Error('unexpected command'); } };
  installSystemTools(options);
});
test('does not invoke Homebrew when buf and go are available', () => {
  const calls = [];
  installSystemTools({ platform: 'darwin', log: silent, run: (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; } });
  assert.deepEqual(calls, [['buf', '--version'], ['go', 'version']]);
});
test('installs missing tools through Homebrew on macOS and verifies PATH', () => {
  const calls = []; let installed = false;
  installSystemTools({ platform: 'darwin', log: silent, run: (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'buf' || cmd === 'go') return { status: installed ? 0 : 1 };
    if (args[0] === 'install') installed = true;
    return { status: 0 };
  } });
  assert.deepEqual(calls, [['buf', '--version'], ['go', 'version'], ['brew', '--version'], ['brew', 'install', 'buf', 'go'], ['buf', '--version'], ['go', 'version']]);
});
test('installs only missing tools', () => {
  const calls = []; let installed = false;
  installSystemTools({ platform: 'darwin', log: silent, run: (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'go') return { status: installed ? 0 : 1 };
    if (cmd === 'brew' && args[0] === 'install') installed = true;
    return { status: 0 };
  } });
  assert.deepEqual(calls, [['buf', '--version'], ['go', 'version'], ['brew', '--version'], ['brew', 'install', 'go'], ['go', 'version']]);
});
test('reports missing Homebrew and installation failures', () => {
  assert.throws(() => installSystemTools({ platform: 'darwin', log: silent, run: () => ({ error: Error('ENOENT') }) }), /Install Homebrew/);
  assert.throws(() => installSystemTools({ platform: 'darwin', log: silent, run: (cmd, args) => ({ status: cmd === 'brew' && args[0] === '--version' ? 0 : 1 }) }), /could not install/);
  assert.throws(() => installSystemTools({ platform: 'darwin', log: silent, run: cmd => ({ status: cmd === 'brew' ? 0 : 1 }) }), /not available on PATH/);
});
