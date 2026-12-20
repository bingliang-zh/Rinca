#!/usr/bin/env bash
set -euo pipefail

IMAGE="${IMAGE:-ai-proxy-hub:latest}"
PORT="${PORT:-4012}"
KEY="${KEY:-}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$REPO_ROOT/server/data}"
TMP_DIR="$(mktemp -d)"
RUN_DATA_DIR=""
CID=""
CHAT_MODEL=""

cleanup() {
  if [ -n "$CID" ]; then
    docker rm -f "$CID" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

log() {
  printf '[regression] %s\n' "$*"
}

fail() {
  printf '[regression] FAIL: %s\n' "$*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

prepare_runtime_data() {
  if [ ! -f "$DATA_DIR/credentials.json" ]; then
    fail "missing $DATA_DIR/credentials.json; run setup first or pass DATA_DIR=/path/to/server/data"
  fi

  if [ -n "$KEY" ]; then
    RUN_DATA_DIR="$DATA_DIR"
    return 0
  fi

  require_cmd node
  RUN_DATA_DIR="$TMP_DIR/data"
  mkdir -p "$RUN_DATA_DIR"
  cp "$DATA_DIR/credentials.json" "$RUN_DATA_DIR/credentials.json"
  KEY="$(
    RUN_DATA_DIR="$RUN_DATA_DIR" node <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const key = 'cpx_' + crypto.randomBytes(32).toString('hex');
const now = Date.now();
const row = {
  id: crypto.randomUUID(),
  name: 'docker-regression',
  keyHash: crypto.createHash('sha256').update(key).digest('hex'),
  keyPrefix: key.slice(0, 8),
  createdAt: now,
  lastUsedAt: null,
  enabled: true,
};
fs.writeFileSync(path.join(process.env.RUN_DATA_DIR, 'api-keys.json'), JSON.stringify([row], null, 2), { mode: 0o600 });
process.stdout.write(key);
NODE
  )"
  log "generated temporary API key for SSE check"
}

wait_health() {
  local url="http://127.0.0.1:${PORT}/health"
  for _ in $(seq 1 60); do
    if curl -fsS --connect-timeout 1 --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  docker logs "$CID" >&2 || true
  fail "container did not become healthy at $url"
}

start_container() {
  prepare_runtime_data

  log "starting ${IMAGE} on 127.0.0.1:${PORT}"
  CID="$(
    docker run -d \
      -p "127.0.0.1:${PORT}:4000" \
      -e SESSION_SECRET=regression-session-secret-regression-session-secret \
      -e TRUST_PROXY= \
      -v "$RUN_DATA_DIR:/app/server/data" \
      "$IMAGE"
  )"
  wait_health
}

assert_model_catalog() {
  if [ -z "$KEY" ]; then
    log "skipping authenticated model catalog check; set KEY=cpx_... to enable it"
    return 0
  fi

  log "checking authenticated /api/v1/models catalog"
  local catalog_file
  catalog_file="$TMP_DIR/models.json"
  curl -fsS -H "Authorization: Bearer ${KEY}" "http://127.0.0.1:${PORT}/api/v1/models" > "$catalog_file"
  grep -q '"supported_endpoints"' "$catalog_file" || {
    cat "$catalog_file" >&2
    fail "/api/v1/models did not expose endpoint metadata"
  }
  grep -q '"provider":"copilot"' "$catalog_file" || {
    cat "$catalog_file" >&2
    fail "/api/v1/models did not include Copilot provider metadata"
  }

  CHAT_MODEL="$(
    MODELS_FILE="$catalog_file" node <<'NODE'
const fs = require('fs');

const catalog = JSON.parse(fs.readFileSync(process.env.MODELS_FILE, 'utf8'));
const models = Array.isArray(catalog.data) ? catalog.data : [];
const model = models.find((entry) => {
  if (entry.provider !== 'copilot') return false;
  if (!Array.isArray(entry.supported_endpoints)) return false;
  return entry.supported_endpoints.some((endpoint) => (
    endpoint?.path === '/chat/completions'
    && endpoint?.protocol === 'openai-chat-completions'
  ));
});

if (!model?.id) process.exit(2);
process.stdout.write(model.id);
NODE
  )" || {
    cat "$catalog_file" >&2
    fail "/api/v1/models did not include a usable Copilot chat model"
  }
  log "selected Copilot chat model: ${CHAT_MODEL}"
}

assert_extra_config() {
  if [ -z "$KEY" ]; then
    log "skipping authenticated /api/extra check; set KEY=cpx_... to enable it"
    return 0
  fi

  log "checking authenticated /api/extra media config"
  local unauth_status extra
  unauth_status="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/extra")"
  [ "$unauth_status" = "401" ] || fail "/api/extra without auth returned ${unauth_status}, expected 401"

  extra="$(curl -fsS -H "Authorization: Bearer ${KEY}" "http://127.0.0.1:${PORT}/api/extra")"
  printf '%s' "$extra" | grep -q '"image"' || {
    printf '%s\n' "$extra" >&2
    fail "/api/extra did not expose image config"
  }
}

assert_chat_completion() {
  if [ -z "$KEY" ]; then
    log "skipping authenticated chat completion check; set KEY=cpx_... to enable it"
    return 0
  fi

  if [ -z "$CHAT_MODEL" ]; then
    fail "missing selected Copilot chat model"
  fi

  log "checking /api/v1/chat/completions returns a Copilot completion"
  local body_file response_file
  body_file="$TMP_DIR/chat-body.json"
  response_file="$TMP_DIR/chat-response.json"
  BODY_FILE="$body_file" CHAT_MODEL="$CHAT_MODEL" node <<'NODE'
const fs = require('fs');

fs.writeFileSync(process.env.BODY_FILE, JSON.stringify({
  model: process.env.CHAT_MODEL,
  messages: [{ role: 'user', content: 'Reply with only: ok' }],
  max_completion_tokens: 8,
}));
NODE

  if ! curl -fsS --max-time 60 \
    -H "Authorization: Bearer ${KEY}" \
    -H "Content-Type: application/json" \
    --data-binary "@${body_file}" \
    "http://127.0.0.1:${PORT}/api/v1/chat/completions" \
    > "$response_file"; then
    cat "$response_file" >&2 || true
    fail "chat completions request failed"
  fi

  if ! RESPONSE_FILE="$response_file" node <<'NODE'
const fs = require('fs');

const response = JSON.parse(fs.readFileSync(process.env.RESPONSE_FILE, 'utf8'));
const content = response?.choices?.[0]?.message?.content;
if (!response?.id || !Array.isArray(response?.choices) || response.choices.length < 1) {
  process.exit(2);
}
if (typeof content !== 'string' && !Array.isArray(content)) {
  process.exit(3);
}
NODE
  then
    cat "$response_file" >&2
    fail "chat completions did not return completion JSON"
  fi
}

require_cmd docker
require_cmd curl
require_cmd node

start_container
assert_model_catalog
assert_extra_config
assert_chat_completion

log "passed"
