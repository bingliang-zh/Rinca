$ErrorActionPreference = 'Stop'
$mode = $null
if ($args.Count) {
    $mode = $args[0]
    if ($args.Count -ne 1 -or $mode -notin '--check','--update') { throw 'Expected --check or --update.' }
} else {
    $installToken = $env:TOKEN
    $env:TOKEN = $null
    if ($installToken -cnotmatch '^[A-Za-z0-9_-]{22}$') { throw 'Copy a fresh command from Admin > Engine Enrollment.' }
}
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
if ($mode -and !(Test-Path -LiteralPath (Join-Path $parent 'engine') -PathType Container)) { throw 'Enroll Rinca Engine first.' }
if (!$mode) { $null = [IO.Directory]::CreateDirectory($parent) }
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
$name = "Rinca-Engine-$($identity.User.Value)"
$url = "$hubOrigin/engine/binary?os=windows&arch=$arch"
if ($mode) {
    $previous = Get-ScheduledTask -TaskName $name -TaskPath '\'
    $oldAction = $previous.Actions[0]
    if ($previous.Actions.Count -ne 1 -or $oldAction.Arguments -ne 'runtime-run' -or
        (Split-Path $oldAction.Execute) -ne $root -or
        !(Test-Path -LiteralPath (Join-Path $root 'runtime.json') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $root 'pairings') -PathType Container) -or
        !(Test-Path -LiteralPath $oldAction.Execute -PathType Leaf) -or
        (Split-Path $oldAction.Execute -Leaf) -notmatch '^hub-engine-daemon-([a-f0-9]{64})(?:-tray)?\.exe$') {
        throw 'Expected an installed Rinca Engine task.'
    }
    $installed = $Matches[1]
    $request = [Net.WebRequest]::Create($url)
    $request.Method = 'HEAD'
    $request.AllowAutoRedirect = $false
    $request.Timeout = 15000
    $response = $request.GetResponse()
    try {
        $expected = $response.Headers['X-Engine-Artifact-SHA256']
        if ($response.StatusCode -ne 200 -or !$expected -or $expected -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid Hub artifact response.' }
    } finally { $response.Dispose() }
    if ($expected -eq $installed -and $oldAction.Execute -like '*-tray.exe') { Write-Host 'Rinca Engine is up to date.'; return }
    if ($mode -eq '--check') { Write-Host 'Rinca Engine differs from this Hub.'; return }
}
$download = Join-Path $root ([IO.Path]::GetRandomFileName())
$tmp = "$download.exe"
$client = [Net.WebClient]::new()
try {
    $client.DownloadFile($url, $download)
    $digest = $client.ResponseHeaders['X-Engine-Artifact-SHA256']
    if ($digest -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $digest) { throw 'Invalid daemon digest.' }
    if ($mode -and $digest -ne $expected) { throw 'Hub artifact changed; retry.' }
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
# Keep runtime-check/stage/enroll on the synchronous console executable.
$tray = Join-Path $root "hub-engine-daemon-$digest-tray.exe"
& $binary install-tray
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $tray -PathType Leaf)) { throw 'Could not install Engine tray.' }
$action = New-ScheduledTaskAction -Execute $tray -Argument 'runtime-run' -WorkingDirectory $root
if (!$mode) {
    Invoke-Registration runtime-check
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
    $previous = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
} else {
    $previous = Get-ScheduledTask -TaskName $name -TaskPath '\'
    if ($previous.State -notin 'Running','Ready','Disabled' -or $previous.Actions[0].Execute -ne $oldAction.Execute) {
        throw 'Engine task changed or is busy; retry later.'
    }
}
function Stop-EngineTask {
    Stop-ScheduledTask -TaskName $name -TaskPath '\'
    $deadline = (Get-Date).AddSeconds(30)
    while ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -eq 'Running') {
        if ((Get-Date) -gt $deadline) { throw 'Timed out stopping the previous daemon.' }
        Start-Sleep -Milliseconds 250
    }
}
$running = $previous -and $previous.State -eq 'Running'
if ($running) { Stop-EngineTask }
if ($mode -eq '--update') {
    try {
        Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $action | Out-Null
        if ($running) {
            Start-ScheduledTask -TaskName $name -TaskPath '\'
            Start-Sleep -Seconds 2
            if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -ne 'Running') { throw 'Updated Engine failed to start.' }
        }
    } catch {
        if ($running -and (Get-ScheduledTask -TaskName $name -TaskPath '\').State -eq 'Running') { Stop-EngineTask }
        Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $oldAction | Out-Null
        if ($running) { Start-ScheduledTask -TaskName $name -TaskPath '\' }
        throw
    }
    Write-Host 'Rinca Engine updated.'
    return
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
