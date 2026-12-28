# Exercise the installed task in the real fleet-device Windows lab. Send the
# popup menu's WM_COMMAND messages without moving a runner's mouse.
param([switch]$Engine)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'HubFleetGateway-' + $identity.User.Value
$class = 'RincaGatewayTray'
$root = Join-Path $env:USERPROFILE '.hub-fleet-gateway'
$log = Join-Path $root 'gateway.log'
$restarts = 3
if ($Engine) {
    $name = 'Rinca-Engine-' + $identity.User.Value
    $class = 'RincaEngineTray'
    $root = Join-Path $env:USERPROFILE '.rinca\engine'
    $log = Join-Path $root 'engine.log'
    $restarts = 999
}
$task = Get-ScheduledTask -TaskName $name
$tray = $task.Actions.Execute
if ($Engine) {
    if ((Split-Path $tray) -ne $root -or (Split-Path $tray -Leaf) -notmatch '^hub-engine-daemon-[a-f0-9]{64}-tray\.exe$') { throw 'Expected native Engine tray' }
} elseif ($tray -ne (Join-Path $root 'bin\hub-fleet-gateway-tray.exe')) { throw 'Expected native Gateway tray' }
function Resolve-Sid([string]$user) {
    if ($user -like 'S-1-*') { return $user }
    return ([Security.Principal.NTAccount]::new($user)).Translate([Security.Principal.SecurityIdentifier]).Value
}
if ((Resolve-Sid $task.Triggers.UserId) -ne $identity.User.Value -or
    (Resolve-Sid $task.Principal.UserId) -ne $identity.User.Value -or
    $task.Principal.RunLevel -ne 'Limited' -or $task.Principal.LogonType -ne 'Interactive' -or
    $task.Settings.RestartCount -ne $restarts -or
    (Test-Path (Join-Path $root 'run-hidden.ps1'))) { throw 'Unexpected Gateway task or legacy launcher' }

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class GatewayWindow {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
}
'@
$other = if ($Engine) { 'RincaGatewayTray' } else { 'RincaEngineTray' }
$window = [IntPtr]::Zero
$peer = [IntPtr]::Zero
for ($i=0; $i -lt 30; $i++) {
    $window = [GatewayWindow]::FindWindow($class, $null)
    $peer = [GatewayWindow]::FindWindow($other, $null)
    if ($window -ne [IntPtr]::Zero -and $peer -ne [IntPtr]::Zero) { break }
    Start-Sleep 1
}
if ($window -eq [IntPtr]::Zero -or $peer -eq [IntPtr]::Zero -or $window -eq $peer) {
    throw "Expected two independent tray windows ($class=$window, $other=$peer)"
}
[uint32]$owner = 0
$null = [GatewayWindow]::GetWindowThreadProcessId($window, [ref]$owner)
$process = Get-Process -Id $owner
if (!$owner -or $process.Path -ne $tray) { throw 'No installed tray window' }
function Send-Menu([int]$id) {
    if (![GatewayWindow]::PostMessage($window, 0x111, [IntPtr]$id, [IntPtr]::Zero)) { throw "Tray command $id failed" }
}
function Connections {
    if (!(Test-Path $log)) { return 0 }
    return @(Select-String -LiteralPath $log -SimpleMatch 'hub connected').Count
}
for ($i=0; $i -lt 60 -and !(Connections); $i++) { Start-Sleep 1 }
if (!(Connections)) { throw "$class did not connect" }
$before = Connections
Send-Menu 1
for ($i=0; $i -lt 30 -and (Connections) -le $before; $i++) { Start-Sleep 1 }
if ((Connections) -le $before -or $process.HasExited) { throw 'Reconnect did not reopen a socket in the same Gateway' }
Send-Menu 2
if (!$process.WaitForExit(20000)) { throw 'Exit did not stop Gateway' }
for ($i=0; $i -lt 10 -and (Get-ScheduledTask -TaskName $name).State -eq 'Running'; $i++) { Start-Sleep 1 }
if ((Get-ScheduledTaskInfo -TaskName $name).LastTaskResult -ne 0) { throw 'Exit was not a successful task completion' }
if ([GatewayWindow]::FindWindow($other, $null) -ne $peer) { throw 'Tray command disrupted the other process' }
Start-ScheduledTask -TaskName $name
for ($i=0; $i -lt 30 -and [GatewayWindow]::FindWindow($class, $null) -eq [IntPtr]::Zero; $i++) { Start-Sleep 1 }
if ([GatewayWindow]::FindWindow($class, $null) -eq [IntPtr]::Zero) { throw "$class did not restart" }
