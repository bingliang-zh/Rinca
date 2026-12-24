# Drives the manual's documented Windows one-liner
#   powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '<hub>/downloads/codex/install.ps1' | iex"
# inside the client container. Only the interactive bits are simulated, the
# same way the pwsh unit harness does: prompts are served from a queue
# (a non-TTY pwsh Read-Host cannot read redirected stdin) and $PROFILE points
# inside the sandbox so nothing outside CODEX_HOME is touched. irm|iex, the
# python/tomllib probe, the embedded config program, the securestring token
# capture and the shortcut install all run for real.
param(
  [Parameter(Mandatory = $true)][string]$HubBase,
  [Parameter(Mandatory = $true)][string]$ApiKey,
  [string]$DefaultChoice = '1',
  [string]$ShortcutChoice = '1',
  [string]$CodexHome = (Join-Path ([IO.Path]::GetTempPath()) 'codex-home')
)
$ErrorActionPreference = 'Stop'
$env:CODEX_HOME = $CodexHome
$PROFILE = [pscustomobject]@{ CurrentUserCurrentHost = (Join-Path $CodexHome 'Documents/profile.ps1') }
$Answers = New-Object 'Collections.Generic.Queue[string]'
# The empty string cannot survive shell quoting reliably; tests send the
# sentinel to emulate just pressing Enter at the API-key prompt.
$Answers.Enqueue($(if ($ApiKey -eq '<enter>') { '' } else { $ApiKey }))
$Answers.Enqueue($DefaultChoice)
$Answers.Enqueue($ShortcutChoice)
function Read-Host {
  param([string]$Prompt, [switch]$AsSecureString)
  $Answer = $Answers.Dequeue()
  if ($AsSecureString) {
    $Secure = New-Object Security.SecureString
    foreach ($Character in $Answer.ToCharArray()) { $Secure.AppendChar($Character) }
    return $Secure
  }
  return $Answer
}
Invoke-RestMethod "$HubBase/downloads/codex/install.ps1" | Invoke-Expression
