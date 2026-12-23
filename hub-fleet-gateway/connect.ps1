& {
    param([string]$OriginBase64, [string[]]$InstallerArguments, [string]$EnrollmentTokenBase64)
    $ErrorActionPreference = 'Stop'
    # Native Windows connector for the Go gateway (spec 63).
    #
    # The Gateway program is not downloaded file by file. The Hub publishes a
    # manifest plus a gzip tar with this platform's binary and shared assets.
    # The manifest carries hashes for the full release inventory, so this script
    # can verify the global revision without fetching other platform binaries.
    #
    # Node.js stays a prerequisite because Pi is a Node application and the Gateway
    # launches the unchanged Pi worker sidecar through it; the Gateway program
    # itself needs no Node runtime and no node_modules. Gateway state is the Go
    # gateway's own home directory, `%USERPROFILE%\.hub-fleet-gateway`, and the
    # Gateway runs as an interactive-user scheduled task at logon through a hidden
    # launcher, so no console window appears and closing one cannot stop it. The
    # task stores no login password.
    if (!$env:USERPROFILE -or ![IO.Path]::IsPathRooted($env:USERPROFILE) -or $env:OS -ne 'Windows_NT') { throw 'Native Windows is required.' }
    $root = Join-Path $env:USERPROFILE '.hub-fleet-gateway'
    $hubUrl = ''
    if (-not [string]::IsNullOrWhiteSpace($OriginBase64)) {
        try {
            $hubUrl = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($OriginBase64.Trim()))
        } catch {
            Write-Error "The Hub origin in this connect command is not readable (original error: $($_.Exception.Message.Trim())) - copy the full command again from the Hub device page."
            return
        }
    } elseif ($args.Count -eq 0) {
        Write-Error 'Run the connect command supplied by the Hub (it embeds the Hub origin).'
        return
    }
    $taskName = 'HubFleetGateway-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $launcherFile = Join-Path $root 'run-hidden.ps1'
    $gatewayLog = Join-Path $root 'gateway.log'

    # PowerShell runs one script per task action; -EncodedCommand keeps quoting safe
    # because nothing here is re-parsed by an outer shell.
    function Invoke-GatewayPowerShell([string]$Script) {
        $shell = Join-Path (Join-Path $env:SystemRoot 'System32') (Join-Path 'WindowsPowerShell' 'v1.0\powershell.exe')
        # The inner -NonInteractive PowerShell can exit non-zero from some
        # COM failures with a completely empty error stream. Wrap the script
        # so the first terminating error always prints a TASK-ERROR line, and
        # keep the exit code; the connector then reports the real cause.
        # The exit code must come from this wrapper alone: the ScheduledTasks
        # cmdlets leave the process status at 1 when a swallowed (SilentlyContinue)
        # error occurs, e.g. a missing task, with no message at all.
        $wrapped = @'
$ErrorActionPreference = 'Stop'
try {
__SCRIPT__
  exit 0
} catch {
  $position = ''
  if ($_.InvocationInfo -and $_.InvocationInfo.Line) { $position = ' at: ' + $_.InvocationInfo.Line.Trim() }
  Write-Output ("TASK-ERROR: " + $_.Exception.GetType().Name + ": " + $_.Exception.Message + $position)
  exit 1
}
'@
        $wrapped = $wrapped.Replace('__SCRIPT__', $Script)
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($wrapped))
        $output = & $shell -NoProfile -NonInteractive -EncodedCommand $encoded 2>&1
        $status = $LASTEXITCODE
        $text = ($output | Out-String).Trim()
        if ($status -ne 0) {
            if (!$text) { $text = "the inner PowerShell exited with status $status without reporting any error" }
            throw "Gateway PowerShell step failed (exit $status): $text"
        }
        return $text
    }

    # Single-quoted here-strings: nothing here is interpolated by this script, so
    # every Gateway path is substituted literally before the script runs.
    $stopTaskScript = @'
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName '__TASK__' -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') {
  Stop-ScheduledTask -TaskName '__TASK__'
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ((Get-ScheduledTask -TaskName '__TASK__').State -eq 'Running') {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Gateway task did not stop.' }
    Start-Sleep -Milliseconds 200
  }
  Write-Output 'stopped'
}
# Task Scheduler can terminate the PowerShell launcher but leave its child
# holding the installed exe open. Never stop a CLI invocation or another copy.
foreach ($arch in @('amd64', 'arm64')) {
  $name = "hub-fleet-gateway-windows-$arch.exe"
  $installed = Join-Path '__ROOT__' "bin\$name"
  foreach ($child in (Get-CimInstance Win32_Process -Filter "Name = '$name'")) {
    if ($child.ExecutablePath -ne $installed -or $child.CommandLine -notmatch '\srun\s*$') { continue }
    $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
    if ($process -and $process.Path -eq $installed) {
      $process | Stop-Process -Force
      if (!$process.WaitForExit(10000)) { throw 'Gateway process did not stop.' }
    }
  }
}
'@
    $startTaskScript = @'
