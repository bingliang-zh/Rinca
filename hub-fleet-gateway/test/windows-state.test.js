const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { verifyWindowsState } = require('../windows-state');

const ps = (script, dir) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; ${script}`],
  { env: { ...process.env, TEST_GATEWAY_DIR: dir }, stdio: 'pipe' });

test('Windows onboards with private credentials and rejects a broader grant', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-win-acl-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  ps(`
    $path = $env:TEST_GATEWAY_DIR
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $path -AclObject $acl
  `, dir);
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(JSON.parse(body).platform, 'Windows');
    res.end(JSON.stringify({ device_token: 'a'.repeat(43) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  await require('../index').ensureDeviceCredential(dir, `http://127.0.0.1:${server.address().port}`, 'fixture-key');
  assert.doesNotThrow(() => verifyWindowsState(dir));
  ps(`
    $file = Join-Path $env:TEST_GATEWAY_DIR 'credentials.yaml'
    $acl = Get-Acl -LiteralPath $file
    $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'ReadData', 'Allow'))
    Set-Acl -LiteralPath $file -AclObject $acl
  `, dir);
  assert.throws(() => verifyWindowsState(dir), /Cannot verify private Windows Gateway credentials/);
});
