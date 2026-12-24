$ErrorActionPreference = 'Stop'
$installToken = $env:TOKEN
$env:TOKEN = $null
if ($installToken -cnotmatch '^[A-Za-z0-9_-]{22}$') { throw 'Copy a fresh command from Admin > Engine Enrollment.' }
function Invoke-Registration([string]$Step) {
    $previousHub = $env:HUB_ENGINE_HUB_URL
    try {
        $env:HUB_ENGINE_HUB_URL = $hubOrigin
        $env:TOKEN = $installToken
        & $binary $Step
        if ($LASTEXITCODE) { throw "Engine registration failed ($Step)." }
    } finally {
        $env:TOKEN = $null
        $env:HUB_ENGINE_HUB_URL = $previousHub
    }
}
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = $arch.ToLowerInvariant()
if ($arch -notin 'amd64','arm64') { throw 'Expected Windows x64 or ARM64.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$parent = Join-Path $HOME '.rinca'
$null = [IO.Directory]::CreateDirectory($parent)
if ((Get-Item -Force -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected .rinca link.' }
$root = Join-Path $parent 'engine'
if (!(Test-Path -LiteralPath $root)) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($identity.User)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($identity.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    if ($PSVersionTable.PSEdition -eq 'Core') {
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($root), $acl)
    } else { [IO.Directory]::CreateDirectory($root, $acl) | Out-Null }
}
$acl = Get-Acl -LiteralPath $root
$rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
if (((Get-Item -Force -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $identity.User.Value -or
    ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $identity.User.Value,'S-1-5-18' })) {
    throw 'Expected private daemon directory.'
}
$download = Join-Path $root ([IO.Path]::GetRandomFileName())
$tmp = "$download.exe"
$client = [Net.WebClient]::new()
try {
    $client.DownloadFile("$hubOrigin/engine/binary?os=windows&arch=$arch", $download)
    $digest = $client.ResponseHeaders['X-Engine-Artifact-SHA256']
    if ($digest -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $digest) { throw 'Invalid daemon digest.' }
    $binary = Join-Path $root "hub-engine-daemon-$digest.exe"
    $source = [IO.File]::OpenRead($download)
    try {
        $gzip = $source.ReadByte() -eq 31 -and $source.ReadByte() -eq 139
        $source.Position = 0
        $stream = if ($gzip) { [IO.Compression.GZipStream]::new($source, [IO.Compression.CompressionMode]::Decompress) } else { $source }
        $dest = [IO.File]::Create($tmp)
        try { $stream.CopyTo($dest) } finally { $dest.Dispose(); $stream.Dispose() }
    } finally { $source.Dispose() }
    if (Test-Path -LiteralPath $binary) {
        if ((Get-FileHash -LiteralPath $binary).Hash -ne (Get-FileHash -LiteralPath $tmp).Hash) { throw 'Installed binary mismatch.' }
    } else { Move-Item -LiteralPath $tmp -Destination $binary }
} finally {
    $client.Dispose()
    Remove-Item -Force -LiteralPath $download,$tmp -ErrorAction SilentlyContinue
}
Invoke-Registration runtime-check
$name = "Rinca-Engine-$($identity.User.Value)"
$action = New-ScheduledTaskAction -Execute $binary -Argument 'runtime-run' -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$previous = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if ($previous -and $previous.State -eq 'Running') {
    Stop-ScheduledTask -TaskName $name
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-ScheduledTask -TaskName $name).State -eq 'Running') {
        if ((Get-Date) -gt $deadline) { throw 'Timed out stopping the previous daemon.' }
        Start-Sleep -Milliseconds 250
    }
}
try { Invoke-Registration runtime-stage } catch {
    if ($previous -and $previous.State -eq 'Running') { Start-ScheduledTask -TaskName $name }
    throw
}
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
Invoke-Registration runtime-enroll
$installToken = $null
Write-Host 'Enrollment successful. Hardware monitoring is enabled.'