$ErrorActionPreference = 'Stop'
Start-ScheduledTask -TaskName '__TASK__'
'@
    $removeTaskScript = @'
$ErrorActionPreference = 'Stop'
$existing = Get-ScheduledTask -TaskName '__TASK__' -ErrorAction SilentlyContinue
if ($existing) {
  if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName '__TASK__' }
  Unregister-ScheduledTask -TaskName '__TASK__' -Confirm:$false
}
Remove-Item -LiteralPath '__LAUNCHER__' -Force -ErrorAction SilentlyContinue
'@
    # The hidden launcher starts the Gateway with no window, waits for it to exit,
    # and propagates its exit code, so the task keeps Running state and
    # restart-on-failure semantics (spec 61).
    $registerTaskScript = @'
$ErrorActionPreference = 'Stop'
$launcherLines = @(
  'param([Parameter(Mandatory=$true)][string]$Program)',
  '$ErrorActionPreference = ''Stop''',
  '$gateway = Start-Process -FilePath $Program -ArgumentList ''run'' -WindowStyle Hidden -Wait -PassThru',
  'exit $gateway.ExitCode'
)
Set-Content -LiteralPath '__LAUNCHER__' -Encoding ASCII -Value $launcherLines
$shell = Join-Path (Join-Path $env:SystemRoot 'System32') 'WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $shell -Argument '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "__LAUNCHER__" "__PROGRAM__"' -WorkingDirectory '__ROOT__'
$trigger = New-ScheduledTaskTrigger -AtLogOn
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden
$existing = Get-ScheduledTask -TaskName '__TASK__' -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { Stop-ScheduledTask -TaskName '__TASK__' }
$null = Register-ScheduledTask -TaskName '__TASK__' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
Start-ScheduledTask -TaskName '__TASK__'
'@
    # Verifies the downloaded release and installs it: the archive digest and size
    # the manifest publishes, then every member digest inside it, then the whole
    # layout digest against the published revision. A Hub that shipped half a
    # layout, or a download that was tampered with, stops here with the previous
    # installation untouched. Windows cannot replace a running executable by
    # truncating it, so each member is written beside its destination and renamed
    # into place, the way `hub-fleet-gateway upgrade` installs a release. The
    # installed member names are not cosmetic: the installed layout has to digest
    # to the revision the Hub published, which is what makes the Hub's "upgrade
    # available" state agree with what an upgrade installs. Prints this platform's
    # installed program name and the verified revision.
    $installReleaseScript = @'
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const zlib = require('node:zlib');
const [manifestFile, archiveFile, root, phase] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
if (manifest.version !== 1 || manifest.algorithm !== 'sha256-layout-v1') {
  throw new Error(`Unsupported Gateway manifest (${manifest.algorithm} version ${manifest.version})`);
}
if (!Array.isArray(manifest.members) || manifest.members.length === 0) throw new Error('the Hub published no Gateway layout members');
const archive = readFileSync(archiveFile);
const digest = data => createHash('sha256').update(data).digest('hex');
if (digest(archive) !== manifest.archive?.sha256) throw new Error(`the Gateway archive digest does not match the manifest (${digest(archive)})`);
if (archive.length !== manifest.archive?.size) throw new Error(`the Gateway archive is ${archive.length} bytes; the manifest says ${manifest.archive?.size}`);

