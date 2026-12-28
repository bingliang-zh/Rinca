'use strict';

// Gateway user-service registration for macOS, Linux and Windows. The installer,
// `hub-fleet-gateway upgrade` (through the service hook it generates) and the
// `hub-fleet-gateway` launcher all need the same service definition and the same
// start/stop semantics, so the platform details live here once instead of in each
// caller — and instead of being re-implemented in each installer language.
//
//   install [gateway-dir]  write/register the service definition with the current
//                          interpreter, PATH and installed files
//   start   [gateway-dir]  start the service, registering it when needed
//   stop    [gateway-dir]  stop the service, tolerating an unregistered one
//   remove  [gateway-dir]  stop the service and delete its definition
//   status  [gateway-dir]  exit 0 when the service is running
//
// CLI: node service-install.js <command> [gateway-dir]
//
// On Windows the service is a current-user scheduled task that starts a generated
// hidden launcher through wscript, so no console window appears and closing a
// window cannot stop the Gateway; the task stores no login password.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { gatewayDirectory } = require('./upgrade');

const SERVICE_LABEL = 'com.ai-proxy-hub.fleet-gateway';

function platform() {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'win32') return 'win32';
  throw Error(`The Gateway user service is not supported on ${process.platform}.`);
}

function systemDirectory(subdirectory) {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', subdirectory);
}

/** PowerShell runs one script per action; -EncodedCommand keeps quoting safe. */
function powershell(script) {
  const shell = systemDirectory(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error((result.stderr || result.stdout || `PowerShell exited with ${result.status}`).trim());
  return result.stdout;
}

const windowsTaskNameScript = `$task = 'HubFleetGateway-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`;

function windowsTaskAction(verb) {
  const run = { start: 'Start-ScheduledTask', stop: 'Stop-ScheduledTask' }[verb];
  return `$ErrorActionPreference = 'Stop'
${windowsTaskNameScript}
$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if (!$existing) { exit 3 }
if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $task }
if ('${verb}' -eq 'stop') { exit 0 }
${run} -TaskName $task
`;
}

function windowsRemoveScript(dir) {
  const launcher = `'${path.join(dir, 'run-hidden.vbs').replace(/'/g, "''")}'`;
  return `$ErrorActionPreference = 'Stop'
${windowsTaskNameScript}
$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if ($existing) {
  if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $task }
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
Remove-Item -LiteralPath ${launcher} -Force -ErrorAction SilentlyContinue
`;
}

function windowsStatusScript() {
  return `$ErrorActionPreference = 'Stop'
${windowsTaskNameScript}
$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { Write-Output running }
`;
}

/** The Windows scheduled task and the hidden launcher that runs the Gateway. */
function windowsRegisterScript(dir) {
  const quote = value => `'${String(value).replace(/'/g, "''")}'`;
  const launcher = path.join(dir, 'run-hidden.vbs');
  const wscript = systemDirectory('wscript.exe');
  const launcherContent = [
    'Set shell = CreateObject("WScript.Shell")',
    'cmd = """" & WScript.Arguments(0) & """ """ & WScript.Arguments(1) & """ """ & WScript.Arguments(2) & """"',
    'rc = shell.Run(cmd, 0, True)',
    'WScript.Quit rc',
  ].map(line => `  ${quote(line)}`).join(',\n');
  return `$ErrorActionPreference = 'Stop'
${windowsTaskNameScript}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
Set-Content -LiteralPath ${quote(launcher)} -Encoding ASCII -Value @(
${launcherContent}
)
$action = New-ScheduledTaskAction -Execute ${quote(wscript)} -Argument ('//B //Nologo "{0}" "{1}" "{2}" "{3}"' -f ${quote(launcher)}, ${quote(process.execPath)}, ${quote(path.join(dir, 'service.js'))}, ${quote(path.dirname(process.execPath))}) -WorkingDirectory ${quote(dir)}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden
$existing = Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $task }
$null = Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
Write-Output $task
`;
}

function definitionFile() {
  if (platform() === 'win32') return null;
  if (platform() === 'darwin') return path.join(os.homedir(), 'Library/LaunchAgents', `${SERVICE_LABEL}.plist`);
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', `${SERVICE_LABEL}.service`);
}

/** Where the service definition lives (the Windows launcher file on Windows). */
function serviceDefinition(dir) {
  return platform() === 'win32' ? path.join(dir, 'run-hidden.vbs') : definitionFile();
}

function escapeXml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function plist(dir) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${escapeXml(SERVICE_LABEL)}</string><key>ProgramArguments</key><array><string>${escapeXml(process.execPath)}</string><string>${escapeXml(path.join(dir, 'service.js'))}</string></array><key>EnvironmentVariables</key><dict><key>PATH</key><string>${escapeXml(process.env.PATH || '')}</string><key>HOME</key><string>${escapeXml(os.homedir())}</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>StandardOutPath</key><string>${escapeXml(path.join(dir, 'gateway.log'))}</string><key>StandardErrorPath</key><string>${escapeXml(path.join(dir, 'gateway.log'))}</string></dict></plist>
`;
}

// systemd unit values are Environment= strings; a literal % must be doubled.
function systemdUnit(dir) {
  const quoted = value => JSON.stringify(String(value).replace(/%/g, '%%'));
  const log = path.join(dir, 'gateway.log');
  return `[Unit]
Description=AI Proxy Hub Gateway
After=network-online.target

[Service]
Type=simple
Environment=${quoted(`PATH=${process.env.PATH || ''}`)}
Environment=${quoted(`HOME=${os.homedir()}`)}
ExecStart=${quoted(process.execPath)} ${quoted(path.join(dir, 'service.js'))}
Restart=always
RestartSec=3
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

function writeFileAtomic(target, content, mode = 0o600) {
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode });
  fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, target);
}

