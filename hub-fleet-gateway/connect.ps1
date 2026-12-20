& {
    param([string]$OriginBase64, [string[]]$InstallerArguments, [string]$EnrollmentTokenBase64)
    $ErrorActionPreference = 'Stop'
    # The Gateway program is not downloaded file by file: the Hub publishes one
    # manifest and one archive (hub-fleet-gateway/fleet-gateway-manifest.js) and the packaged
    # updater (gateway/upgrade.js) verifies and applies that layout. Everything
    # platform-specific stays in this script and is handed to the updater as
    # hooks: stop/start the scheduled task, install node_modules for the staged
    # tree, and pair the Hub. Windows service and launcher details live once in
    # gateway/service-install.js, which these hooks call.
    if (!$env:LOCALAPPDATA -or ![IO.Path]::IsPathRooted($env:LOCALAPPDATA) -or $env:OS -ne 'Windows_NT') { throw 'Native Windows is required.' }
    $root = Join-Path $env:LOCALAPPDATA 'HubFleetGateway'
    $setup = Join-Path $root 'app\setup.js'
    $node = (Get-Command node.exe -CommandType Application).Source
    & $node -e 'process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)'
    if ($LASTEXITCODE -ne 0) { throw 'Node.js 22 or newer is required to connect Gateway.' }
    $uninstall = $InstallerArguments.Count -eq 1 -and $InstallerArguments[0] -ceq '--uninstall'
    if ($InstallerArguments.Count -gt 0 -and !$uninstall) { throw 'Unsupported Gateway installer argument.' }
    $hubUrl = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($OriginBase64))

    if ($uninstall) {
        if (!(Test-Path -LiteralPath $root)) { throw 'Gateway is not installed.' }
        if (!(Test-Path -LiteralPath $setup -PathType Leaf)) { throw 'Gateway setup program is missing; inspect the Gateway directory.' }
        & $node (Join-Path $root 'app\service-install.js') remove $root
        & $node $setup uninstall
        if ($LASTEXITCODE -ne 0) { throw 'Gateway uninstallation did not complete.' }
        return
    }
    & $node -e 'process.exit(process.stdin.isTTY ? 0 : 1)'
    if ($LASTEXITCODE -ne 0) { throw 'An interactive PowerShell terminal is required.' }
    $npm = (Get-Command npm.cmd -CommandType Application).Source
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
            foreach ($value in @('S-1-5-18', 'S-1-5-19', 'S-1-5-32-544')) {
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

        # The updater that applies the Hub's published layout: the installed copy when
        # there is one. A fresh or half-installed Gateway fetches just this one
        # published tool file; `fetch` then downloads the manifest, archive and
        # matching tool set it names, and `update` re-runs itself from those copies —
        # so the code that applies a layout always matches the layout it applies and
        # this script never carries its own file list.
        $updater = Join-Path $root 'app\upgrade.js'
        if (!(Test-Path -LiteralPath $updater -PathType Leaf)) {
            $bootstrap = Join-Path $root '.bootstrap'
            if (Test-Path -LiteralPath $bootstrap) { Remove-Item -LiteralPath $bootstrap -Recurse -Force }
            $null = New-Item -Path $bootstrap -ItemType Directory
            $bootstrapUpdater = Join-Path $bootstrap 'upgrade.js'
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -MaximumRedirection 0 `
                -Uri "$hubUrl/downloads/fleet-gateway/upgrade.js" -OutFile $bootstrapUpdater
            $updater = $bootstrapUpdater
        }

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
        # Secrets reach the hooks through private files inside the hooks
        # directory — never a command line, never cmd %expansion%.
        $tokenFile = Join-Path (Join-Path $root '.hooks') 'enrollment-token'
        $piKeyFile = Join-Path (Join-Path $root '.hooks') 'pi-key'

        # Hook scripts run through cmd.exe; the values below are interpolated into
        # them, so quote-unsafe characters in a path are rejected rather than
        # re-quoted. The key travels in the environment, never on a command line.
        foreach ($path in @($node, $npm, $root, $prefix)) {
            if ($path -match '[&|<>^%]') { throw "This path cannot be used by the Gateway installer: $path" }
        }
        $hooks = Join-Path $root '.hooks'
        if (Test-Path -LiteralPath $hooks) { Remove-Item -LiteralPath $hooks -Recurse -Force }
        $null = New-Item -Path $hooks -ItemType Directory
        $serviceTool = Join-Path $root 'app\service-install.js'
        @(
            '@echo off',
            'setlocal',
            "if ""%1""==""stop"" (",
            "  if exist ""$serviceTool"" ""$node"" ""$serviceTool"" stop $root",
            '  exit /b 0',
            ')',
            "if ""%1""==""start"" (",
            "  ""$node"" ""$serviceTool"" install $root",
            '  if errorlevel 1 exit /b 1',
            "  ""$node"" ""$serviceTool"" start $root",
            '  exit /b 0',
            ')',
            "if ""%1""==""remove"" (",
            "  if exist ""$serviceTool"" ""$node"" ""$serviceTool"" remove $root",
            '  exit /b 0',
            ')',
            'exit /b 2'
        ) | Set-Content -LiteralPath (Join-Path $hooks 'service.cmd') -Encoding ASCII
        @(
            '@echo off',
            'setlocal',
            'set "STAGED=%~1"',
            'if not exist "%STAGED%\app\package.json" (',
            '  echo Staged Gateway tree is missing package.json. 1>&2',
            '  exit /b 1',
            ')',
            'pushd "%STAGED%\app"',
            "call ""$npm"" install --omit=dev --ignore-scripts --no-package-lock --cache ""$root\npm-cache""",
            'if errorlevel 1 ( popd & exit /b 1 )',
            "call ""$node"" -e ""require(process.cwd() + '/node_modules/node-pty')""",
            'if errorlevel 1 ( popd & echo This Windows architecture has no usable Gateway terminal runtime. 1>&2 & exit /b 1 )',
            'popd',
            'exit /b 0'
        ) | Set-Content -LiteralPath (Join-Path $hooks 'prepare.cmd') -Encoding ASCII
        @(
            '@echo off',
            'setlocal',
            'set "STAGED=%~1"',
            'if not exist "%STAGED%\app\setup.js" (',
            '  echo Staged Gateway tree is missing setup.js. 1>&2',
            '  exit /b 1',
            ')',
            "if not exist ""$tokenFile"" ( echo No enrollment token file. 1>&2 & exit /b 1 )",
            "type ""$tokenFile"" | ""$node"" ""%STAGED%\app\setup.js"" setup ""$hubUrl"" ""$workingDirectory""",
            'if errorlevel 1 exit /b 1',
            "if /I ""$configurePi""==""y"" if exist ""$piKeyFile"" (",
            "  type ""$piKeyFile"" | ""$node"" ""%STAGED%\app\pi-provider.js"" ""$hubUrl""",
            '  rem Local Pi setup is optional: a failure must not stop the Gateway.',
            ')',
            'exit /b 0'
        ) | Set-Content -LiteralPath (Join-Path $hooks 'pair.cmd') -Encoding ASCII

        [IO.File]::WriteAllText($tokenFile, $enrollmentToken)
        if ($piKey) { [IO.File]::WriteAllText($piKeyFile, $piKey) }
        try {
            & $node $updater fetch --hub "$hubUrl" "$root"
            if ($LASTEXITCODE -ne 0) { throw "Could not download the Gateway published by $hubUrl." }
            & $node $updater update --hub "$hubUrl" --service-hook (Join-Path $hooks 'service.cmd') `
                --prepare (Join-Path $hooks 'prepare.cmd') --pair-hook (Join-Path $hooks 'pair.cmd') --expect-connected "$root"
            $updateStatus = $LASTEXITCODE
        } finally {
            if (Test-Path -LiteralPath $hooks) { Remove-Item -LiteralPath $hooks -Recurse -Force }
            if (Test-Path -LiteralPath (Join-Path $root '.bootstrap')) { Remove-Item -LiteralPath (Join-Path $root '.bootstrap') -Recurse -Force }
        }
        if ($updateStatus -ne 0) { throw "Gateway update from $hubUrl failed (exit $updateStatus); inspect $root\gateway.log." }
        Write-Host "Gateway is running and connected to $hubUrl."
    } finally { $env:Path = $originalPath }
} $HubFleetGatewayOriginBase64 $args $HubFleetGatewayEnrollmentTokenBase64