/** Parse a ustar archive into member name -> content. */
function expandTar(buffer) {
  const BLOCK = 512;
  const text = (block, start, length) => {
    const field = block.subarray(start, start + length);
    const end = field.indexOf(0);
    return (end === -1 ? field : field.subarray(0, end)).toString('utf8');
  };
  const octal = (block, start, length) => Number.parseInt(text(block, start, length).replace(/\0+$/, '').trim(), 8);
  if (buffer.length < 2 * BLOCK || buffer.length % BLOCK) throw new Error('Truncated Gateway archive');
  const files = new Map();
  let offset = 0;
  let terminated = false;
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) { terminated = true; continue; }
    if (terminated) throw new Error('Unexpected Gateway archive member after the end marker');
    if (text(header, 257, 6) !== 'ustar') throw new Error('Unsupported Gateway archive format');
    const name = text(header, 0, 100) || text(header, 345, 155);
    if (!name || name.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(name) || name.split('/').includes('..')) {
      throw new Error(`Unsafe Gateway archive path: ${name || '(empty)'}`);
    }
    const size = octal(header, 124, 12);
    if (String.fromCharCode(header[156] || 0x30) !== '0') throw new Error(`Unsupported Gateway archive entry type for ${name}`);
    if (offset + size > buffer.length) throw new Error(`Truncated Gateway archive member: ${name}`);
    files.set(name, buffer.subarray(offset, offset + size));
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!terminated) throw new Error('Gateway archive is missing its end marker');
  return files;
}

