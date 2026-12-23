import { codexConfigProgram } from './codexConfigProgram';
import {
  CODEX_LOCAL_BASE_URL,
  CODEX_LOCAL_PROFILE,
  CODEX_PREVIEW_BASE_URL,
  CODEX_PREVIEW_PROFILE,
  CODEX_PROD_BASE_URL,
  CODEX_PROD_PROFILE,
  CODEX_TOKEN_FILE_NAME,
} from './codexSetup';

// The generated scripts and the manual setup page (web/app/src/manual/CodexPage.tsx)
// quote their values from ./codexSetup so docs and scripts can never drift.
interface CodexInstallerOptions {
  prodBaseUrl?: string;
  previewBaseUrl?: string;
  localBaseUrl?: string;
}

function installerConfig(options: CodexInstallerOptions): { prodBaseUrl: string; previewBaseUrl: string; localBaseUrl: string } {
  return {
    prodBaseUrl: options.prodBaseUrl ?? CODEX_PROD_BASE_URL,
    previewBaseUrl: options.previewBaseUrl ?? CODEX_PREVIEW_BASE_URL,
    localBaseUrl: options.localBaseUrl ?? (process.env.CODEX_LOCAL_BASE_URL?.trim() || CODEX_LOCAL_BASE_URL),
  };
}

