'use strict';
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function windowsGatewayHome() {
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.isAbsolute(local)) throw Error('LOCALAPPDATA is required to locate Windows Gateway state.');
  return path.join(local, 'HubFleetGateway');
}

function verifyWindowsState(dir) {
  const literal = Buffer.from(dir, 'utf8').toString('base64');
  const script = `
$ErrorActionPreference = 'Stop'
$dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${literal}'))
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed = @($user, 'S-1-5-18', 'S-1-5-32-544')
function Assert-Private($item) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Reparse points are not allowed.' }
    $acl = Get-Acl -LiteralPath $item.FullName
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user) { throw 'Unexpected owner.' }
    $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$rules.Count) { throw 'Missing file access rules.' }
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'Unexpected access grant.' }
    }
}
$root = Get-Item -LiteralPath $dir -Force
if (!$root.PSIsContainer) { throw 'Gateway state is not a directory.' }
$rules = (Get-Acl -LiteralPath $dir).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
$inherit = [Security.AccessControl.InheritanceFlags]::ObjectInherit
$full = [Security.AccessControl.FileSystemRights]::FullControl
if (!($rules | Where-Object { $_.IdentityReference.Value -eq $user -and $_.AccessControlType -eq 'Allow' -and ($_.InheritanceFlags -band $inherit) -and ($_.FileSystemRights -band $full) -eq $full })) {
    throw 'Missing inheritable owner permissions.'
}
Assert-Private $root
$credentials = Get-ChildItem -LiteralPath $dir -Force | Where-Object Name -eq 'credentials.yaml'
if ($credentials) {
    if ($credentials.PSIsContainer -or $credentials.LinkType -eq 'HardLink') { throw 'Invalid credentials file.' }
    Assert-Private $credentials
}
`;
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 });
  } catch {
    throw Error('Cannot verify private Windows Gateway credentials. Check the owner and permissions of the Gateway directory and credentials.yaml.');
  }
}

if (require.main === module) verifyWindowsState(process.argv[2]);
module.exports = { verifyWindowsState, windowsGatewayHome };
