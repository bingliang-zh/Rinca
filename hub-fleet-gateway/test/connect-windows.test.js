const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const service = require('../service-install');
const layout = require('../fleet-gateway-manifest');

// The Windows registration lives in gateway/service-install.js so the installer,
// `hub-fleet-gateway upgrade` and the launcher all get the same scheduled task, and so a
// test can inspect it without a Windows machine.
const registered = service.windowsRegisterScript('C:\\Users\\tester\\AppData\\Local\\HubFleetGateway');
const removed = service.windowsRemoveScript('C:\\Users\\tester\\AppData\\Local\\HubFleetGateway');

test('the Gateway scheduled task starts through a hidden wscript launcher', () => {
  assert.match(registered, /run-hidden\.vbs/);
  assert.match(registered, /CreateObject\("WScript\.Shell"\)/);
  assert.match(registered, /shell\.Run\(cmd, 0, True\)/);
  assert.match(registered, /WScript\.Quit rc/);
  assert.match(registered, /New-ScheduledTaskAction -Execute .*wscript\.exe/);
  assert.match(registered, /\/\/B \/\/Nologo/);
  assert.match(registered, /-Hidden/);
  // The task runs the Gateway through the launcher, never a visible node process.
  assert.doesNotMatch(registered, /New-ScheduledTaskAction -Execute '[^']*node/);
  // Closing a window must not stop the Gateway, and it must survive on battery.
  assert.match(registered, /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/);
  assert.match(registered, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
});

test('the scheduled task is a current-user interactive task with no stored password', () => {
  assert.match(registered, /-LogonType Interactive -RunLevel Limited/);
  assert.match(registered, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(registered, /Register-ScheduledTask -TaskName \$task .*-Force/);
});

test('uninstalling removes the task and its launcher', () => {
  assert.match(removed, /Unregister-ScheduledTask -TaskName \$task -Confirm:\$false/);
  assert.match(removed, /Remove-Item -LiteralPath '[^']*run-hidden\.vbs' -Force/);
});

test('the Windows connector installs the published layout through the packaged updater', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', 'connect.ps1'), 'utf8');
  // Only the manifest, the archive and the manifest's own tools are ever fetched.
  for (const match of script.matchAll(/downloads\/gateway\/([A-Za-z0-9._-]+)/g)) {
    assert.ok(['manifest.json', layout.FLEET_GATEWAY_ARCHIVE_NAME].includes(match[1]) || layout.FLEET_GATEWAY_TOOL_FILES.includes(match[1]),
      `connect.ps1 may only fetch the manifest, archive or a published tool, not ${match[1]}`);
  }
  assert.match(script, /\$node \$updater fetch --hub/);
  assert.match(script, /\$node \$updater update/);
  // Service control and uninstall go through the packaged service tool, not an
  // inline copy of the scheduled-task definition.
  assert.match(script, /service-install\.js.* (install|remove|stop)/s);
  assert.doesNotMatch(script, /Register-ScheduledTask/);
});