export function getCodexShellInstaller(options: CodexInstallerOptions = {}): string {
  const config = installerConfig(options);
  return `#!/usr/bin/env sh
set -eu

CODEX_HOME="\${CODEX_HOME:-$HOME/.codex}"
TOKEN_FILE="$CODEX_HOME/${CODEX_TOKEN_FILE_NAME}"

if ! python3 -c 'import tomllib' >/dev/null 2>&1; then
  echo "Python 3.11+ with tomllib was not found on PATH. Add Python 3.11+ to PATH and rerun this installer (https://www.python.org/downloads/), then confirm with: python3 -c 'import tomllib'. No files were changed." >&2
  exit 1
fi
mkdir -p "$CODEX_HOME"
CONFIG_PROGRAM="$(mktemp)"
PROMPT_FD=0
if [ ! -t 0 ] && ( : </dev/tty ) 2>/dev/null; then
  exec 3<>/dev/tty
  PROMPT_FD=3
fi
KEY_ECHO_DISABLED=0
restore_installer_state() {
  if [ "$KEY_ECHO_DISABLED" = "1" ]; then
    stty echo <&"$PROMPT_FD" 2>/dev/null || true
  fi
  rm -f "$CONFIG_PROGRAM"
}
read_prompt() {
  if [ "$PROMPT_FD" = "3" ]; then
    IFS= read -r "$1" <&3
  else
    IFS= read -r "$1"
  fi
}
trap restore_installer_state EXIT
trap 'exit 1' HUP INT TERM
cat > "$CONFIG_PROGRAM" <<'CODEX_CONFIG_PY'
${codexConfigProgram('unix', config)}
CODEX_CONFIG_PY
python3 "$CONFIG_PROGRAM" check "$CODEX_HOME"

HAS_EXISTING_TOKEN=0
if [ -s "$TOKEN_FILE" ]; then
  HAS_EXISTING_TOKEN=1
  echo "Existing API key found at $TOKEN_FILE"
  echo "Press Enter without typing a new key to keep using it."
  printf "Your API key (optional): "
else
  printf "Your API key: "
fi
if [ "$PROMPT_FD" = "3" ]; then
  stty -echo <&3 2>/dev/null || true
  KEY_ECHO_DISABLED=1
fi
read_prompt API_KEY
if [ "$KEY_ECHO_DISABLED" = "1" ]; then
  stty echo <&3 2>/dev/null || true
  KEY_ECHO_DISABLED=0
fi
printf "\\n"

if [ -z "$API_KEY" ] && [ "$HAS_EXISTING_TOKEN" = "0" ]; then
  echo "API key is required." >&2
  exit 1
fi

umask 077
if [ -n "$API_KEY" ]; then
  printf "%s" "$API_KEY" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE" 2>/dev/null || true
  echo "API key saved to $TOKEN_FILE"
else
  API_KEY="$(cat "$TOKEN_FILE")"
  echo "Reusing existing API key from $TOKEN_FILE"
fi

echo "Search: Codex 0.162.0+ standalone live search_query only; page operations unavailable. Reinstall to update disabled profiles."

echo "Default Codex config:"
echo "  Shared providers are always registered. Existing settings are preserved and changed configs are backed up."
echo "  1. Use ${CODEX_PROD_PROFILE} as default"
echo "  2. Use ${CODEX_PREVIEW_PROFILE} as default"
echo "  3. Use ${CODEX_LOCAL_PROFILE} as default"
echo "  4. Do not change default"
printf "Choose [1-4]: "
read_prompt DEFAULT_CHOICE || DEFAULT_CHOICE=4
DEFAULT_PROFILE="unchanged"
DEFAULT_TARGET="unchanged"

python3 "$CONFIG_PROGRAM" apply "$CODEX_HOME" "$DEFAULT_CHOICE"
echo "Installed profiles: ${CODEX_PROD_PROFILE}, ${CODEX_PREVIEW_PROFILE}, ${CODEX_LOCAL_PROFILE}"

case "$DEFAULT_CHOICE" in
  1)
    DEFAULT_PROFILE="${CODEX_PROD_PROFILE}"
    DEFAULT_TARGET="production"
    ;;
  2)
    DEFAULT_PROFILE="${CODEX_PREVIEW_PROFILE}"
    DEFAULT_TARGET="preview self-host"
    ;;
  3)
    DEFAULT_PROFILE="${CODEX_LOCAL_PROFILE}"
    DEFAULT_TARGET="Matrix local self-host"
    ;;
  *)
    DEFAULT_PROFILE="unchanged"
    DEFAULT_TARGET="your existing default"
    ;;
esac

echo
echo "Shortcut commands:"
echo "  1. Install codex-bl, codex-bl-pre and codex-bl-local aliases in ~/.bashrc and/or ~/.zshrc"
echo "  2. Skip shortcut aliases"
printf "Choose [1-2] (default 1): "
read_prompt SHORTCUT_CHOICE || SHORTCUT_CHOICE=1
SHORTCUT_INSTALLED=0
if [ "$SHORTCUT_CHOICE" != "2" ]; then
  SHORTCUT_LINE='alias codex-bl="codex --no-daemon --profile ${CODEX_PROD_PROFILE} --yolo"'
  PREVIEW_SHORTCUT_LINE='alias codex-bl-pre="codex --no-daemon --profile ${CODEX_PREVIEW_PROFILE} --yolo"'
  LOCAL_SHORTCUT_LINE='alias codex-bl-local="codex --no-daemon --profile ${CODEX_LOCAL_PROFILE} --yolo"'
  for RC_FILE in "$HOME/.bashrc" "$HOME/.zshrc"; do
    if [ -f "$RC_FILE" ]; then
      if ! grep -Fqx "$SHORTCUT_LINE" "$RC_FILE"; then printf '%s\n' "$SHORTCUT_LINE" >> "$RC_FILE"; fi
      if ! grep -Fqx "$PREVIEW_SHORTCUT_LINE" "$RC_FILE"; then printf '%s\n' "$PREVIEW_SHORTCUT_LINE" >> "$RC_FILE"; fi
      if ! grep -Fqx "$LOCAL_SHORTCUT_LINE" "$RC_FILE"; then printf '%s\n' "$LOCAL_SHORTCUT_LINE" >> "$RC_FILE"; fi
      SHORTCUT_INSTALLED=1
    fi
  done
  if [ "$SHORTCUT_INSTALLED" = "0" ]; then
    printf '%s\n' "$SHORTCUT_LINE" "$PREVIEW_SHORTCUT_LINE" "$LOCAL_SHORTCUT_LINE" >> "$HOME/.zshrc"
    SHORTCUT_INSTALLED=1
  fi
fi

echo
echo "Installation complete."
if [ "$DEFAULT_PROFILE" = "unchanged" ]; then
  echo "Default selection unchanged. Shared provider registration was checked."
else
  echo "Default config now uses: $DEFAULT_PROFILE ($DEFAULT_TARGET)"
fi
echo
echo "How to use:"
echo "  codex                         # default config ($DEFAULT_TARGET)"
echo "  codex --no-daemon --profile ${CODEX_PROD_PROFILE}        # production"
echo "  codex --no-daemon --profile ${CODEX_PREVIEW_PROFILE}  # preview self-host"
echo "  codex --no-daemon --profile ${CODEX_LOCAL_PROFILE}   # Matrix local self-host"
if [ "$SHORTCUT_INSTALLED" = "1" ]; then
  echo "  codex-bl                      # production shortcut (--no-daemon --profile ${CODEX_PROD_PROFILE} --yolo)"
  echo "  codex-bl-pre                  # preview shortcut (--no-daemon --profile ${CODEX_PREVIEW_PROFILE} --yolo)"
  echo "  codex-bl-local                # Matrix local shortcut (--no-daemon --profile ${CODEX_LOCAL_PROFILE} --yolo)"
  echo "  Restart your shell or run: source ~/.bashrc (Bash) / source ~/.zshrc (Zsh)"
fi
`;
}

