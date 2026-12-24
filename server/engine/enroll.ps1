$ErrorActionPreference = 'Stop'
$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = $arch.ToLowerInvariant()
if ($arch -notin 'amd64','arm64') { throw 'Expected Windows x64 or ARM64.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$root = Join-Path $HOME '.hub-engine-daemon-desktop'
if (!(Test-Path -LiteralPath $root)) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($identity.User)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($identity.User, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    }
    [IO.Directory]::CreateDirectory($root, $acl) | Out-Null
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
    $client.DownloadFile("$env:HUB_ENGINE_HUB_URL/engine/binary?os=windows&arch=$arch&token=$env:HUB_ENGINE_ENROLL_TOKEN", $download)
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
& $binary desktop-stage
if ($LASTEXITCODE) { throw 'Could not stage engine enrollment.' }
$name = "Rinca-Engine-$($identity.User.Value)"
$action = New-ScheduledTaskAction -Execute $binary -Argument 'desktop-run' -WorkingDirectory $root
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
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
& $binary desktop-enroll
if ($LASTEXITCODE) { throw 'Could not finish enrollment. Retry the same command.' }
Write-Host 'Enrollment successful. Hardware monitoring is enabled.'