const files = expandTar(zlib.gunzipSync(archive));
const included = manifest.archive?.members;
if (!Array.isArray(included) || included.length === 0) throw new Error('the Hub published no platform-specific Gateway members');
const listed = new Map(manifest.members.map(member => [member.name, member]));
const includedSet = new Set(included);
if (includedSet.size !== included.length || included.some(name => !listed.has(name))) throw new Error('invalid platform-specific Gateway member list');
for (const name of included) {
  const member = listed.get(name), body = files.get(name);
  if (body === undefined) throw new Error(`the Gateway archive is missing ${name}`);
  if (body.length !== member.size) throw new Error(`${name} is ${body.length} bytes; the manifest says ${member.size}`);
  if (digest(body) !== member.sha256) throw new Error(`${name} does not match the published digest`);
}
const revisionDigest = createHash('sha256');
for (const member of manifest.members) revisionDigest.update(member.name).update(':').update(Buffer.from(member.sha256, 'hex'));
if (revisionDigest.digest('hex') !== manifest.revision) throw new Error('the Gateway release digest does not match the manifest');
const goos = 'windows';
const goarch = { x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch;
const program = `hub-fleet-gateway-${goos}-${goarch}.exe`;
const expected = manifest.members.filter(member => !member.name.startsWith('bin/') || basename(member.name) === program).map(member => member.name).sort();
if (JSON.stringify([...included].sort()) !== JSON.stringify(expected)) throw new Error('the Gateway archive contains an incomplete platform layout');
if (!included.some(name => basename(name) === program)) {
  throw new Error(`the Hub publishes no ${goos}/${goarch} Gateway program`);
}
if (phase === 'install') {
  for (const name of included) {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.connect.tmp`;
    rmSync(temporary, { force: true });
    writeFileSync(temporary, files.get(name));
    renameSync(temporary, target);
  }
  writeFileSync(join(root, 'release-revision'), `${manifest.revision}\n`, { mode: 0o600 });
} else if (phase !== 'verify') {
  throw new Error('Unknown Gateway installation phase');
}
process.stdout.write(`${program}\t${manifest.revision}\n`);
'@
    # The operator configuration is the Go gateway's config.json: the working
    # directory new Pi sessions start in. Enrollment owns `hubs`, so this only
    # fills in the directory (cmd/hub-fleet-gateway/config.go schema).
    $writeConfigScript = @'
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const [file, workingDirectory] = process.argv.slice(2);
let config = {};
try { config = JSON.parse(readFileSync(file, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`); }
if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected a JSON object in ${file}`);
if (config.version !== undefined && config.version !== 1) throw new Error(`Unsupported Gateway configuration version ${config.version}`);
config.version = 1;
config.defaultWorkingDirectory = workingDirectory;
mkdirSync(dirname(file), { recursive: true });
const temporary = `${file}.${process.pid}.tmp`;
try {
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(temporary, file);
} catch (error) {
  rmSync(temporary, { force: true });
  throw error;
}
'@
    # Node step sources arrive through PowerShell scriptblocks. Passing the
    # -e source on PowerShell's native pipe corrupts quotes on downlevel
    # consoles, so sources always ride the stdin channel ("node -").
    function Invoke-GatewayNode([object]$Script, [string[]]$ScriptArguments) {
        $source = if ($Script -is [scriptblock]) { $Script.ToString() } else { [string]$Script }
        $output = $source | & $node - @ScriptArguments
        if ($LASTEXITCODE -ne 0) { throw "Gateway Node step failed (exit $LASTEXITCODE)." }
        return ($output | Out-String).Trim()
    }

    function Invoke-GatewayTask([string]$Script, [string]$ProgramPath = '') {
        # Task templates use single-quoted PowerShell literals. Escape the
        # values before calling .NET methods (PowerShell command syntax is
        # not valid as a bare method argument).
        $taskLiteral = $taskName.Replace("'", "''")
        $launcherLiteral = $launcherFile.Replace("'", "''")
        $programLiteral = $ProgramPath.Replace("'", "''")
        $rootLiteral = $root.Replace("'", "''")
        $filled = $Script.Replace('__TASK__', $taskLiteral).Replace('__LAUNCHER__', $launcherLiteral)
        $filled = $filled.Replace('__PROGRAM__', $programLiteral).Replace('__ROOT__', $rootLiteral)
        return Invoke-GatewayPowerShell $filled
    }

    $uninstall = $InstallerArguments.Count -eq 1 -and $InstallerArguments[0] -ceq '--uninstall'
    $upgradingOnly = $InstallerArguments.Count -eq 1 -and $InstallerArguments[0] -ceq '--upgrade-gateway'
    if ($InstallerArguments.Count -gt 0 -and !$uninstall -and !$upgradingOnly) { throw 'Unsupported Gateway installer argument.' }

    # Preflight probes run before any download, prompt, service or filesystem
    # change and report every unmet prerequisite at once, each with the
    # original error and a concrete fix.
    $script:ProbeFailures = @()
    function Add-GatewayProbeFailure([string]$Message) { $script:ProbeFailures = $script:ProbeFailures + $Message }
    function Write-GatewayProbeReport {
        if (!$script:ProbeFailures.Count) { return $false }
        # The connector runs with ErrorActionPreference=Stop; Write-Error would
        # throw on the first line and hide the remaining failures.
        $previous = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        Write-Error 'The Gateway connector stopped before downloading or changing anything. Unmet prerequisites:' -ErrorAction Continue
        foreach ($failure in $script:ProbeFailures) { Write-Error $failure -ErrorAction Continue }
        $ErrorActionPreference = $previous
        return $true
    }
    function Find-GatewayApplication([string]$Name) {
        $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) { return $command.Source }
    }
    function Test-GatewayTool([string]$Name, [string]$Advice) {
        if (-not (Find-GatewayApplication $Name)) {
            Add-GatewayProbeFailure "$Name is required: $Advice (original error: $Name was not found on PATH)"
            return $false
        }
        return $true
    }

    $node = $null
    $npm = $null
    if ($upgradingOnly) {
        $program = Join-Path (Join-Path $root 'bin') 'hub-fleet-gateway-windows-amd64.exe'
        & $program upgrade --origin $hubUrl
        if ($LASTEXITCODE -ne 0) { throw "Gateway upgrade failed (exit $LASTEXITCODE)." }
        return
    }

    if (!$uninstall) {
        $node = Find-GatewayApplication node.exe
        if (!$node) {
            Add-GatewayProbeFailure 'node.exe is required: the Gateway launches the Pi worker sidecar through Node.js 22 or newer (original error: node.exe was not found on PATH) - install Node.js 22+ from https://nodejs.org/ and open a new PowerShell window.'
        }
        if (!$OriginBase64 -or !$OriginBase64.Trim()) {
            Add-GatewayProbeFailure 'Hub origin: the connect command from the Hub page supplies it (original error: the origin argument is empty) - copy the full connect command again from the Hub device page.'
        }
        if ($node) {
            $versionProbe = & $node -e 'process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)' 2>&1
            if ($LASTEXITCODE -ne 0) {
                $found = (& $node -e 'process.stdout.write(process.versions.node)' 2>&1 | Out-String).Trim()
                Add-GatewayProbeFailure "Node.js is too old: Pi requires Node.js 22 or newer (original error: $((($versionProbe | Out-String) -replace "\s+", " ").Trim()); found ${found}) - upgrade Node.js from https://nodejs.org/ and open a new PowerShell window."
            }
            # Ask PowerShell itself, not node: with irm | iex the pipeline
            # only feeds the script text, and the console input stays a real
            # keyboard, which node's inherited stdio does not always reflect.
            if ($env:HUB_FLEET_GATEWAY_ASSUME_CONSOLE -ne '1' -and [Console]::IsInputRedirected) {
                Add-GatewayProbeFailure 'interactive terminal: pairing questions are asked in this console (original error: [Console]::IsInputRedirected reported stdin is redirected, not a keyboard) - run the connect command from a normal PowerShell window, not from a scheduled task or a redirected pipe.'
            }
        }
        if (Test-GatewayTool npm.cmd 'Pi and its packages are installed through npm, which ships with Node.js (original error: npm.cmd was not found on PATH)') {
            $npm = Find-GatewayApplication npm.cmd
            $prefix = $null
            $previous = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            $npmProbe = & $npm prefix -g 2>&1
            $prefixStatus = $LASTEXITCODE
            $ErrorActionPreference = $previous
            if ($prefixStatus -ne 0) {
                Add-GatewayProbeFailure "npm global prefix: npm must report its global prefix to install and locate Pi (original error: $(($npmProbe | Out-String).Trim() -replace '\s+', ' ')) - reinstall Node.js or repair npm, then retry."
            }
        }
        $null = Test-GatewayTool curl.exe 'the connector downloads the Gateway release archive with the curl.exe that ships with Windows 10+ (original error: curl.exe was not found on PATH)'
        if (Write-GatewayProbeReport) { return }
    }

    if ($uninstall) {
        $null = Invoke-GatewayTask $stopTaskScript
        $null = Invoke-GatewayTask $removeTaskScript
        if (!(Test-Path -LiteralPath $root)) { Write-Host 'Gateway is not installed.'; return }
        if (Test-Path -LiteralPath (Join-Path $root 'credentials.json')) {
            $preferred = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
            $program = @($preferred, 'amd64', 'arm64') | ForEach-Object {
                Join-Path (Join-Path $root 'bin') "hub-fleet-gateway-windows-$_.exe"
            } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
            $oldHome = $env:HUB_FLEET_GATEWAY_HOME
            try {
                $env:HUB_FLEET_GATEWAY_HOME = $root
                if (!$program) { throw 'Gateway program not found.' }
                & $program unenroll
                if ($LASTEXITCODE -ne 0) { throw 'Gateway could not confirm remote removal.' }
            } catch {
                Write-Warning 'Remote removal could not be confirmed for all pairings; check Fleet > Devices on each Hub.'
            } finally {
                $env:HUB_FLEET_GATEWAY_HOME = $oldHome
            }
        }
        Remove-Item -LiteralPath $root -Recurse -Force
        Write-Host 'Gateway directory removed; Pi and its packages were preserved.'
        return
    }

    # Inline -e sources here stay free of double quotes: Windows PowerShell
    # 5.1 strips unescaped double quotes from native command arguments.
    # (Node, npm, curl and the interactive terminal were probed above.)
    if ($hubUrl.StartsWith('http://')) { Write-Warning 'HTTP sends your Hub API key unencrypted. Use it only on a trusted network.' }

    $prefix = (& $npm prefix -g | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0 -or !$prefix -or ![IO.Path]::IsPathRooted($prefix)) { throw 'Cannot determine the npm global prefix.' }
    $originalPath = $env:Path
    $env:Path = "$prefix;$env:Path"
    try {
        if (!(Test-Path -LiteralPath $root)) {
            $null = New-Item -Path $root -ItemType Directory
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $acl = [Security.AccessControl.DirectorySecurity]::new()
            $acl.SetOwner($identity.User)
            $acl.SetAccessRuleProtection($true, $false)
            foreach ($value in @($identity.User.Value, 'S-1-5-18', 'S-1-5-19', 'S-1-5-32-544')) {
                $sid = [Security.Principal.SecurityIdentifier]::new($value)
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
            }
            Set-Acl -LiteralPath $root -AclObject $acl
        }
        # The Gateway state must belong to this user and grant access to nobody
        # else before a credential is written into it, and must not be a reparse
        # point that someone else controls.
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $allowed = @($identity.User.Value, 'S-1-5-18', 'S-1-5-19', 'S-1-5-32-544')
        $item = Get-Item -LiteralPath $root -Force
        $acl = Get-Acl -LiteralPath $root
        $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        if (!$rules.Count -or !$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $identity.User.Value -or
            ($rules | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed })) {
            throw 'The Windows Gateway directory is not private.'
        }

        $work = Join-Path $root ('.connect.' + [Guid]::NewGuid().ToString('N'))
        $null = New-Item -Path $work -ItemType Directory
        $resumePreviousTask = $false
        try {
            # The installer runs as a 64-bit process on every supported host;
            # PowerShell reports the OS architecture without a Node round-trip
            # (PowerShell 7.4 renamed the Is64Bit helpers, so avoid them).
            $osArch = [Environment]::GetEnvironmentVariable('PROCESSOR_ARCHITECTURE')
            if ($osArch -ne 'AMD64') { throw 'The Hub publishes only the Windows x64 Gateway. Use a supported Windows x64 host.' }
            $gatewayArchitecture = 'amd64'
            $platform = "windows-$gatewayArchitecture"
            # Fetch only the matching Windows Gateway plus shared Pi assets.
            $manifestFile = Join-Path $work 'manifest.json'
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 30 -MaximumRedirection 0 `
                -Uri "$hubUrl/downloads/fleet-gateway/manifest.json?platform=$platform" -OutFile $manifestFile
            # Stdin-channel sources see `node - <args>`, so user arguments
            # start at argv[2] (with -e they started at argv[1]).
            $unavailable = Invoke-GatewayNode 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8")).unavailable ? "yes" : "no")' @($manifestFile)
            if ($LASTEXITCODE -ne 0) { throw 'This Hub publishes an unreadable Gateway manifest.' }
            if ($unavailable -eq 'yes') { throw 'This Hub publishes no Gateway release; nothing was installed.' }
            $archiveDownload = Invoke-GatewayNode 'process.stdout.write(String(JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8")).archive?.download ?? ""))' @($manifestFile)
            if ($LASTEXITCODE -ne 0 -or $archiveDownload -ne "/downloads/fleet-gateway/hub-fleet-gateway.tar.gz?platform=$platform") { throw 'Unexpected Gateway archive target.' }
            $archiveFile = Join-Path $work 'hub-fleet-gateway.tar.gz'
            [IO.File]::WriteAllBytes($archiveFile, [byte[]]@())
            & curl.exe --fail --show-error --location --retry 5 --retry-all-errors --retry-delay 2 `
                --max-time 600 --continue-at - --progress-bar --output $archiveFile "$hubUrl$archiveDownload"
            if ($LASTEXITCODE -ne 0) { throw 'Gateway download failed.' }

            $verified = Invoke-GatewayNode $installReleaseScript @($manifestFile, $archiveFile, $root, 'verify')
            if ($verified -notmatch "^(hub-fleet-gateway-windows-[a-z0-9_]+\.exe)\t([0-9a-f]{64})$") {
                throw 'The Gateway release could not be verified and installed.'
            }
            $programName = $Matches[1]
            Write-Host "Verified the Gateway release $($Matches[2])."
            if (!$upgradingOnly) {
                $workingDirectory = Read-Host "Pi working directory [$HOME]"
                if (!$workingDirectory) { $workingDirectory = $HOME }
                if ($workingDirectory -notmatch '^(?:[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+)') { throw 'Working directory must be an absolute path.' }
                $workingDirectory = (Get-Item -LiteralPath $workingDirectory).FullName
                if (!(Test-Path -LiteralPath $workingDirectory -PathType Container)) { throw 'Working directory does not exist.' }
                # The enrollment token is one-time and password-class (spec 63). The
                # Hub embeds it in the served script when it can; otherwise it is
                # prompted. Empty reuses a saved device credential or joins auth-off.
                $enrollmentToken = ''
                if ($EnrollmentTokenBase64 -and $EnrollmentTokenBase64.Trim()) {
                    $candidate = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EnrollmentTokenBase64.Trim()))
                    if ($candidate -match '^[A-Za-z0-9_-]{43}$') {
                        $enrollmentToken = $candidate
                        Write-Host 'Using the enrollment token supplied by the Hub.'
                    }
                }
                if (!$enrollmentToken) { $enrollmentToken = Read-Host "Enrollment token for $hubUrl (empty reuses a valid device credential or joins an auth-off Hub)" }
                $configurePi = Read-Host 'Configure this Hub for local Pi? [y/N]'
                $piKey = ''
                if ($configurePi -match '^[yY]') { $piKey = Read-Host "Hub API key for $hubUrl (Pi model access only, not the enrollment token)" }
            }

            # Stop only after verification and prompts, before Windows replaces
            # the executable. If setup fails, try to restart the prior task.
            $resumePreviousTask = (Invoke-GatewayTask $stopTaskScript) -eq 'stopped'
            $null = Invoke-GatewayNode $installReleaseScript @($manifestFile, $archiveFile, $root, 'install')
            $program = Join-Path (Join-Path $root 'bin') $programName
            if (!(Test-Path -LiteralPath $program -PathType Leaf)) { throw "The installed Gateway program is missing: $program" }

            if (!$upgradingOnly) {
                Invoke-GatewayNode $writeConfigScript @((Join-Path $root 'config.json'), $workingDirectory) | Out-Null

                # Pairing happens before the task is registered: a Hub this Gateway
                # cannot enroll with leaves the installed files in place but never
                # registers a task that would retry a credential the Hub refused. The
                # one-time token rides stdin, never a command line (spec 63).
                $enrollmentToken | & $program enroll $hubUrl
                if ($LASTEXITCODE -ne 0) { throw "Gateway enrollment with $hubUrl failed (exit $LASTEXITCODE)." }
            }

            $null = Invoke-GatewayTask $registerTaskScript $program
            $resumePreviousTask = $false

            if (!$upgradingOnly -and $configurePi -match '^[yY]' -and $piKey) {
                # Local Pi provider setup is the installer's Node step: it imports the
                # models this key may use into the user's Pi configuration. A failure
                # is reported and does not undo enrollment or Gateway startup.
                try {
                    $piKey | & $node (Join-Path (Join-Path $root 'app') 'pi-provider.js') $hubUrl
                } catch { Write-Warning "Local Pi setup failed; continuing with Gateway startup: $($_.Exception.Message)" }
            }

            Write-Host "Gateway task started. Check this device's connection status in the Hub, or inspect $gatewayLog."
            Write-Host "Gateway commands: upgrade with & '$program' upgrade; uninstall by running the installed connect.ps1 with --uninstall."
        } finally {
            if ($resumePreviousTask) {
                try { $null = Invoke-GatewayTask $startTaskScript }
                catch { Write-Warning "Could not restart the previous Gateway task: $($_.Exception.Message)" }
            }
            if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
        }
    } finally { $env:Path = $originalPath }
} $HubFleetGatewayOriginBase64 $args $HubFleetGatewayEnrollmentTokenBase64
