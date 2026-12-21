const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('the served Fleet connector and task templates parse in PowerShell', (t) => {
  const configured = process.env.HUB_TEST_POWERSHELL;
  const executable = configured || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh');
  const runner = path.join(__dirname, '..', 'deploy', 'tests', 'fleet-gateway-windows-parser.test.ps1');
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-File', runner], {
    encoding: 'utf8', timeout: 30_000,
  });
  if (result.error?.code === 'ENOENT' && !configured && process.platform !== 'win32') {
    t.skip('PowerShell is not installed on this host');
    return;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
