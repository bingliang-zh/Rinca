import {
  CLAUDE_CODE_API_TIMEOUT_MS,
  CLAUDE_CODE_DEFAULT_MODELS,
  CLAUDE_CODE_ROLE_DESCRIPTIONS,
  CLAUDE_CODE_SMOKE_OK,
  CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW,
  CLAUDE_MODEL_CONTEXT_WINDOWS,
  CLAUDE_MODEL_DISPLAY_NAMES,
  CLAUDE_PREVIEW_BASE_URL,
  CLAUDE_PROD_BASE_URL,
  claudeCapabilitiesForModel,
} from './claudeCodeSetup';

interface ClaudeCodeInstallerOptions {
  prodBaseUrl?: string;
  previewBaseUrl?: string;
  prodOpusModel?: string;
  prodHaikuModel?: string;
  prodCustomModel?: string;
  previewOpusModel?: string;
  previewHaikuModel?: string;
  previewCustomModel?: string;
}

function installerConfig(options: ClaudeCodeInstallerOptions): {
  prodBaseUrl: string;
  previewBaseUrl: string;
  prodOpusModel: string;
  prodHaikuModel: string;
  prodCustomModel: string;
  previewOpusModel: string;
  previewHaikuModel: string;
  previewCustomModel: string;
} {
  return {
    prodBaseUrl: options.prodBaseUrl ?? CLAUDE_PROD_BASE_URL,
    previewBaseUrl: options.previewBaseUrl ?? CLAUDE_PREVIEW_BASE_URL,
    prodOpusModel: options.prodOpusModel ?? CLAUDE_CODE_DEFAULT_MODELS.opus,
    prodHaikuModel: options.prodHaikuModel ?? CLAUDE_CODE_DEFAULT_MODELS.haiku,
    prodCustomModel: options.prodCustomModel ?? CLAUDE_CODE_DEFAULT_MODELS.custom,
    previewOpusModel: options.previewOpusModel ?? CLAUDE_CODE_DEFAULT_MODELS.opus,
    previewHaikuModel: options.previewHaikuModel ?? CLAUDE_CODE_DEFAULT_MODELS.haiku,
    previewCustomModel: options.previewCustomModel ?? CLAUDE_CODE_DEFAULT_MODELS.custom,
  };
}

// The per-model context window map and display names are inlined into the
// generated scripts so settings follow the model the user selects at install
// time (single source: claudeCodeSetup.ts).
function shellContextWindowFallbackLines(): string {
  return Object.entries(CLAUDE_MODEL_CONTEXT_WINDOWS)
    .map(([model, window]) => `    "${model}") printf '%s' "${window}" ;;`)
    .join('\n');
}

function shellDisplayNameFallbackLines(): string {
  return Object.entries(CLAUDE_MODEL_DISPLAY_NAMES)
    .map(([model, name]) => `    "${model}") printf '%s' "${name}" ;;`)
    .join('\n');
}

function powershellContextWindowEntries(): string {
  return Object.entries(CLAUDE_MODEL_CONTEXT_WINDOWS)
    .map(([model, window]) => `$ContextWindows['${model}'] = ${window}`)
    .join('\n');
}

function powershellDisplayNameEntries(): string {
  return Object.entries(CLAUDE_MODEL_DISPLAY_NAMES)
    .map(([model, name]) => `$DisplayNames['${model}'] = "${name}"`)
    .join('\n');
}

