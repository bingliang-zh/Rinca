# Parse the served connector without executing it, then exercise its task
# template helper without installing anything or touching Task Scheduler.
$ErrorActionPreference = 'Stop'
$repo = Join-Path $PSScriptRoot '../..'
$source = Get-Content -Raw -LiteralPath (Join-Path $repo 'hub-fleet-gateway/connect.ps1')
$prefix = @'
$HubFleetGatewayOriginBase64='aHR0cHM6Ly9odWIuZXhhbXBsZQ=='
$HubFleetGatewayEnrollmentTokenBase64='Zml4dHVyZQ=='
'@

function Get-ParsedScript([string]$Text) {
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($Text, [ref]$tokens, [ref]$errors)
    if ($errors.Count) {
        $messages = $errors | ForEach-Object { "Line $($_.Extent.StartLineNumber): $($_.Message)" }
        throw ($messages -join "`n")
    }
    return $ast
}

$ast = Get-ParsedScript ($prefix + "`n" + $source)

# Windows PowerShell 5.1 strips unescaped double quotes from native command
# arguments, so every inline `node -e` source must be double-quote free and
# structured Node steps must pipe their source to node via stdin.
foreach ($match in [regex]::Matches($source, "-e\s+'[^']*'")) {
    if ($match.Value.Contains('"')) { throw "Inline node -e source contains double quotes (Windows PowerShell strips them): $($match.Value)" }
}
if ($source -notmatch '\| & \$node - ') { throw 'Structured Node steps must pipe their source to node via stdin.' }
$invokeNode = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-GatewayNode'
}, $true)
if (!$invokeNode) { throw 'Missing Invoke-GatewayNode in the Windows connector.' }
. ([scriptblock]::Create($invokeNode.Extent.Text))
$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($nodeCommand) {
    $node = $nodeCommand.Source
    $jsonFile = Join-Path ([IO.Path]::GetTempPath()) ("gateway-manifest-" + [Guid]::NewGuid().ToString('N') + '.json')
    '{"archive":{"download":"/downloads/fleet-gateway/hub-fleet-gateway.tar.gz"}}' | Set-Content -LiteralPath $jsonFile
    try {
        $found = Invoke-GatewayNode 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8")).archive.download)' @($jsonFile)
        if ($found -cne '/downloads/fleet-gateway/hub-fleet-gateway.tar.gz') { throw 'Invoke-GatewayNode did not run the stdin source.' }
    } finally { Remove-Item -LiteralPath $jsonFile -Force }
}

$findApplication = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Find-GatewayApplication'
}, $true)
if (!$findApplication) { throw 'Missing first-match application lookup in the Windows connector.' }
& {
    . ([scriptblock]::Create($findApplication.Extent.Text))
    function Get-Command($Name, $CommandType, $ErrorAction) {
        [pscustomobject]@{ Source = "C:\runner\$Name" }, [pscustomobject]@{ Source = "C:\system\$Name" }
    }
    foreach ($name in @('node.exe', 'npm.cmd')) {
        $result = Find-GatewayApplication $name
        if ($result -cne "C:\runner\$name") { throw "Multiple PATH hits must pick the first $name, not concatenate paths." }
    }
}

# A bare `return` at the top level of the connector script block ends the
# whole installer there: one once printed only "False" on Windows. Every
# early exit must sit inside a control block.
$connector = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.ScriptBlockAst] -and $node.ParamBlock -and
        $node.ParamBlock.Parameters[0].Name.VariablePath.UserPath -eq 'OriginBase64'
}, $true)
if (!$connector) { throw 'Missing the Windows connector script block.' }
foreach ($statement in $connector.EndBlock.Statements) {
    if ($statement -is [System.Management.Automation.Language.ReturnStatementAst]) {
        throw "Top-level return at line $($statement.Extent.StartLineNumber) terminates the connector early."
    }
}

$helper = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-GatewayTask'
}, $true)
if (!$helper) { throw 'Missing Invoke-GatewayTask in the Windows connector.' }
. ([scriptblock]::Create($helper.Extent.Text))
function Invoke-GatewayPowerShell([string]$Script) { return $Script }

$taskName = 'Test & Gateway'
$root = "C:\Users\O'Neil & Co\Gateway"
$launcherFile = "$root\launcher.ps1"
$programPath = "$root\bin\hub-fleet-gateway.exe"
$registered = Invoke-GatewayTask @'
@('__TASK__', '__LAUNCHER__', '__PROGRAM__', '__ROOT__')
'@ $programPath
$null = Get-ParsedScript $registered
$values = & ([scriptblock]::Create($registered))
$expected = @($taskName, $launcherFile, $programPath, $root)
if ($values.Count -ne $expected.Count) { throw 'Gateway task template has the wrong argument count.' }
for ($index = 0; $index -lt $expected.Count; $index++) {
    if ($values[$index] -cne $expected[$index]) { throw "Incorrect quoting for Gateway task argument $index." }
}
foreach ($name in @('stopTaskScript', 'startTaskScript', 'removeTaskScript', 'registerTaskScript')) {
    $assignment = $ast.Find({ param($node)
        $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and
            $node.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and
            $node.Left.VariablePath.UserPath -eq $name
    }, $true)
    if (!$assignment) { throw "Missing Gateway task template: $name" }
    $template = $assignment.Right.Find({ param($node)
        $node -is [System.Management.Automation.Language.StringConstantExpressionAst]
    }, $true).Value
    if ($name -eq 'registerTaskScript') {
        $rendered = Invoke-GatewayTask $template $programPath
        if ($rendered -notmatch 'powershell\.exe' -or $rendered -notmatch ' -Execute \$shell ' -or $rendered -match 'wscript\.exe') {
            throw 'The task must launch hidden Windows PowerShell, not Windows Script Host.'
        }
        $launcherAssignment = (Get-ParsedScript $rendered).Find({ param($node)
            $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and
                $node.Left -is [System.Management.Automation.Language.VariableExpressionAst] -and
                $node.Left.VariablePath.UserPath -eq 'launcherLines'
        }, $true)
        $launcher = (& ([scriptblock]::Create($launcherAssignment.Right.Extent.Text))) -join "`n"
        $null = Get-ParsedScript $launcher
        if ($env:OS -eq 'Windows_NT') {
            $work = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
            $null = New-Item -ItemType Directory -Path $work
            try {
                $probe = Join-Path $work 'Gateway Probe.exe'
                Add-Type -TypeDefinition 'public static class LauncherProbe { public static int Main(string[] args) { return args.Length == 1 && args[0] == "run" ? 37 : 38; } }' -OutputAssembly $probe -OutputType ConsoleApplication
                $launcherPath = Join-Path $work 'launcher.ps1'
                Set-Content -LiteralPath $launcherPath -Value $launcher -Encoding Ascii
                $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
                & $windowsPowerShell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $launcherPath $probe
                if ($LASTEXITCODE -ne 37) { throw "Hidden launcher did not wait or propagate code 37 (got $LASTEXITCODE)." }
                # GitHub's PowerShell wrapper otherwise returns the expected probe code.
                $global:LASTEXITCODE = 0
            } finally { Remove-Item -LiteralPath $work -Recurse -Force }
        }
    } else {
        # Stop/start/remove do not supply an executable path.
        $rendered = Invoke-GatewayTask $template
    }
    if ($rendered -cmatch '__[A-Z]+__') { throw "Unresolved Gateway task template placeholder: $($Matches[0])" }
    $null = Get-ParsedScript $rendered
}

Write-Output "Windows Gateway connector parses and task substitutions pass (PowerShell $($PSVersionTable.PSVersion))."