function launchctl(args, { capture = false } = {}) {
  return spawnSync('launchctl', args, { encoding: capture ? 'utf8' : undefined, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', timeout: 60_000 });
}

function systemctl(args, { capture = false } = {}) {
  return spawnSync('systemctl', ['--user', ...args], { encoding: capture ? 'utf8' : undefined, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', timeout: 60_000 });
}

function install(dir) {
  if (platform() === 'win32') {
    process.stdout.write(powershell(windowsRegisterScript(dir)));
    return;
  }
  const file = definitionFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, platform() === 'darwin' ? plist(dir) : systemdUnit(dir));
  process.stdout.write(`${file}\n`);
}

function start() {
  if (platform() === 'win32') {
    powershell(windowsTaskAction('start'));
    return;
  }
  if (platform() === 'darwin') {
    const target = `gui/${os.userInfo().uid}/${SERVICE_LABEL}`;
    if (launchctl(['print', target], { capture: true }).status !== 0) {
      if (launchctl(['bootstrap', `gui/${os.userInfo().uid}`, definitionFile()]).status !== 0) throw Error('Could not register the Gateway service.');
    }
    if (launchctl(['kickstart', target]).status !== 0) throw Error('Could not start the Gateway service.');
    return;
  }
  const unit = `${SERVICE_LABEL}.service`;
  if (systemctl(['daemon-reload']).status !== 0) throw Error('Could not reload the Gateway service definition.');
  systemctl(['enable', unit], { capture: true });
  if (systemctl(['restart', unit]).status !== 0) throw Error('Could not start the Gateway service.');
}

function stop() {
  if (platform() === 'win32') {
    try { powershell(windowsTaskAction('stop')); } catch { /* not registered or already stopped */ }
    return;
  }
  if (platform() === 'darwin') {
    launchctl(['bootout', `gui/${os.userInfo().uid}/${SERVICE_LABEL}`], { capture: true });
    return;
  }
  systemctl(['stop', `${SERVICE_LABEL}.service`], { capture: true });
}

function remove(dir) {
  if (platform() === 'win32') {
    try { powershell(windowsRemoveScript(dir)); } catch { /* the task was already gone */ }
    return;
  }
  stop();
  if (platform() === 'linux') systemctl(['disable', `${SERVICE_LABEL}.service`], { capture: true });
  fs.rmSync(definitionFile(), { force: true });
  if (platform() === 'linux') systemctl(['daemon-reload'], { capture: true });
}

function status() {
  if (platform() === 'win32') return powershell(windowsStatusScript()).trim() === 'running';
  if (!fs.existsSync(definitionFile())) return false;
  if (platform() === 'darwin') {
    const info = launchctl(['print', `gui/${os.userInfo().uid}/${SERVICE_LABEL}`], { capture: true });
    if (info.status !== 0) return false;
    return /^\s*state = running\s*$/m.test(info.stdout || '');
  }
  return systemctl(['is-active', '--quiet', `${SERVICE_LABEL}.service`], { capture: true }).status === 0;
}

const commands = { install, remove, start, status, stop };

if (require.main === module) {
  const [command, argument] = process.argv.slice(2);
  const action = commands[command];
  if (!action) {
    console.error(`Usage: node ${path.basename(__filename)} ${Object.keys(commands).sort().join('|')} [gateway-dir]`);
    process.exitCode = 1;
  } else {
    try {
      const result = action(gatewayDirectory(argument));
      if (command === 'status') process.exitCode = result ? 0 : 1;
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

// The service definition builders are exported so a test can assert what a
// platform registration contains without running an installer.
module.exports = { SERVICE_LABEL, definitionFile, install, platform, plist, powershell, remove, serviceDefinition,
  start, status, stop, systemdUnit, windowsRegisterScript, windowsRemoveScript, windowsStatusScript,
  windowsTaskAction };