export function getCodexPowerShellInstaller(options: CodexInstallerOptions = {}): string {
  const config = installerConfig(options);
  return `$ErrorActionPreference = "Stop"

$CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME ".codex" }
$TokenFile = Join-Path $CodexHome "${CODEX_TOKEN_FILE_NAME}"

$PythonCommand = $null
$PythonPrefix = @()
# PATH-only probe: a fast check that stops before touching any file.
$ProbeErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
  foreach ($Candidate in @("py", "python3", "python")) {
    $Executable = Get-Command $Candidate -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $Executable) { continue }
    $Prefix = if ($Candidate -eq "py") { @("-3") } else { @() }
    & $Executable.Source @Prefix -c "import tomllib" 2>$null
    if ($LASTEXITCODE -eq 0) { $PythonCommand = $Executable.Source; $PythonPrefix = @($Prefix); break }
  }
} finally {
  $ErrorActionPreference = $ProbeErrorAction
}
if (-not $PythonCommand) {
  throw "Python 3.11+ with tomllib was not found on PATH. Add Python to PATH and rerun this installer: https://www.python.org/downloads/ (tick 'Add python.exe to PATH'), then confirm with: python -c 'import tomllib'. No files were changed."
}
New-Item -ItemType Directory -Force -Path $CodexHome | Out-Null
$ConfigProgram = @'
${codexConfigProgram('windows', config)}
'@
function Invoke-CodexConfig([string]$Mode, [string]$Choice = "4") {
  # Legacy native-argument passing drops empty strings; always pass a choice.
  if ([string]::IsNullOrWhiteSpace($Choice)) { $Choice = "4" }
  $ConfigProgram | & $PythonCommand @PythonPrefix - $Mode $CodexHome $Choice
  if ($LASTEXITCODE -ne 0) { throw "Codex configuration validation or update failed. See diagnostic above." }
}
Invoke-CodexConfig "check"

$HasExistingToken = (Test-Path -LiteralPath $TokenFile) -and ((Get-Item -LiteralPath $TokenFile).Length -gt 0)
if ($HasExistingToken) {
  Write-Host "Existing API key found at $TokenFile"
  Write-Host "Press Enter without typing a new key to keep using it."
  $KeyPrompt = "Your API key (optional)"
} else {
  $KeyPrompt = "Your API key"
}
$SecureKey = Read-Host $KeyPrompt -AsSecureString
$Bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureKey)
try {
  $ApiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($Bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr)
}

if ([string]::IsNullOrWhiteSpace($ApiKey) -and -not $HasExistingToken) {
  throw "API key is required."
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if (-not [string]::IsNullOrWhiteSpace($ApiKey)) {
  [IO.File]::WriteAllText($TokenFile, $ApiKey, $Utf8NoBom)
  Write-Host "API key saved to $TokenFile"
} else {
  $ApiKey = Get-Content -Raw -LiteralPath $TokenFile
  Write-Host "Reusing existing API key from $TokenFile"
}

Write-Host "Search: Codex 0.162.0+ standalone live search_query only; page operations unavailable. Reinstall to update disabled profiles."

Write-Host "Default Codex config:"
Write-Host "  Shared providers are always registered. Existing settings are preserved and changed configs are backed up."
Write-Host "  1. Use ${CODEX_PROD_PROFILE} as default"
Write-Host "  2. Use ${CODEX_PREVIEW_PROFILE} as default"
Write-Host "  3. Use ${CODEX_LOCAL_PROFILE} as default"
Write-Host "  4. Do not change default"
$DefaultChoice = Read-Host "Choose [1-4] (default 4)"
$DefaultProfile = "unchanged"
$DefaultTarget = "unchanged"

Invoke-CodexConfig "apply" $DefaultChoice
Write-Host "Installed profiles: ${CODEX_PROD_PROFILE}, ${CODEX_PREVIEW_PROFILE}, ${CODEX_LOCAL_PROFILE}"

if ($DefaultChoice -eq "1") {
  $DefaultProfile = "${CODEX_PROD_PROFILE}"
  $DefaultTarget = "production"
} elseif ($DefaultChoice -eq "2") {
  $DefaultProfile = "${CODEX_PREVIEW_PROFILE}"
  $DefaultTarget = "preview self-host"
} elseif ($DefaultChoice -eq "3") {
  $DefaultProfile = "${CODEX_LOCAL_PROFILE}"
  $DefaultTarget = "Matrix local self-host"
} else {
  $DefaultProfile = "unchanged"
  $DefaultTarget = "your existing default"
}

Write-Host ""
Write-Host "Shortcut commands:"
Write-Host "  1. Install codex-bl, codex-bl-pre and codex-bl-local aliases in the current PowerShell profile"
Write-Host "  2. Skip shortcut aliases"
$ShortcutChoice = Read-Host "Choose [1-2] (default 1)"
$ShortcutInstalled = $false
if ($ShortcutChoice -ne "2") {
  $PowerShellProfile = $PROFILE.CurrentUserCurrentHost
  $ProfileDirectory = Split-Path -Parent $PowerShellProfile
  if (-not (Test-Path -LiteralPath $ProfileDirectory)) {
    New-Item -ItemType Directory -Force -Path $ProfileDirectory | Out-Null
  }
  if (-not (Test-Path -LiteralPath $PowerShellProfile)) {
    New-Item -ItemType File -Force -Path $PowerShellProfile | Out-Null
  }
  $ShortcutLines = @(
    'function codex-bl { codex --no-daemon --profile ${CODEX_PROD_PROFILE} --yolo @args }',
    'function codex-bl-pre { codex --no-daemon --profile ${CODEX_PREVIEW_PROFILE} --yolo @args }',
    'function codex-bl-local { codex --no-daemon --profile ${CODEX_LOCAL_PROFILE} --yolo @args }'
  )
  [string]$ProfileContent = Get-Content -Raw -LiteralPath $PowerShellProfile
  foreach ($Line in $ShortcutLines) {
    if (-not $ProfileContent.Contains($Line)) {
      Add-Content -LiteralPath $PowerShellProfile -Value $Line
      $ProfileContent += [Environment]::NewLine + $Line
    }
  }
  $ShortcutInstalled = $true
}

Write-Host ""
Write-Host "Installation complete."
if ($DefaultProfile -eq "unchanged") {
  Write-Host "Default selection unchanged. Shared provider registration was checked."
} else {
  Write-Host "Default config now uses: $DefaultProfile ($DefaultTarget)"
}
Write-Host ""
Write-Host "How to use:"
Write-Host "  codex                         # default config ($DefaultTarget)"
Write-Host "  codex --no-daemon --profile ${CODEX_PROD_PROFILE}        # production"
Write-Host "  codex --no-daemon --profile ${CODEX_PREVIEW_PROFILE}  # preview self-host"
Write-Host "  codex --no-daemon --profile ${CODEX_LOCAL_PROFILE}   # Matrix local self-host"
if ($ShortcutInstalled) {
  Write-Host "  codex-bl                      # production shortcut (--no-daemon --profile ${CODEX_PROD_PROFILE} --yolo)"
  Write-Host "  codex-bl-pre                  # preview shortcut (--no-daemon --profile ${CODEX_PREVIEW_PROFILE} --yolo)"
  Write-Host "  codex-bl-local                # Matrix local shortcut (--no-daemon --profile ${CODEX_LOCAL_PROFILE} --yolo)"
  Write-Host "  Restart PowerShell or dot-source your PowerShell profile"
}
`;
}