export function getClaudeCodeShellInstaller(options: ClaudeCodeInstallerOptions = {}): string {
  const config = installerConfig(options);
  const contextWindowsJson = JSON.stringify(CLAUDE_MODEL_CONTEXT_WINDOWS).replace(/'/g, "'\\''");
  return `#!/usr/bin/env sh
set -eu

PROD_BASE_URL="${config.prodBaseUrl}"
PREVIEW_BASE_URL="${config.previewBaseUrl}"
PROD_OPUS_MODEL="${config.prodOpusModel}"
PROD_HAIKU_MODEL="${config.prodHaikuModel}"
PROD_CUSTOM_MODEL="${config.prodCustomModel}"
PREVIEW_OPUS_MODEL="${config.previewOpusModel}"
PREVIEW_HAIKU_MODEL="${config.previewHaikuModel}"
PREVIEW_CUSTOM_MODEL="${config.previewCustomModel}"
CONTEXT_WINDOWS_JSON='${contextWindowsJson}'
CLAUDE_HOME="\${CLAUDE_HOME:-$HOME/.claude}"
SETTINGS_FILE="$CLAUDE_HOME/settings.json"

mkdir -p "$CLAUDE_HOME"

echo "Claude Code endpoint:"
echo "  1. Production (default) - $PROD_BASE_URL"
echo "  2. Preview - $PREVIEW_BASE_URL"
printf "Choose [1-2, default 1]: "
IFS= read -r ENDPOINT_CHOICE || ENDPOINT_CHOICE=1
case "$ENDPOINT_CHOICE" in
  2)
    HUB_BASE_URL="$PREVIEW_BASE_URL"
    HUB_TARGET="preview"
    FALLBACK_OPUS_MODEL="$PREVIEW_OPUS_MODEL"
    FALLBACK_HAIKU_MODEL="$PREVIEW_HAIKU_MODEL"
    FALLBACK_CUSTOM_MODEL="$PREVIEW_CUSTOM_MODEL"
    FALLBACK_OPUS_CAPABILITIES="${claudeCapabilitiesForModel(config.previewOpusModel)}"
    FALLBACK_HAIKU_CAPABILITIES="${claudeCapabilitiesForModel(config.previewHaikuModel)}"
    FALLBACK_CUSTOM_CAPABILITIES="${claudeCapabilitiesForModel(config.previewCustomModel)}"
    ;;
  *)
    HUB_BASE_URL="$PROD_BASE_URL"
    HUB_TARGET="production"
    FALLBACK_OPUS_MODEL="$PROD_OPUS_MODEL"
    FALLBACK_HAIKU_MODEL="$PROD_HAIKU_MODEL"
    FALLBACK_CUSTOM_MODEL="$PROD_CUSTOM_MODEL"
    FALLBACK_OPUS_CAPABILITIES="${claudeCapabilitiesForModel(config.prodOpusModel)}"
    FALLBACK_HAIKU_CAPABILITIES="${claudeCapabilitiesForModel(config.prodHaikuModel)}"
    FALLBACK_CUSTOM_CAPABILITIES="${claudeCapabilitiesForModel(config.prodCustomModel)}"
    ;;
esac
echo "Selected endpoint: $HUB_TARGET ($HUB_BASE_URL)"
echo

extract_existing_token() {
  if [ ! -f "$SETTINGS_FILE" ]; then
    return 0
  fi
  TOKEN="$(sed -n 's/.*"ANTHROPIC_AUTH_TOKEN"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$SETTINGS_FILE" | head -n 1)"
  if [ -n "$TOKEN" ]; then
    printf '%s' "$TOKEN"
    return 0
  fi
  sed -n 's/.*"ANTHROPIC_API_KEY"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$SETTINGS_FILE" | head -n 1
}

EXISTING_TOKEN="$(extract_existing_token || true)"
HAS_EXISTING_TOKEN=0
if [ -n "$EXISTING_TOKEN" ]; then
  HAS_EXISTING_TOKEN=1
  echo "Existing ai-proxy-hub API key found in $SETTINGS_FILE"
  echo "Press Enter without typing a new key to keep using it."
  printf "New ai-proxy-hub API key (optional): "
else
  printf "ai-proxy-hub API key: "
fi

if [ -t 0 ]; then
  stty -echo 2>/dev/null || true
fi
IFS= read -r API_KEY
if [ -t 0 ]; then
  stty echo 2>/dev/null || true
fi
printf "\\n"

if [ -z "$API_KEY" ] && [ "$HAS_EXISTING_TOKEN" = "0" ]; then
  echo "API key is required." >&2
  exit 1
fi

if [ -z "$API_KEY" ]; then
  API_KEY="$EXISTING_TOKEN"
  echo "Reusing existing API key from $SETTINGS_FILE"
else
  echo "Using newly entered API key."
fi

discover_model_metadata() {
  if [ "\${AI_PROXY_HUB_SKIP_MODEL_DISCOVERY:-}" = "1" ]; then
    return 0
  fi
  if ! command -v curl >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  MODELS_JSON="$(curl -fsS -H "Authorization: Bearer $API_KEY" "$HUB_BASE_URL/v1/models" 2>/dev/null || true)"
  if [ -z "$MODELS_JSON" ]; then
    return 0
  fi
  printf '%s' "$MODELS_JSON" | CONTEXT_WINDOWS_JSON="$CONTEXT_WINDOWS_JSON" python3 -c '
import json
import os
import sys

try:
    catalog = json.load(sys.stdin)
except Exception:
    sys.exit(0)

CONTEXT_WINDOWS = json.loads(os.environ.get("CONTEXT_WINDOWS_JSON") or "{}")
UNLISTED_CONTEXT_WINDOW = ${CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW}

def claude_capabilities(model):
    supports = ((model.get("capabilities") or {}).get("supports") or {})
    by_endpoint = supports.get("reasoning_effort_by_endpoint") or {}
    efforts = by_endpoint.get("/messages")
    if not isinstance(efforts, list) or not efforts:
        efforts = supports.get("reasoning_effort")
    if not isinstance(efforts, list) or not efforts:
        # Do not guess that an unknown model accepts max. The API catalog is
        # authoritative; this conservative value is only for older catalog
        # rows that predate endpoint-specific capability metadata.
        return "effort,xhigh_effort"
    efforts = {str(value) for value in efforts}
    capabilities = []
    if efforts.intersection({"low", "medium", "high"}):
        capabilities.append("effort")
    if "xhigh" in efforts:
        capabilities.append("xhigh_effort")
    if "max" in efforts:
        capabilities.append("max_effort")
    return ",".join(capabilities) or "effort,xhigh_effort"

def first_positive(values):
    for value in values:
        if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
            return int(value)
    return None

def row_context_window(row, model_id):
    # The deployment can declare its nominal context (a default that can
    # shrink the recommended window) and a hard cap (which can only shrink
    # it). Anything else keeps the recommended per-model window.
    caps = row.get("capabilities") or {}
    caps_limits = caps.get("limits") or {}
    limits = row.get("limits") or {}
    declared_default = first_positive([row.get("context_length"), row.get("context_window")])
    declared_cap = first_positive([
        caps_limits.get("max_context_window_tokens"),
        caps_limits.get("max_prompt_tokens"),
        limits.get("context"),
        row.get("max_model_len"),
    ])
    window = CONTEXT_WINDOWS.get(model_id, UNLISTED_CONTEXT_WINDOW)
    if declared_default is not None and declared_default < window:
        window = declared_default
    if declared_cap is not None:
        window = min(window, declared_cap)
    return window

models = []
seen = set()
for model in catalog.get("data", []):
    model_id = model.get("id")
    if not isinstance(model_id, str) or not model_id:
        continue
    supported = False
    for endpoint in model.get("supported_endpoints", []):
        if isinstance(endpoint, dict):
            if endpoint.get("path") == "/messages" and endpoint.get("protocol") == "anthropic-messages":
                supported = True
        elif endpoint in ("/messages", "/v1/messages"):
            supported = True
    if supported and model_id not in seen:
        models.append({"id": model_id, "capabilities": claude_capabilities(model), "context_window": row_context_window(model, model_id)})
        seen.add(model_id)
print(json.dumps(models, separators=(",", ":")))
'
}

DISCOVERED_MODEL_METADATA="$(discover_model_metadata || true)"
if [ -n "$DISCOVERED_MODEL_METADATA" ]; then
  DISCOVERED_MODELS="$(printf '%s' "$DISCOVERED_MODEL_METADATA" | python3 -c '
import json
import sys
try:
    for model in json.load(sys.stdin):
        print(model["id"])
except Exception:
    pass
')"
else
  DISCOVERED_MODELS=""
fi

model_capabilities() {
  if [ -z "$DISCOVERED_MODEL_METADATA" ] || ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi
  printf '%s' "$DISCOVERED_MODEL_METADATA" | python3 -c '
import json
import sys
model_id = sys.argv[1]
try:
    for model in json.load(sys.stdin):
        if model.get("id") == model_id:
            print(model.get("capabilities") or "")
            break
except Exception:
    pass
' "$1"
}

model_context_window() {
  if [ -z "$DISCOVERED_MODEL_METADATA" ] || ! command -v python3 >/dev/null 2>&1; then
    return 1
  fi
  printf '%s' "$DISCOVERED_MODEL_METADATA" | python3 -c '
import json
import sys
model_id = sys.argv[1]
try:
    for model in json.load(sys.stdin):
        if model.get("id") == model_id:
            window = model.get("context_window")
            if isinstance(window, (int, float)) and window > 0:
                print(int(window))
            break
except Exception:
    pass
' "$1"
}

fallback_model_capabilities() {
  case "$1" in
    "$FALLBACK_OPUS_MODEL") printf '%s' "$FALLBACK_OPUS_CAPABILITIES" ;;
    "$FALLBACK_HAIKU_MODEL") printf '%s' "$FALLBACK_HAIKU_CAPABILITIES" ;;
    "$FALLBACK_CUSTOM_MODEL") printf '%s' "$FALLBACK_CUSTOM_CAPABILITIES" ;;
    *) printf '%s' 'effort,xhigh_effort' ;;
  esac
}

fallback_model_context_window() {
  case "$1" in
${shellContextWindowFallbackLines()}
    *) printf '%s' "${CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW}" ;;
  esac
}

claude_display_name() {
  case "$1" in
${shellDisplayNameFallbackLines()}
    *) printf '%s' "$1" ;;
  esac
}

DISCOVERED_OPUS_MODEL="$(printf '%s\\n' "$DISCOVERED_MODELS" | awk 'tolower($0) ~ /deepseek/ { print; exit }')"
if [ -z "$DISCOVERED_OPUS_MODEL" ]; then
  DISCOVERED_OPUS_MODEL="$(printf '%s\\n' "$DISCOVERED_MODELS" | sed -n '1p')"
fi
DISCOVERED_HAIKU_MODEL="$(printf '%s\\n' "$DISCOVERED_MODELS" | awk 'tolower($0) ~ /deepseek/ { print; exit }')"
if [ -z "$DISCOVERED_HAIKU_MODEL" ]; then
  DISCOVERED_HAIKU_MODEL="$DISCOVERED_OPUS_MODEL"
fi
DISCOVERED_CUSTOM_MODEL="$(printf '%s\\n' "$DISCOVERED_MODELS" | awk 'tolower($0) ~ /qwen/ { print; exit }')"
if [ -z "$DISCOVERED_CUSTOM_MODEL" ]; then
  DISCOVERED_CUSTOM_MODEL="$(printf '%s\\n' "$DISCOVERED_MODELS" | sed -n '2p')"
fi
if [ -n "$DISCOVERED_OPUS_MODEL" ]; then
  OPUS_MODEL="$DISCOVERED_OPUS_MODEL"
  HAIKU_MODEL="$DISCOVERED_HAIKU_MODEL"
  CUSTOM_MODEL="$DISCOVERED_CUSTOM_MODEL"
  [ -n "$CUSTOM_MODEL" ] || CUSTOM_MODEL="$OPUS_MODEL"
  OPUS_CAPABILITIES="$(model_capabilities "$OPUS_MODEL" || true)"
  HAIKU_CAPABILITIES="$(model_capabilities "$HAIKU_MODEL" || true)"
  CUSTOM_CAPABILITIES="$(model_capabilities "$CUSTOM_MODEL" || true)"
  [ -n "$OPUS_CAPABILITIES" ] || OPUS_CAPABILITIES='effort,xhigh_effort'
  [ -n "$HAIKU_CAPABILITIES" ] || HAIKU_CAPABILITIES='effort,xhigh_effort'
  [ -n "$CUSTOM_CAPABILITIES" ] || CUSTOM_CAPABILITIES="$OPUS_CAPABILITIES"
  echo "Default Opus model discovered from $HUB_BASE_URL/v1/models: $OPUS_MODEL"
  echo "Default Haiku model discovered from $HUB_BASE_URL/v1/models: $HAIKU_MODEL"
  echo "Custom model option discovered from $HUB_BASE_URL/v1/models: $CUSTOM_MODEL"
else
  OPUS_MODEL="$FALLBACK_OPUS_MODEL"
  HAIKU_MODEL="$FALLBACK_HAIKU_MODEL"
  CUSTOM_MODEL="$FALLBACK_CUSTOM_MODEL"
  OPUS_CAPABILITIES="$FALLBACK_OPUS_CAPABILITIES"
  HAIKU_CAPABILITIES="$FALLBACK_HAIKU_CAPABILITIES"
  CUSTOM_CAPABILITIES="$FALLBACK_CUSTOM_CAPABILITIES"
  echo "Could not discover allowed Claude Code models; using fallback defaults: Opus=$OPUS_MODEL, Haiku=$HAIKU_MODEL, Custom=$CUSTOM_MODEL"
fi
printf "Claude Code primary model [$OPUS_MODEL]: "
IFS= read -r MODEL_CHOICE || MODEL_CHOICE=
if [ -n "$MODEL_CHOICE" ]; then
  OPUS_MODEL="$MODEL_CHOICE"
  OPUS_CAPABILITIES="$(model_capabilities "$OPUS_MODEL" || true)"
  [ -n "$OPUS_CAPABILITIES" ] || OPUS_CAPABILITIES="$(fallback_model_capabilities "$OPUS_MODEL")"
fi
OPUS_CONTEXT_WINDOW="$(model_context_window "$OPUS_MODEL" || true)"
if [ -z "$OPUS_CONTEXT_WINDOW" ]; then
  OPUS_CONTEXT_WINDOW="$(fallback_model_context_window "$OPUS_MODEL")"
fi
echo "Selected Opus model: $OPUS_MODEL"
echo "Context window: $OPUS_CONTEXT_WINDOW"
echo

json_escape() {
  printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'
}

ESCAPED_BASE_URL="$(json_escape "$HUB_BASE_URL")"
ESCAPED_API_KEY="$(json_escape "$API_KEY")"
ESCAPED_OPUS_MODEL="$(json_escape "$OPUS_MODEL")"
ESCAPED_HAIKU_MODEL="$(json_escape "$HAIKU_MODEL")"
ESCAPED_CUSTOM_MODEL="$(json_escape "$CUSTOM_MODEL")"
ESCAPED_OPUS_CAPABILITIES="$(json_escape "$OPUS_CAPABILITIES")"
ESCAPED_HAIKU_CAPABILITIES="$(json_escape "$HAIKU_CAPABILITIES")"
ESCAPED_CUSTOM_CAPABILITIES="$(json_escape "$CUSTOM_CAPABILITIES")"

if command -v python3 >/dev/null 2>&1; then
  AVAILABLE_MODELS_JSON="$(printf '%s\\n%s\\n%s\\n%s' "$OPUS_MODEL" "$HAIKU_MODEL" "$CUSTOM_MODEL" "$DISCOVERED_MODELS" | python3 -c '
import json
import sys

models = []
for line in sys.stdin:
    model = line.strip()
    if model and model not in models:
        models.append(model)
print(json.dumps(models, separators=(",", ":")))
')"
else
  AVAILABLE_MODELS_JSON="[\"$ESCAPED_OPUS_MODEL\",\"$ESCAPED_HAIKU_MODEL\",\"$ESCAPED_CUSTOM_MODEL\"]"
fi

BACKUP_PATH=""
if [ -f "$SETTINGS_FILE" ]; then
  TS="$(date +%Y%m%d-%H%M%S)"
  BACKUP_PATH="$CLAUDE_HOME/settings.json.backup.$TS"
  cp "$SETTINGS_FILE" "$BACKUP_PATH"
  echo "Backed up existing Claude Code settings to $BACKUP_PATH"
fi

umask 077
cat > "$SETTINGS_FILE" <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "$ESCAPED_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN": "$ESCAPED_API_KEY",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "$ESCAPED_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME": "$(claude_display_name "$OPUS_MODEL") (Primary)",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION": "${CLAUDE_CODE_ROLE_DESCRIPTIONS.opus}",
    "ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES": "$ESCAPED_OPUS_CAPABILITIES",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "$ESCAPED_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME": "$(claude_display_name "$HAIKU_MODEL") (Background)",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION": "${CLAUDE_CODE_ROLE_DESCRIPTIONS.haiku}",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES": "$ESCAPED_HAIKU_CAPABILITIES",
    "ANTHROPIC_CUSTOM_MODEL_OPTION": "$ESCAPED_CUSTOM_MODEL",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME": "$(claude_display_name "$CUSTOM_MODEL")",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION": "${CLAUDE_CODE_ROLE_DESCRIPTIONS.custom}",
    "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES": "$ESCAPED_CUSTOM_CAPABILITIES",
    "CLAUDE_CODE_SUBAGENT_MODEL": "$ESCAPED_HAIKU_MODEL",
    "API_TIMEOUT_MS": "${CLAUDE_CODE_API_TIMEOUT_MS}",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS": "$OPUS_CONTEXT_WINDOW"
  },
  "model": "opus",
  "availableModels": $AVAILABLE_MODELS_JSON
}
EOF
chmod 600 "$SETTINGS_FILE" 2>/dev/null || true

echo
echo "Claude Code setup complete."
if [ -n "$BACKUP_PATH" ]; then
  echo "Settings backup: $BACKUP_PATH"
fi
echo "Settings file: $SETTINGS_FILE"
echo "Endpoint: $HUB_TARGET ($HUB_BASE_URL)"
echo "Opus model: $OPUS_MODEL"
echo "Haiku model: $HAIKU_MODEL"
echo "Custom model: $CUSTOM_MODEL"
echo
echo "How to use:"
echo "  claude auth status --text     # verify base URL and API key source"
echo "  claude                        # start Claude Code with ai-proxy-hub"
echo "  claude -p \\"Reply exactly: ${CLAUDE_CODE_SMOKE_OK}\\" --model $OPUS_MODEL --effort medium --max-turns 1 --output-format json"
`;
}

export function getClaudeCodePowerShellInstaller(options: ClaudeCodeInstallerOptions = {}): string {
  const config = installerConfig(options);
  return `$ErrorActionPreference = "Stop"

$ProdBaseUrl = "${config.prodBaseUrl}"
$PreviewBaseUrl = "${config.previewBaseUrl}"
$ProdOpusModel = "${config.prodOpusModel}"
$ProdHaikuModel = "${config.prodHaikuModel}"
$ProdCustomModel = "${config.prodCustomModel}"
$PreviewOpusModel = "${config.previewOpusModel}"
$PreviewHaikuModel = "${config.previewHaikuModel}"
$PreviewCustomModel = "${config.previewCustomModel}"
$ClaudeHome = if ($env:CLAUDE_HOME) { $env:CLAUDE_HOME } else { Join-Path $HOME ".claude" }
$SettingsFile = Join-Path $ClaudeHome "settings.json"

New-Item -ItemType Directory -Force -Path $ClaudeHome | Out-Null

$ContextWindows = @{}
${powershellContextWindowEntries()}
$UnlistedContextWindow = ${CLAUDE_CODE_UNLISTED_MODEL_CONTEXT_WINDOW}
$DisplayNames = @{}
${powershellDisplayNameEntries()}

function Get-ModelDisplayName {
  param([string]$ModelId)
  if ($DisplayNames.ContainsKey($ModelId)) { return [string]$DisplayNames[$ModelId] }
  return $ModelId
}

Write-Host "Claude Code endpoint:"
Write-Host "  1. Production (default) - $ProdBaseUrl"
Write-Host "  2. Preview - $PreviewBaseUrl"
$EndpointChoice = Read-Host "Choose [1-2, default 1]"
if ($EndpointChoice -eq "2") {
  $HubBaseUrl = $PreviewBaseUrl
  $HubTarget = "preview"
  $FallbackOpusModel = $PreviewOpusModel
  $FallbackHaikuModel = $PreviewHaikuModel
  $FallbackCustomModel = $PreviewCustomModel
  $FallbackOpusCapabilities = "${claudeCapabilitiesForModel(config.previewOpusModel)}"
  $FallbackHaikuCapabilities = "${claudeCapabilitiesForModel(config.previewHaikuModel)}"
  $FallbackCustomCapabilities = "${claudeCapabilitiesForModel(config.previewCustomModel)}"
} else {
  $HubBaseUrl = $ProdBaseUrl
  $HubTarget = "production"
  $FallbackOpusModel = $ProdOpusModel
  $FallbackHaikuModel = $ProdHaikuModel
  $FallbackCustomModel = $ProdCustomModel
  $FallbackOpusCapabilities = "${claudeCapabilitiesForModel(config.prodOpusModel)}"
  $FallbackHaikuCapabilities = "${claudeCapabilitiesForModel(config.prodHaikuModel)}"
  $FallbackCustomCapabilities = "${claudeCapabilitiesForModel(config.prodCustomModel)}"
}
Write-Host "Selected endpoint: $HubTarget ($HubBaseUrl)"
Write-Host ""

$ExistingToken = ""
if (Test-Path $SettingsFile) {
  try {
    $ExistingSettings = Get-Content -Raw $SettingsFile | ConvertFrom-Json
    if ($ExistingSettings.env -and $ExistingSettings.env.ANTHROPIC_AUTH_TOKEN) {
      $ExistingToken = [string]$ExistingSettings.env.ANTHROPIC_AUTH_TOKEN
    } elseif ($ExistingSettings.env -and $ExistingSettings.env.ANTHROPIC_API_KEY) {
      $ExistingToken = [string]$ExistingSettings.env.ANTHROPIC_API_KEY
    }
  } catch {
    $ExistingToken = ""
  }
}

$HasExistingToken = -not [string]::IsNullOrWhiteSpace($ExistingToken)
if ($HasExistingToken) {
  Write-Host "Existing ai-proxy-hub API key found in $SettingsFile"
  Write-Host "Press Enter without typing a new key to keep using it."
  $KeyPrompt = "New ai-proxy-hub API key (optional)"
} else {
  $KeyPrompt = "ai-proxy-hub API key"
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

if ([string]::IsNullOrWhiteSpace($ApiKey)) {
  $ApiKey = $ExistingToken
  Write-Host "Reusing existing API key from $SettingsFile"
} else {
  Write-Host "Using newly entered API key."
}

function Get-ClaudeCapabilitiesFromEfforts {
  param([object[]]$Efforts)
  $Values = @($Efforts | ForEach-Object { [string]$_ })
  $Capabilities = @()
  if ($Values | Where-Object { $_ -in @("low", "medium", "high") }) {
    $Capabilities += "effort"
  }
  if ($Values -contains "xhigh") {
    $Capabilities += "xhigh_effort"
  }
  if ($Values -contains "max") {
    $Capabilities += "max_effort"
  }
  if ($Capabilities.Count -eq 0) {
    return "effort,xhigh_effort"
  }
  return ($Capabilities -join ",")
}

function Get-FirstPositiveValue {
  param($Values)
  foreach ($Candidate in $Values) {
    if (($null -ne $Candidate) -and ($Candidate -is [System.ValueType]) -and ([double]$Candidate -gt 0)) {
      return [long][double]$Candidate
    }
  }
  return $null
}

function Get-RowContextWindow {
  param($SourceModel)
  # The deployment can declare its nominal context (a default that can shrink
  # the recommended window) and a hard cap (which can only shrink it).
  $DefaultFields = @()
  $CapFields = @()
  if ($SourceModel.capabilities) {
    $CapsLimits = $SourceModel.capabilities.limits
    if ($CapsLimits) { $CapFields += @($CapsLimits.max_context_window_tokens, $CapsLimits.max_prompt_tokens) }
  }
  if ($SourceModel.limits) { $CapFields += @($SourceModel.limits.context) }
  $DefaultFields += @($SourceModel.context_length, $SourceModel.context_window)
  $CapFields += @($SourceModel.max_model_len)
  $RowDefault = Get-FirstPositiveValue -Values $DefaultFields
  $RowMax = Get-FirstPositiveValue -Values $CapFields
  $KnownWindow = if ($ContextWindows.ContainsKey([string]$SourceModel.id)) { [long]$ContextWindows[[string]$SourceModel.id] } else { [long]$UnlistedContextWindow }
  $Window = [long]$KnownWindow
  if (($null -ne $RowDefault) -and ($RowDefault -lt $Window)) { $Window = [long]$RowDefault }
  if ($null -ne $RowMax) { $Window = [Math]::Min($Window, [long]$RowMax) }
  return $Window
}

function Get-ClaudeCodeModels {
  param([string]$BaseUrl, [string]$Key)
  if ($env:AI_PROXY_HUB_SKIP_MODEL_DISCOVERY -eq "1") {
    return @()
  }
  try {
    $Catalog = Invoke-RestMethod -Method Get -Uri "$BaseUrl/v1/models" -Headers @{ Authorization = "Bearer $Key" } -ErrorAction Stop
    $Models = @()
    foreach ($Model in @($Catalog.data)) {
      if (-not $Model.id) { continue }
      $Supported = $false
      foreach ($Endpoint in @($Model.supported_endpoints)) {
        if ($Endpoint.path -eq "/messages" -and $Endpoint.protocol -eq "anthropic-messages") {
          $Supported = $true
        }
        if ($Endpoint -eq "/messages" -or $Endpoint -eq "/v1/messages") {
          $Supported = $true
        }
      }
      if ($Supported -and @($Models | ForEach-Object { $_.id }) -notcontains [string]$Model.id) {
        $Supports = $Model.capabilities.supports
        $Efforts = @()
        if ($Supports.reasoning_effort_by_endpoint) {
          $EndpointEfforts = $Supports.reasoning_effort_by_endpoint.PSObject.Properties['/messages']
          if ($EndpointEfforts -and $EndpointEfforts.Value) {
            $Efforts = @($EndpointEfforts.Value)
          }
        }
        if ($Efforts.Count -eq 0 -and $Supports.reasoning_effort) {
          $Efforts = @($Supports.reasoning_effort)
        }
        $Models += [pscustomobject]@{
          id = [string]$Model.id
          capabilities = Get-ClaudeCapabilitiesFromEfforts -Efforts $Efforts
          contextWindow = Get-RowContextWindow -SourceModel $Model
        }
      }
    }
    return $Models
  } catch {
    return @()
  }
}

$DiscoveredEntries = @(Get-ClaudeCodeModels -BaseUrl $HubBaseUrl -Key $ApiKey)
$DiscoveredModels = @($DiscoveredEntries | ForEach-Object { [string]$_.id })
if ($DiscoveredEntries.Count -gt 0) {
  $OpusEntry = $DiscoveredEntries | Where-Object { $_.id -match 'deepseek' } | Select-Object -First 1
  if (-not $OpusEntry) { $OpusEntry = $DiscoveredEntries[0] }
  $HaikuEntry = $DiscoveredEntries | Where-Object { $_.id -match 'deepseek' } | Select-Object -First 1
  if (-not $HaikuEntry) { $HaikuEntry = $OpusEntry }
  $CustomEntry = $DiscoveredEntries | Where-Object { $_.id -match 'qwen' } | Select-Object -First 1
  if (-not $CustomEntry) {
    $CustomEntry = if ($DiscoveredEntries.Count -gt 1) { $DiscoveredEntries[1] } else { $OpusEntry }
  }
  $OpusModel = [string]$OpusEntry.id
  $HaikuModel = [string]$HaikuEntry.id
  $CustomModel = [string]$CustomEntry.id
  $OpusCapabilities = [string]$OpusEntry.capabilities
  $HaikuCapabilities = [string]$HaikuEntry.capabilities
  $CustomCapabilities = [string]$CustomEntry.capabilities
  Write-Host "Default Opus model discovered from $HubBaseUrl/v1/models: $OpusModel"
  Write-Host "Default Haiku model discovered from $HubBaseUrl/v1/models: $HaikuModel"
  Write-Host "Custom model option discovered from $HubBaseUrl/v1/models: $CustomModel"
} else {
  $OpusModel = $FallbackOpusModel
  $HaikuModel = $FallbackHaikuModel
  $CustomModel = $FallbackCustomModel
  $OpusCapabilities = $FallbackOpusCapabilities
  $HaikuCapabilities = $FallbackHaikuCapabilities
  $CustomCapabilities = $FallbackCustomCapabilities
  Write-Host "Could not discover allowed Claude Code models; using fallback defaults: Opus=$OpusModel, Haiku=$HaikuModel, Custom=$CustomModel"
}
$ModelChoice = Read-Host "Claude Code primary model [$OpusModel]"
if ([string]::IsNullOrWhiteSpace($ModelChoice)) {
  $ModelChoice = $OpusModel
} else {
  $OpusModel = $ModelChoice
  $SelectedEntry = $DiscoveredEntries | Where-Object { $_.id -eq $OpusModel } | Select-Object -First 1
  if ($SelectedEntry) {
    $OpusCapabilities = [string]$SelectedEntry.capabilities
  } elseif ($OpusModel -eq $FallbackOpusModel) {
    $OpusCapabilities = $FallbackOpusCapabilities
  } elseif ($OpusModel -eq $FallbackHaikuModel) {
    $OpusCapabilities = $FallbackHaikuCapabilities
  } elseif ($OpusModel -eq $FallbackCustomModel) {
    $OpusCapabilities = $FallbackCustomCapabilities
  } else {
    $OpusCapabilities = "effort,xhigh_effort"
  }
}
$OpusContextEntry = $DiscoveredEntries | Where-Object { $_.id -eq $OpusModel } | Select-Object -First 1
if ($OpusContextEntry) {
  $OpusContextWindow = [long]$OpusContextEntry.contextWindow
} elseif ($ContextWindows.ContainsKey($OpusModel)) {
  $OpusContextWindow = [long]$ContextWindows[$OpusModel]
} else {
  $OpusContextWindow = [long]$UnlistedContextWindow
}
Write-Host "Selected Opus model: $OpusModel"
Write-Host "Context window: $OpusContextWindow"
Write-Host ""

$BackupPath = ""
if (Test-Path $SettingsFile) {
  $Ts = Get-Date -Format "yyyyMMdd-HHmmss"
  $BackupPath = Join-Path $ClaudeHome "settings.json.backup.$Ts"
  Copy-Item $SettingsFile $BackupPath
  Write-Host "Backed up existing Claude Code settings to $BackupPath"
}

$AvailableModels = @($OpusModel, $HaikuModel, $CustomModel) + @($DiscoveredModels) | Select-Object -Unique
$Settings = [ordered]@{
  env = [ordered]@{
    ANTHROPIC_BASE_URL = $HubBaseUrl
    ANTHROPIC_AUTH_TOKEN = $ApiKey
    ANTHROPIC_DEFAULT_OPUS_MODEL = $OpusModel
    ANTHROPIC_DEFAULT_OPUS_MODEL_NAME = "$(Get-ModelDisplayName -ModelId $OpusModel) (Primary)"
    ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION = "${CLAUDE_CODE_ROLE_DESCRIPTIONS.opus}"
    ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES = $OpusCapabilities
    ANTHROPIC_DEFAULT_HAIKU_MODEL = $HaikuModel
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = "$(Get-ModelDisplayName -ModelId $HaikuModel) (Background)"
    ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION = "${CLAUDE_CODE_ROLE_DESCRIPTIONS.haiku}"
    ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES = $HaikuCapabilities
    ANTHROPIC_CUSTOM_MODEL_OPTION = $CustomModel
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME = Get-ModelDisplayName -ModelId $CustomModel
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION = "${CLAUDE_CODE_ROLE_DESCRIPTIONS.custom}"
    ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES = $CustomCapabilities
    CLAUDE_CODE_SUBAGENT_MODEL = $HaikuModel
    API_TIMEOUT_MS = "${CLAUDE_CODE_API_TIMEOUT_MS}"
    CLAUDE_CODE_MAX_CONTEXT_TOKENS = [string]$OpusContextWindow
  }
  model = "opus"
  availableModels = $AvailableModels
}
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$Json = $Settings | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($SettingsFile, $Json + [Environment]::NewLine, $Utf8NoBom)

Write-Host ""
Write-Host "Claude Code setup complete."
if ($BackupPath) {
  Write-Host "Settings backup: $BackupPath"
}
Write-Host "Settings file: $SettingsFile"
Write-Host "Endpoint: $HubTarget ($HubBaseUrl)"
Write-Host "Opus model: $OpusModel"
Write-Host "Haiku model: $HaikuModel"
Write-Host "Custom model: $CustomModel"
Write-Host ""
Write-Host "How to use:"
Write-Host "  claude auth status --text     # verify base URL and API key source"
Write-Host "  claude                        # start Claude Code with ai-proxy-hub"
Write-Host "  claude -p \\"Reply exactly: ${CLAUDE_CODE_SMOKE_OK}\\" --model $OpusModel --effort medium --max-turns 1 --output-format json"
`;
}
