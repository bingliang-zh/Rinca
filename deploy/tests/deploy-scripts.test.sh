#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

assert_file_contains() {
  local file="$1"
  local expected="$2"
  if ! grep -Fq -- "$expected" "$file"; then
    echo "expected $file to contain: $expected" >&2
    echo "--- $file ---" >&2
    cat "$file" >&2
    exit 1
  fi
}

assert_file_not_contains() {
  local file="$1"
  local unexpected="$2"
  if grep -Fq -- "$unexpected" "$file"; then
    echo "expected $file not to contain: $unexpected" >&2
    echo "--- $file ---" >&2
    cat "$file" >&2
    exit 1
  fi
}

create_minimal_hub_db() {
  local db_path="$1"
  python3 - "$db_path" <<'PY'
import sqlite3
import sys

con = sqlite3.connect(sys.argv[1])
con.executescript(
    """
    CREATE TABLE api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE api_key_providers (
      api_key_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (api_key_id, provider_id)
    );
    CREATE TABLE sessions (
      sid TEXT PRIMARY KEY,
      expires INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE service_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE harness_devices (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      platform TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE requests (
      request_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      api_key_id TEXT,
      provider TEXT,
      public_path TEXT,
      upstream_path TEXT,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      reasoning_enabled INTEGER,
      reasoning_effort TEXT,
      status INTEGER,
      error TEXT,
      duration_ms INTEGER,
      stream INTEGER DEFAULT 0,
      metadata TEXT
    );
    """
)
con.commit()
con.close()
PY
}

test_headscale_compose_service() {
  local compose="$REPO_ROOT/docker-compose.yml"
  assert_file_contains "$compose" "  headscale:"

  # Extract the headscale YAML block up to the next top-level service key.
  local section
  section="$(awk '/^  headscale:/{f=1} f{print} f && /^  [A-Za-z0-9_-]+:/ && !/^  headscale:/{exit}' "$compose")"
  [ -n "$section" ] || { echo "could not extract headscale service block" >&2; exit 1; }
  local section_file="$TMP_ROOT/headscale-section"
  printf '%s\n' "$section" > "$section_file"

  # Profile-gated so instances without a Tailnet never start or stop it,
  # while one Compose project owns the full instance lifecycle.
  assert_file_contains "$section_file" 'profiles: ["headscale"]'
  assert_file_contains "$section_file" '${HEADSCALE_CONTAINER_NAME'
  assert_file_contains "$section_file" 'command: serve'
  assert_file_contains "$section_file" 'restart: unless-stopped'
  assert_file_contains "$section_file" 'user: "1000:1000"'
  assert_file_contains "$section_file" "no-new-privileges"
  assert_file_contains "$section_file" "cap_drop:"
  assert_file_contains "$section_file" "- ALL"
  # Config is read-only; persistent state stays in the instance checkout.
  assert_file_contains "$section_file" "./headscale/config:/etc/headscale:ro"
  assert_file_contains "$section_file" "./headscale/data:/var/lib/headscale"
  assert_file_contains "$section_file" "./headscale/run:/var/run/headscale"
  # Loopback-only published port by default (Caddy fronts the control origin).
  local port_line
  port_line="$(grep -E '^[[:space:]]*- ' <<<"$section" | grep ':8080"')"
  [[ "$port_line" == *'"${HEADSCALE_HOST_BIND:-127.0.0.1}'* ]] \
    || { echo "headscale host port must default to loopback bind: $port_line" >&2; exit 1; }

  # The Hub's optional dependency must be marked required:false so
  # profile-disabled instances validate and start without headscale.
  assert_file_contains "$compose" "required: false"

  # headscale state is local runtime data, never committed.
  assert_file_contains "$REPO_ROOT/.gitignore" "headscale/"

  # docker-compose config must validate with the profile off AND on.
  local tmp; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' RETURN
  cp "$compose" "$tmp/docker-compose.yml"; cp "$REPO_ROOT/.env.example" "$tmp/.env"
  docker compose --project-directory "$tmp" config --quiet
  COMPOSE_PROFILES=headscale docker compose --project-directory "$tmp" config --quiet
  COMPOSE_PROFILES=headscale docker compose --project-directory "$tmp" config --services | grep -qx headscale \
    || { echo "headscale missing from services with COMPOSE_PROFILES=headscale" >&2; exit 1; }
  if docker compose --project-directory "$tmp" config --services | grep -qx headscale; then
    echo "headscale must be absent with the profile disabled" >&2
    exit 1
  fi
}

test_migrate_data_chains_steps() {
  local dir="$TMP_ROOT/migrate"
  local data_dir="$dir/data"
  local migrations_dir="$dir/migrations"
  mkdir -p "$data_dir" "$migrations_dir"

  printf '20260702.2\n' > "$migrations_dir/VERSION"
  printf '20260702.0\n' > "$data_dir/DATA_VERSION"
  create_minimal_hub_db "$data_dir/hub.db"
  python3 - "$data_dir/hub.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute(
    "INSERT INTO harness_devices VALUES (?, ?, ?, ?, ?, ?)",
    ("device_1", "owner_1", "token_hash_1", "Rebecca", "Linux", 1),
)
con.commit()
con.close()
PY

  cat > "$migrations_dir/20260702.0-to-20260702.1.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo "$FROM_VERSION->$TO_VERSION" >> "$DATA_DIR/order.log"
SH

  cat > "$migrations_dir/20260702.1-to-20260702.2.sh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo "$FROM_VERSION->$TO_VERSION" >> "$DATA_DIR/order.log"
SH

  "$REPO_ROOT/deploy/scripts/migrate-data.sh" \
    --data-dir "$data_dir" \
    --from 20260702.0 \
    --to 20260702.2 \
    --migrations-dir "$migrations_dir"

  [[ "$(cat "$data_dir/DATA_VERSION")" == "20260702.2" ]]
  diff -u <(printf '20260702.0->20260702.1\n20260702.1->20260702.2\n') "$data_dir/order.log"
  python3 - "$data_dir/hub.db" <<'PY'
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
assert con.execute("SELECT id, token_hash FROM harness_devices").fetchall() == [
    ("device_1", "token_hash_1")
]
con.close()
PY
}

test_unversioned_migrates_legacy_storage() {
  local data_dir="$TMP_ROOT/unversioned-data"
  mkdir -p "$data_dir"

  cat > "$data_dir/api-keys.json" <<'JSON'
[
  {
    "id": "key_legacy",
    "name": "legacy",
    "keyHash": "hash_legacy",
    "keyPrefix": "cpx_legacy",
    "createdAt": 1000,
    "lastUsedAt": 2000,
    "enabled": false
  }
]
JSON

  python3 - "$data_dir/requests.db" <<'PY'
import sqlite3
import sys

con = sqlite3.connect(sys.argv[1])
con.execute(
    """
    CREATE TABLE requests (
      request_id TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      api_key_id TEXT,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      cost_usd REAL,
      status INTEGER,
      error TEXT,
      duration_ms INTEGER,
      stream INTEGER DEFAULT 0,
      metadata TEXT
    )
    """
)
con.execute(
    "INSERT INTO requests (request_id, timestamp, model, cost_usd) VALUES ('req_1', 123, 'm', 0.1)"
)
con.commit()
con.close()
PY

  "$REPO_ROOT/deploy/scripts/migrate-data.sh" \
    --data-dir "$data_dir" \
    --from unversioned \
    --to 20260702.0

  [[ "$(cat "$data_dir/DATA_VERSION")" == "20260702.0" ]]
  [[ -f "$data_dir/hub.db" ]]
  [[ ! -e "$data_dir/api-keys.json" ]]
  [[ ! -e "$data_dir/requests.db" ]]
  find "$data_dir" -maxdepth 1 -type f -name 'pre-hub-db-migration-*.tar.gz' | grep -q .

  python3 - "$data_dir/hub.db" <<'PY'
import sqlite3
import sys

con = sqlite3.connect(sys.argv[1])
tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
for table in ("api_keys", "api_key_providers", "requests", "sessions"):
    assert table in tables, table
request_columns = {row[1] for row in con.execute("PRAGMA table_info(requests)")}
assert "cost_usd" not in request_columns
for column in ("provider", "public_path", "upstream_path", "reasoning_enabled", "reasoning_effort"):
    assert column in request_columns, column
row = con.execute("SELECT id, enabled FROM api_keys WHERE id = 'key_legacy'").fetchone()
assert row == ("key_legacy", 0), row
provider = con.execute("SELECT provider_id FROM api_key_providers WHERE api_key_id = 'key_legacy'").fetchone()
assert provider == ("copilot",), provider
con.close()
PY
}

test_backup_and_restore_prod() {
  local service_root="$TMP_ROOT/backup"
  local prod="$service_root/ai-proxy-hub-prod"
  mkdir -p "$prod/server/data" "$prod/.runtime/hardware-control/tokens"
  printf 'original\n' > "$prod/server/data/value.txt"
  printf 'hw-topology\n' > "$prod/.runtime/hardware-control/config.json"
  printf 'hw-token\n' > "$prod/.runtime/hardware-control/tokens/rebecca.token"
  printf 'COMPOSE_PROJECT_NAME=ai-proxy-hub-prod\n' > "$prod/.env"
  printf 'services: {}\n' > "$prod/docker-compose.yml"

  local backup
  backup="$("$REPO_ROOT/deploy/scripts/backup-prod.sh" \
    --service-root "$service_root" \
    --prod-dir-name ai-proxy-hub-prod)"

  printf 'broken\n' > "$prod/server/data/value.txt"

  "$REPO_ROOT/deploy/scripts/restore-prod.sh" \
    --service-root "$service_root" \
    --prod-dir-name ai-proxy-hub-prod \
    --backup "$backup" \
    --skip-docker

  [[ "$(cat "$prod/server/data/value.txt")" == "original" ]]
  [[ "$(cat "$prod/.runtime/hardware-control/config.json")" == "hw-topology" ]]
  [[ "$(cat "$prod/.runtime/hardware-control/tokens/rebecca.token")" == "hw-token" ]]
  find "$service_root" -maxdepth 1 -type d -name 'ai-proxy-hub-prod.failed-*' | grep -q .
}

test_deploy_release_to_prod_keeps_preview() {
  local service_root="$TMP_ROOT/deploy-release"
  local source="$service_root/source"
  local prod="$service_root/ai-proxy-hub-prod"
  local preview="$service_root/ai-proxy-hub-preview"
  mkdir -p "$source" "$prod/server/data" "$preview/server/data"

  printf 'release-code\n' > "$source/release-marker.txt"
  printf 'services: {}\n' > "$source/docker-compose.yml"
  git -C "$source" init -q
  git -C "$source" add release-marker.txt docker-compose.yml
  git -C "$source" -c user.email=test@example.com -c user.name=test commit -q -m init
  git -C "$source" tag v9.9.9

  mkdir -p "$prod/.runtime/hardware-control/tokens"
  printf 'prod-topology\n' > "$prod/.runtime/hardware-control/config.json"
  printf 'prod-token\n' > "$prod/.runtime/hardware-control/tokens/rebecca.token"
  printf '20260702.0\n' > "$prod/server/data/DATA_VERSION"
  create_minimal_hub_db "$prod/server/data/hub.db"
  printf 'prod-data\n' > "$prod/server/data/value.txt"
  printf 'services: {}\n' > "$prod/docker-compose.yml"
  cat > "$prod/.env" <<'EOF'
COMPOSE_PROJECT_NAME=ai-proxy-hub-prod
COMPOSE_FILE=docker-compose.yml:docker-compose.searxng-bundle.yml:.agent-workspaces/compose.json
CONTAINER_NAME=ai-proxy-hub-prod
IMAGE_TAG=v1.0.0
HOST_PORT=4002
PUBLIC_DOMAIN=ai.example.invalid
SESSION_SECRET=prod-only-secret
PORT=4000
TRUST_PROXY=1
CHAT_MODELS=retired
COMFYUI_BASE_URL=https://old.invalid
COMFYUI_OPS_BASE_URL=https://old.invalid
COMFYUI_OPS_TOKEN=retired
FOUNDRY_IMAGE_DEPLOYMENT=retired
FOUNDRY_IMAGE_ENDPOINT=https://old.invalid
FOUNDRY_IMAGE_KEY=retired
H3_COMFYUI_BASE_URL=https://old.invalid
IMAGE_MODELS=retired
PI_AGENT_BASE_URL=https://old.invalid
PI_AGENT_DEFAULT_MODE_ENABLED=1
PI_AGENT_ENABLED=1
PI_AGENT_CONTAINER_NAME=ai-proxy-hub-pi-agent
PI_AGENT_INTERNAL_TOKEN=prod-pi-token
EOF

  printf 'preview-must-survive\n' > "$preview/marker.txt"
  python3 - "$preview/server/data/hub.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("CREATE TABLE service_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)")
db.executemany("INSERT INTO service_config VALUES (?, ?, ?)", [
    ("azureSpeechRegion", "eastus", 1),
    ("azureSpeechKey", "preview-speech-key", 1),
])
db.commit()
db.close()
PY

  # Exercise the legacy agent entrypoint too: it must delegate without
  # consuming preview, even when callers still pass the obsolete flags.
  "$REPO_ROOT/deploy/scripts/promote-preview-to-prod.sh" \
    --service-root "$service_root" \
    --prod-dir-name ai-proxy-hub-prod \
    --preview-dir-name ai-proxy-hub-preview \
    --repo-url "$source" \
    --release-tag v9.9.9 \
    --from 20260702.0 \
    --to 20260702.0 \
    --tts-source-data-dir "$preview/server/data" \
    --port-prod 4002 \
    --prod-container ai-proxy-hub-prod \
    --prod-domain ai.example.invalid \
    --skip-docker

  [[ -d "$prod" ]]
  [[ -d "$preview" ]]
  [[ "$(cat "$preview/marker.txt")" == "preview-must-survive" ]]
  [[ "$(cat "$prod/release-marker.txt")" == "release-code" ]]
  [[ "$(cat "$prod/server/data/value.txt")" == "prod-data" ]]
  [[ "$(cat "$prod/.runtime/hardware-control/config.json")" == "prod-topology" ]]
  [[ "$(cat "$prod/.runtime/hardware-control/tokens/rebecca.token")" == "prod-token" ]]
  assert_file_contains "$prod/.env" "COMPOSE_PROJECT_NAME=ai-proxy-hub-prod"
  assert_file_contains "$prod/.env" "CONTAINER_NAME=ai-proxy-hub-prod"
  assert_file_contains "$prod/.env" "IMAGE_TAG=v9.9.9"
  grep -Fxq 'COMPOSE_FILE=docker-compose.yml:docker-compose.searxng-bundle.yml' "$prod/.env"
  grep -Fq '.agent-workspaces/compose.json' "$service_root"/ai-proxy-hub-prod.failed-*/.env
  assert_file_contains "$prod/.env" "HOST_PORT=4002"
  assert_file_contains "$prod/.env" "PUBLIC_DOMAIN=ai.example.invalid"
  assert_file_contains "$prod/.env" "SESSION_SECRET=prod-only-secret"
  assert_file_contains "$prod/.env" "PORT=4000"
  assert_file_contains "$prod/.env" "TRUST_PROXY=1"
  assert_file_contains "$prod/.env" "PI_AGENT_CONTAINER_NAME=ai-proxy-hub-pi-agent"
  assert_file_contains "$prod/.env" "PI_AGENT_INTERNAL_TOKEN=prod-pi-token"
  for retired in CHAT_MODELS COMFYUI_BASE_URL COMFYUI_OPS_BASE_URL COMFYUI_OPS_TOKEN \
    FOUNDRY_IMAGE_DEPLOYMENT FOUNDRY_IMAGE_ENDPOINT FOUNDRY_IMAGE_KEY \
    H3_COMFYUI_BASE_URL IMAGE_MODELS PI_AGENT_BASE_URL \
    PI_AGENT_DEFAULT_MODE_ENABLED PI_AGENT_ENABLED; do
    if grep -q "^${retired}=" "$prod/.env"; then
      echo "retired production .env key was not removed: $retired" >&2
      exit 1
    fi
  done
  python3 - "$prod/server/data/hub.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
values = dict(db.execute("SELECT key, value FROM service_config"))
assert values["azureSpeechRegion"] == "eastus"
assert values["azureSpeechKey"] == "preview-speech-key"
db.close()
PY
  find "$service_root" -maxdepth 1 -type f -name 'ai-proxy-hub-prod-backup-*.tar.gz' | grep -q .
  find "$service_root" -maxdepth 1 -type d -name 'ai-proxy-hub-prod.failed-*' | grep -q .
}

test_comfyui_deployment_hardening() {
  local compose="$REPO_ROOT/deploy/comfyui/docker-compose.yml"
  local agent="$REPO_ROOT/deploy/comfyui-ops-agent/agent.py"

  assert_file_contains "$compose" "./data/custom_nodes:/opt/ComfyUI/custom_nodes:ro"
  assert_file_contains "$compose" "./data/python-overlay:/opt/ComfyUI/python_overlay:ro"
  assert_file_contains "$agent" '"docker", "run", "--rm"'
  assert_file_contains "$agent" '"--network", INSTALLER_NETWORK'
  if grep -Fq '"docker", "exec"' "$agent"; then
    echo "ComfyUI dependency installation must not run inside the network-blocked worker" >&2
    exit 1
  fi
  PYTHONPYCACHEPREFIX="$TMP_ROOT/pycache" python3 -m py_compile "$agent"
  PYTHONPYCACHEPREFIX="$TMP_ROOT/pycache" python3 "$REPO_ROOT/deploy/comfyui-ops-agent/agent_test.py"
}

test_rebecca_backup_assets() {
  bash -n "$REPO_ROOT/deploy/rebecca/backup-services-to-riko-space.sh"
  bash -n "$REPO_ROOT/deploy/rebecca/stage-rebecca-services-restore.sh"
  if grep -Fq -- '--ignore-failed-read' "$REPO_ROOT/deploy/rebecca/backup-services-to-riko-space.sh"; then
    echo "Rebecca backup must fail closed instead of publishing an incomplete archive" >&2
    exit 1
  fi
}

test_online_deployment_verification_script() {
  local script="$REPO_ROOT/deploy/scripts/verify-online-deployment.sh"
  bash -n "$script"
  assert_file_contains "$script" 'anonymous GET /admin/'
  assert_file_contains "$script" "Cookie:"
  assert_file_contains "$script" '?key=...'
  assert_file_contains "$script" 'expected 401 (TRUSTED_LAN_MODE must be disabled)'
  assert_file_contains "$REPO_ROOT/deploy/VERIFICATION.md" 'verify-online-deployment.sh'
  assert_file_contains "$REPO_ROOT/AGENTS.md" 'Merge and Production Deployment Order'
}

test_matrix_local_deployment_script() {
  local script="$REPO_ROOT/deploy/scripts/deploy-matrix-local.sh"
  [[ -x "$script" ]]
  assert_file_contains "$script" "SSH_TARGET=\"\${MATRIX_SSH_TARGET:-matrix}\""
  assert_file_contains "$script" "docker-compose.matrix.yml"
  assert_file_contains "$script" "docker compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml -f docker-compose.matrix.yml"
  assert_file_contains "$script" '"${compose[@]}" up -d --no-build --pull never'
  assert_file_not_contains "$script" '"${compose[@]}" build'
  assert_file_not_contains "$script" 'rsync -az --delete'
  assert_file_contains "$script" 'docker image load'
  assert_file_contains "$script" 'stage-preview-images.sh'
  assert_file_contains "$script" 'bash deploy/scripts/migrate-data.sh'
  assert_file_contains "$script" "verify-matrix-edge.cjs"
  assert_file_contains "$script" "configure-matrix-caddy.py"
  assert_file_contains "$script" 'matrix_backup_archive "$PWD" "$(docker inspect -f'
  assert_file_contains "$script" 'ai-proxy-hub-matrix-pi-agent)" "$backup/service.tar.gz"'
  assert_file_not_contains "$script" "--approve-gate1"
  assert_file_not_contains "$script" "--candidate-version"
}


test_pi_agent_compose_service() {
  local compose="$REPO_ROOT/docker-compose.yml"
  assert_file_contains "$compose" "  pi-agent:"

  # Extract the pi-agent YAML block up to the next top-level service key.
  local section
  section="$(awk '/^  pi-agent:/{f=1} f{print} f && /^  [A-Za-z0-9_-]+:/ && !/^  pi-agent:/{exit}' "$compose")"
  [ -n "$section" ] || { echo "could not extract pi-agent service block" >&2; exit 1; }
  local section_file="$TMP_ROOT/pi-agent-section"
  printf '%s\n' "$section" > "$section_file"

  assert_file_contains "$section_file" "dockerfile: deploy/pi-agent/Dockerfile"
  assert_file_contains "$section_file" "restart: unless-stopped"
  assert_file_contains "$section_file" '${PI_AGENT_CONTAINER_NAME'
  assert_file_contains "$section_file" "read_only: true"
  assert_file_contains "$section_file" "tmpfs:"
  assert_file_contains "$section_file" "no-new-privileges"
  assert_file_contains "$section_file" "cap_drop:"
  assert_file_contains "$section_file" "- ALL"
  assert_file_contains "$section_file" "healthcheck:"
  assert_file_contains "$section_file" "/health"

  # No host port, no persistent/source volume on the bridge service.
  if grep -Eq '^[[:space:]]*ports:' <<<"$section"; then
    echo "pi-agent must not publish host ports (private Compose network only)" >&2
    echo "$section" >&2
    exit 1
  fi
  if grep -Eq '^[[:space:]]*volumes:' <<<"$section"; then
    echo "pi-agent must not mount writable/source volumes" >&2
    echo "$section" >&2
    exit 1
  fi

  # Hub must not gate startup/restart on Pi health. Its only permitted
  # dependency is the optional profile-gated headscale control plane.
  local hub
  hub="$(awk '/^  ai-proxy-hub:/{f=1} f{print} f && /^  [A-Za-z0-9_-]+:/ && !/^  ai-proxy-hub:/{exit}' "$compose")"
  if grep -Eq '^[[:space:]]*depends_on:' <<<"$hub"; then
    local hub_deps
    hub_deps="$(awk '/depends_on:/{f=1;next} f && /^[[:space:]]{6}[A-Za-z0-9_-]+:/{print} f && /^[[:space:]]{0,4}[^[:space:]#]/{f=0}' <<<"$hub")"
    if [ "$hub_deps" != "      headscale:" ]; then
      echo "ai-proxy-hub depends_on may only list headscale (profile-gated), got: $hub_deps" >&2
      echo "$hub" >&2
      exit 1
    fi
  fi

  # Runtime env contract (docs/spec/01-runtime-auth-storage.md Pi variables).
  local env_example="$REPO_ROOT/.env.example"
  assert_file_not_contains "$env_example" "PI_AGENT_ENABLED"
  assert_file_not_contains "$env_example" "PI_AGENT_DEFAULT_MODE_ENABLED"
  assert_file_not_contains "$env_example" "PI_AGENT_BASE_URL"
  assert_file_contains "$env_example" "PI_AGENT_INTERNAL_TOKEN="
  assert_file_not_contains "$env_example" "PI_AGENT_PORT="
  assert_file_contains "$env_example" "PI_SEARXNG_BASE_URL="
  assert_file_not_contains "$env_example" "PI_AGENT_REQUEST_TIMEOUT_MS="
  assert_file_not_contains "$env_example" "PI_AGENT_MAX_CONCURRENT_TURNS="
  assert_file_not_contains "$env_example" "PI_AGENT_MAX_QUEUE="

  # Prod and Preview use distinct identity and never share a token.
  local prod_env="$REPO_ROOT/deploy/env/prod.env.example"
  local preview_env="$REPO_ROOT/deploy/env/preview.env.example"
  assert_file_contains "$prod_env" "PI_AGENT_CONTAINER_NAME=ai-proxy-hub-pi-agent"
  assert_file_not_contains "$prod_env" "PI_AGENT_ENABLED"
  assert_file_not_contains "$prod_env" "PI_AGENT_DEFAULT_MODE_ENABLED"
  assert_file_contains "$prod_env" "PI_AGENT_INTERNAL_TOKEN="
  assert_file_not_contains "$prod_env" "PI_AGENT_BASE_URL="
  assert_file_contains "$preview_env" "PI_AGENT_CONTAINER_NAME=ai-proxy-hub-preview-pi-agent"
  assert_file_not_contains "$preview_env" "PI_AGENT_ENABLED"
  assert_file_not_contains "$preview_env" "PI_AGENT_DEFAULT_MODE_ENABLED"
  assert_file_contains "$preview_env" "PI_AGENT_INTERNAL_TOKEN="

  # Bridge image/Dockerfile contract.
  local dockerfile="$REPO_ROOT/deploy/pi-agent/Dockerfile"
  assert_file_contains "$dockerfile" "USER node"
  assert_file_contains "$dockerfile" "HEALTHCHECK"
  assert_file_contains "$dockerfile" "EXPOSE 4317"
  assert_file_contains "$dockerfile" "--frozen-lockfile"

  # The Hub reads app metadata at runtime as the unprivileged node user.
  # Explicitly preserve readability after removing the recursive chown.
  assert_file_contains "$REPO_ROOT/Dockerfile" \
    "COPY --from=build --chmod=644 /app/app-metadata.json /app/app-metadata.json"

  local pi_env="$REPO_ROOT/deploy/pi-agent/.env.example"
  assert_file_contains "$pi_env" "PI_AGENT_INTERNAL_TOKEN="
  assert_file_contains "$pi_env" "PI_SEARXNG_BASE_URL="
}



# Workspace packages an image installs. pnpm derives the workspace root from
# pnpm-workspace.yaml, so a package whose manifest is not copied is silently
# absent from the workspace and the build then fails on its first reference.
# Each Dockerfile installs one subset on purpose: the Hub image never builds the
# Pi agent, and the Pi image never builds the Hub, so assert both subsets.
test_image_workspace_manifests() {
  local manifest
  for manifest in server shared/agent-contract proto web/app web/admin web/shared; do
    assert_file_contains "$REPO_ROOT/Dockerfile" "COPY $manifest/package.json"
  done
  assert_file_not_contains "$REPO_ROOT/Dockerfile" "COPY deploy/pi-agent/package.json"
  assert_file_contains "$REPO_ROOT/deploy/pi-agent/Dockerfile" \
    "COPY deploy/pi-agent/package.json"

  # A manifest alone only puts a package in the workspace. The contract package
  # is imported at runtime by the server and the bridge, so the production tree
  # that `pnpm deploy` prunes must contain its generated entries as well, or the
  # image ships an @hub/agent-contract with no code and every turn fails.
  assert_file_contains "$REPO_ROOT/Dockerfile" "COPY shared ./shared"
  assert_file_contains "$REPO_ROOT/deploy/pi-agent/Dockerfile" \
    "COPY shared/agent-contract ./shared/agent-contract"

  # The Pi image compiles in one stage and prunes production dependencies in a
  # sibling stage, so the contract code has to arrive in their shared ancestor.
  # Copying it only into the production stage builds a valid dependency tree and
  # then fails the compile stage, which is what an earlier revision did.
  local pi_dockerfile="$REPO_ROOT/deploy/pi-agent/Dockerfile"
  local content_line compile_line
  content_line="$(grep -n -m 1 'COPY shared/agent-contract ./shared/agent-contract' "$pi_dockerfile" | cut -d: -f1)"
  compile_line="$(grep -n -m 1 'FROM dependencies AS compile' "$pi_dockerfile" | cut -d: -f1)"
  [[ -n "$content_line" && -n "$compile_line" && "$content_line" -lt "$compile_line" ]] \
    || { echo "expected the shared contract before the Pi compile stage" >&2; return 1; }
}

# The deploy checkout runs under `umask 077`; `git checkout` then creates new
# files as 0600 and Docker COPY bakes those modes into the image. The Hub runs
# as uid 1000 and cannot read them, which crash-looped the preview container
# with `Cannot find module '@hub/agent-contract'` on 2026-11-04.
test_normalize_checkout_modes() {
  local script="$REPO_ROOT/deploy/scripts/normalize-checkout-modes.sh"
  bash -n "$script"

  local root="$TMP_ROOT/mode-normalize"
  git init -q "$root"
  mkdir -p "$root/shared"
  printf 'module.exports = {};\n' > "$root/shared/index.cjs"
  printf '#!/bin/sh\n' > "$root/run.sh"
  chmod 755 "$root/run.sh"
  git -C "$root" add .
  git -C "$root" -c user.email=t@e -c user.name=t commit -qm "modes"
  # A second commit makes some files new relative to the checkout base, which is
  # what produced the mixed 0600/0644 tree on the real deploy host.
  printf 'new\n' > "$root/added.txt"
  git -C "$root" add added.txt
  git -C "$root" -c user.email=t@e -c user.name=t commit -qm "added.txt"

  git -C "$root" ls-files -z | ( cd "$root" && xargs -0 -I{} sh -c 'rm -- "$@"' _ {} )
  ( cd "$root" && umask 077 && git checkout -- . )
  [[ "$(mode_of "$root/shared/index.cjs")" == "600" ]] \
    || { echo "fixture did not reproduce the restrictive checkout mode" >&2; return 1; }

  local out
  out="$(bash "$script" --root "$root")"
  grep -q 'normalized 3 tracked file mode(s)' <<<"$out"
  [[ "$(mode_of "$root/shared/index.cjs")" == "644" ]]
  [[ "$(mode_of "$root/added.txt")" == "644" ]]
  [[ "$(mode_of "$root/run.sh")" == "755" ]]
  [[ "$(git -C "$root" status --porcelain)" == "" ]]

  # Idempotent: a repeat deploy must not churn modes or report phantom changes.
  out="$(bash "$script" --root "$root")"
  grep -q 'normalized 0 tracked file mode(s)' <<<"$out"

  # Both remote payloads must normalize, not just the forward phase: a rollback
  # also checks out and can rebuild the image.
  local deploy_payload="$TMP_ROOT/mode-normalize-deploy-payload.sh"
  awk '
    /^cat > "\$DEPLOY_FILE" <<DEPLO$/ { in_deploy = 1; next }
    in_deploy && /^DEPLO$/ { exit }
    in_deploy { print }
  ' "$REPO_ROOT/deploy/scripts/deploy-preview.sh" > "$deploy_payload"
  assert_file_contains "$deploy_payload" 'timed_phase git.normalize_modes normalize_tracked_modes'
  local rollback_payload="$TMP_ROOT/mode-normalize-rollback-payload.sh"
  awk '
    /<<ROLLB$/ { in_rollback = 1; next }
    in_rollback && /^ROLLB$/ { exit }
    in_rollback { print }
  ' "$REPO_ROOT/deploy/scripts/deploy-preview.sh" > "$rollback_payload"
  assert_file_contains "$rollback_payload" 'normalize_tracked_modes'
  assert_file_not_contains "$rollback_payload" 'docker-compose.quic.yml'

  # The image must also refuse to publish an unreadable payload, checked as the
  # runtime uid (never root, where `test -r` passes on anything).
  assert_file_contains "$REPO_ROOT/Dockerfile" 'check-image-payload-readable'
  assert_file_contains "$REPO_ROOT/Dockerfile" '--uid 1000'
  assert_file_contains "$REPO_ROOT/Dockerfile" 'chmod -R a+rX /app/runtime-package'
  assert_file_contains "$REPO_ROOT/Dockerfile" 'chmod -R a+rX /app/server /app/public'

  # The checker itself must actually enforce what it claims. Run it against a
  # temp payload the current uid can read, then strip read access and confirm
  # the failure is reported instead of silently passing.
  local checker="$REPO_ROOT/deploy/scripts/check-image-payload-readable.cjs"
  bash -n "$checker" 2>/dev/null || true
  node --check "$checker"
  local payload="$TMP_ROOT/payload-check"
  mkdir -p "$payload/node_modules/@hub/contract" "$payload/dist"
  printf '{"name":"@hub/contract","main":"index.cjs"}\n' > "$payload/node_modules/@hub/contract/package.json"
  printf 'module.exports = {};\n' > "$payload/node_modules/@hub/contract/index.cjs"
  printf '{}' > "$payload/package.json"
  printf '#!/usr/bin/env node\n' > "$payload/dist/server.js"
  assert_file_contains "$checker" 'requireFromPayload(name)'
  node "$checker" --root "$payload" --dir node_modules --file dist/server.js \
    --file package.json --module @hub/contract >/dev/null
  chmod 000 "$payload/node_modules/@hub/contract/index.cjs"
  if node "$checker" --root "$payload" --module @hub/contract >/dev/null 2>&1; then
    echo "payload checker passed an unreadable module" >&2
    return 1
  fi
  chmod 644 "$payload/node_modules/@hub/contract/index.cjs"
}

mode_of() {
  python3 -c 'import os,sys; print(oct(os.stat(sys.argv[1]).st_mode)[-3:])' "$1"
}

test_hardware_monitor_deployment_wiring() {
  local compose="$REPO_ROOT/docker-compose.yml"
  local env_example="$REPO_ROOT/.env.example"
  local prod_env="$REPO_ROOT/deploy/env/prod.env.example"
  local preview_env="$REPO_ROOT/deploy/env/preview.env.example"
  local example_config="$REPO_ROOT/deploy/hardware-control/config.example.json"
  local agent_readme="$REPO_ROOT/deploy/hardware-monitor-agent/README.md"

  # One read-only runtime mount serves both capabilities; the retired
  # monitor-only mount must not come back, or the two sections can drift.
  assert_file_contains "$compose" './.runtime/hardware-control:/run/hardware-control:ro'
  assert_file_not_contains "$compose" './.runtime/hardware-monitor:'
  assert_file_contains "$REPO_ROOT/.gitignore" ".runtime/"
  assert_file_contains "$REPO_ROOT/.dockerignore" ".runtime"

  # Fixed optional runtime path: absence of config.json disables the feature.
  for env_file in "$env_example" "$prod_env" "$preview_env"; do
    assert_file_not_contains "$env_file" "HARDWARE_MONITOR_CONFIG_FILE="
    assert_file_not_contains "$env_file" "HARDWARE_MONITOR_RUNTIME_DIR="
  done

  # Agent contract: loopback bind, per-host FRP STCP visitor, dedicated user.
  assert_file_contains "$agent_readme" "127.0.0.1:8191"
  assert_file_contains "$agent_readme" ":18193"
  assert_file_contains "$agent_readme" "hardware-monitor-agent.service"

  # The agent is one static Go binary that serves the shared contract, so the
  # unit and the image must not depend on an interpreter.
  local unit="$REPO_ROOT/deploy/hardware-monitor-agent/hardware-monitor-agent.service"
  local dockerfile="$REPO_ROOT/deploy/hardware-monitor-agent/Dockerfile"
  assert_file_contains "$unit" "ExecStart=/opt/ai-proxy-hub/hardware-monitor-agent/hardware-monitor-agent"
  assert_file_not_contains "$unit" "/usr/bin/python3"
  assert_file_contains "$dockerfile" "FROM scratch"
  assert_file_contains "$dockerfile" "./cmd/hardware-monitor-agent"
  assert_file_contains "$agent_readme" "hub.hardware.monitor.v1.HardwareMonitorService"
  # Rebecca has a discrete GPU next to system RAM, so its deployed env keeps
  # host-only pools; the Spark nodes stay unified. A migrated host must not
  # lose that distinction while only the binary is replaced.
  assert_file_contains "$agent_readme" "for machines with separate physical pools"

  # Checked-in topology example: valid JSON, steady topology, no token values.
  python3 - "$example_config" <<'PY'
import json, sys
config = json.load(open(sys.argv[1], encoding="utf-8"))
assert set(config) == {"monitor", "control"}, sorted(config)
monitor, control = config["monitor"], config["control"]
groups = {g["id"] for g in monitor["groups"]}
targets = monitor["targets"]
assert groups == {"rebecca", "spark-cluster"}, groups
assert {t["id"] for t in targets} == {"rebecca", "spark", "spark2"}
origins = {t["id"]: t["baseUrl"] for t in targets}
assert origins == {
    "rebecca": "http://host.docker.internal:18192",
    "spark": "http://host.docker.internal:18193",
    "spark2": "http://host.docker.internal:18194",
}, origins
allowed_target_keys = {"id", "label", "groupId", "role", "baseUrl", "tokenFile", "filesystems", "endpoints"}
for target in targets:
    assert set(target) <= allowed_target_keys, set(target)
    assert target["tokenFile"].startswith("/run/hardware-control/tokens/monitor/"), target["tokenFile"]
    if "endpoints" in target:
        # Optional binding to self-host endpoint stable ids (spec 24).
        assert isinstance(target["endpoints"], list), target
        assert all(isinstance(e, str) and e for e in target["endpoints"]), target
origins = {t["id"]: t["baseUrl"] for t in control["targets"]}
assert origins == {
    "rebecca": "http://host.docker.internal:18195",
    "spark2": "http://host.docker.internal:18196",
}, origins
for target in control["targets"]:
    assert target["tokenFile"].startswith("/run/hardware-control/tokens/control/"), target["tokenFile"]
raw = open(sys.argv[1], encoding="utf-8").read()
assert "token=" not in raw and '"token"' not in raw, "topology example must not contain token values"
PY
}


test_hardware_legacy_layout_migration() {
  local script="$REPO_ROOT/deploy/hardware-control/migrate-legacy-layout.py"
  local root="$TMP_ROOT/legacy-runtime"

  [[ -x "$script" ]] || { echo "migration script must be executable" >&2; return 1; }

  python3 - "$root" <<'PYFIXTURE'
import json, os, sys
base = sys.argv[1]
os.makedirs(f"{base}/hardware-monitor/tokens", exist_ok=True)
os.makedirs(f"{base}/hardware-control/tokens", exist_ok=True)
for name in ("rebecca", "spark", "spark2"):
    open(f"{base}/hardware-monitor/tokens/{name}.token", "w").write("m" * 65)
json.dump(
    {
        "groups": [{"id": "rebecca", "label": "Rebecca", "kind": "standalone"}],
        "targets": [
            {
                "id": "rebecca",
                "label": "Rebecca",
                "groupId": "rebecca",
                "baseUrl": "http://host.docker.internal:18192",
                "tokenFile": "/run/hardware-monitor/tokens/rebecca.token",
                "filesystems": ["/"],
            }
        ],
    },
    open(f"{base}/hardware-monitor/config.json", "w"),
)
for name in ("rebecca", "spark2"):
    open(f"{base}/hardware-control/tokens/{name}.token", "w").write("c" * 64)
json.dump(
    {
        "targets": [
            {
                "id": "rebecca",
                "baseUrl": "http://host.docker.internal:18195",
                "tokenFile": "/run/hardware-control/tokens/rebecca.token",
            },
            {
                "id": "spark2",
                "baseUrl": "http://host.docker.internal:18196",
                "tokenFile": "/run/hardware-control/tokens/spark2.token",
            },
        ]
    },
    open(f"{base}/hardware-control/config.json", "w"),
)
PYFIXTURE

  python3 "$script" "$root" >/dev/null
  python3 - "$root" <<'PYASSERT'
import json, os, sys
root = sys.argv[1]
merged = json.load(open(f"{root}/hardware-control/config.json", encoding="utf-8"))
assert set(merged) == {"monitor", "control"}, sorted(merged)
for section, expected in (("monitor", ["rebecca"]), ("control", ["rebecca", "spark2"])):
    targets = merged[section]["targets"]
    assert [t["id"] for t in targets] == expected, targets
    for target in targets:
        assert target["tokenFile"].startswith(f"/run/hardware-control/tokens/{section}/"), target
        host = target["tokenFile"].replace("/run/hardware-control", f"{root}/hardware-control")
        assert os.path.exists(host), f"missing migrated token {host}"
# The pre-merge image still reads the legacy file and tokens, so both stay.
assert os.path.exists(f"{root}/hardware-monitor/config.json")
assert os.path.exists(f"{root}/hardware-monitor/tokens/spark.token")
PYASSERT

  # Rerunning must not duplicate or rewrite anything.
  python3 "$script" "$root" | grep -q "already merged"

  # The checked-in docs must keep the two operational facts this migration
  # depends on: it is additive, and the retired .env keys go away.
  local readme="$REPO_ROOT/deploy/hardware-control/README.md"
  assert_file_contains "$readme" "migrate-legacy-layout.py"
  assert_file_contains "$readme" "leaves the legacy monitor config and tokens in place"
  assert_file_contains "$readme" "HARDWARE_MONITOR_RUNTIME_DIR"
}

test_hardware_control_deployment_check() {
  local verifier="$REPO_ROOT/deploy/scripts/verify-hardware-control.cjs"
  local prod="$REPO_ROOT/deploy/scripts/deploy-release-to-prod.sh"
  local preview="$REPO_ROOT/deploy/scripts/deploy-preview.sh"
  local matrix="$REPO_ROOT/deploy/scripts/deploy-matrix-local.sh"
  local readme="$REPO_ROOT/deploy/hardware-control/README.md"

  # The check asks the running Hub itself, so it reports what the Admin panel
  # will show rather than re-reading host files the container cannot see.
  assert_file_contains "$verifier" "optional('/app/server/dist/hardwareControl.js')"
  assert_file_contains "$verifier" "optional('/app/server/dist/hardwareRuntimeConfig.js')"
  # The pre-deploy call asks the image that is still running, so a missing
  # module must skip rather than block a release that only adds the check.
  assert_file_contains "$verifier" "predates the hardware runtime reader"
  assert_file_contains "$verifier" "--allow-missing-control"

  # Every deployment path runs it: production before anything is stopped and
  # again after the switch, preview and Matrix after the Hub is healthy.
  assert_file_contains "$prod" "check_hardware_control predeploy"
  assert_file_contains "$prod" "check_hardware_control postdeploy"
  assert_file_contains "$prod" "postdeploy hardware control verification failed; restoring previous production"
  assert_file_contains "$prod" 'node --disable-warning=ExperimentalWarning - "${args[@]}"'
  assert_file_contains "$preview" "timed_phase preview.hardware.control check_hardware_control"
  # A candidate that predates the check must not fail its own deploy for it.
  assert_file_contains "$preview" 'skipped, this checkout has no verifier'
  assert_file_contains "$matrix" 'skipped, this checkout has no verifier'
  assert_file_contains "$matrix" "deploy/scripts/verify-hardware-control.cjs"
  # Production resolves the verifier next to itself, so the check always runs
  # the same revision as the deploy script; the other paths run the instance
  # checkout they just synced.
  assert_file_contains "$prod" '$SCRIPT_DIR/verify-hardware-control.cjs'
  assert_file_contains "$preview" "deploy/scripts/verify-hardware-control.cjs"
  assert_file_contains "$matrix" "deploy/scripts/verify-hardware-control.cjs"

  # The runtime directory is instance-owned, so absence is a configuration
  # question with an explicit opt-out, documented by the config owner.
  assert_file_contains "$readme" "deploy/scripts/verify-hardware-control.cjs"
  assert_file_contains "$readme" "--allow-missing-control"
}

test_hardware_monitor_agent_uninstall() {
  local script="$REPO_ROOT/deploy/hardware-monitor-agent/uninstall.sh"
  local root state log stubs rc seq err

  make_hw_uninstall_stubs() {
    local dir="$1"
    local find_procs="${2:-1}"
    mkdir -p "$dir"
    cat > "$dir/systemctl" <<'SH'
#!/usr/bin/env bash
set -u
if [[ "${1:-}" == "show" ]]; then
  value=""
  case "$3" in
    LoadState)   [[ -e "$STATE_DIR/LoadState" ]]   && value="$(cat "$STATE_DIR/LoadState")" ;;
    ActiveState) [[ -e "$STATE_DIR/ActiveState" ]] && value="$(cat "$STATE_DIR/ActiveState")" ;;
    EnableState) [[ -e "$STATE_DIR/EnableState" ]] && value="$(cat "$STATE_DIR/EnableState")" ;;
  esac
  [[ -z "$value" ]] && value="not-found"
  printf '%s' "$value"
  exit 0
fi
echo "systemctl $*" >> "$STATE_LOG"
case "$1" in
  stop) rm -f "$STATE_DIR/ActiveState" ;;
  disable) rm -f "$STATE_DIR/EnableState" ;;
esac
exit 0
SH
    printf '#!/usr/bin/env bash\necho "pgrep $*" >> "$STATE_LOG"\nexit %s\n' "$find_procs" > "$dir/pgrep"
    cat > "$dir/getent" <<'SH'
#!/usr/bin/env bash
set -u
echo "getent $*" >> "$STATE_LOG"
if [[ "${1:-}" == "passwd" && "${2:-}" == "hardware-monitor" ]]; then
  [[ -e "$STATE_DIR/user-removed" ]] && exit 2
  echo 'hardware-monitor:x:999:999::/nonexistent:/usr/sbin/nologin'
  exit 0
fi
exit 2
SH
    cat > "$dir/userdel" <<'SH'
#!/usr/bin/env bash
echo "userdel $*" >> "$STATE_LOG"
touch "$STATE_DIR/user-removed"
exit 0
SH
    chmod +x "$dir/systemctl" "$dir/pgrep" "$dir/getent" "$dir/userdel"
  }

  seed_hw_uninstall_host() {
    local dir="$1"
    mkdir -p "$dir/etc/systemd/system/multi-user.target.wants" \
      "$dir/etc/ai-proxy-hub" \
      "$dir/opt/ai-proxy-hub" \
      "$dir/state"
    printf 'unit\n' > "$dir/etc/systemd/system/hardware-monitor-agent.service"
    printf 'link\n' > "$dir/etc/systemd/system/multi-user.target.wants/hardware-monitor-agent.service"
    printf 'secret\n' > "$dir/etc/ai-proxy-hub/hardware-monitor-agent.token"
    printf 'BIND=127.0.0.1\n' > "$dir/etc/ai-proxy-hub/hardware-monitor-agent.env"
    printf 'keep\n' > "$dir/etc/ai-proxy-hub/other-config"
    mkdir -p "$dir/opt/ai-proxy-hub/hardware-monitor-agent"
    printf 'code\n' > "$dir/opt/ai-proxy-hub/hardware-monitor-agent/agent.py"
    printf 'other\n' > "$dir/opt/ai-proxy-hub/other-component"
    printf 'loaded\n' > "$dir/state/LoadState"
    printf 'active\n' > "$dir/state/ActiveState"
    printf 'enabled\n' > "$dir/state/EnableState"
  }

  # Full uninstall of an installed host.
  root="$TMP_ROOT/hw-uninstall-main"
  state="$root/state"
  log="$root/ops.log"
  stubs="$TMP_ROOT/hw-uninstall-stubs-main"
  seed_hw_uninstall_host "$root"
  make_hw_uninstall_stubs "$stubs" 1

  STATE_DIR="$state" STATE_LOG="$log" PATH="$stubs:$PATH" \
    "$script" --root "$root" > "$root/out.log" 2>&1

  [[ ! -e "$root/etc/systemd/system/hardware-monitor-agent.service" ]]
  [[ ! -e "$root/etc/systemd/system/multi-user.target.wants/hardware-monitor-agent.service" ]]
  [[ ! -e "$root/etc/ai-proxy-hub/hardware-monitor-agent.token" ]]
  [[ ! -e "$root/etc/ai-proxy-hub/hardware-monitor-agent.env" ]]
  [[ -e "$root/etc/ai-proxy-hub/other-config" ]]
  [[ -d "$root/etc/ai-proxy-hub" ]]
  [[ ! -e "$root/opt/ai-proxy-hub/hardware-monitor-agent" ]]
  [[ -e "$root/opt/ai-proxy-hub/other-component" ]]
  [[ -d "$root/opt/ai-proxy-hub" ]]
  [[ -e "$state/user-removed" ]]

  seq="$(grep -E '^(systemctl (stop|disable|daemon-reload)( |$)|userdel )' "$log" \
    | sed -E 's/^systemctl (stop|disable|daemon-reload).*/systemctl \1/; s/^userdel.*/userdel/' \
    | tr '\n' ' ')"
  [[ "$seq" == "systemctl stop systemctl disable systemctl daemon-reload userdel " ]]

  # Idempotent rerun on the now-clean host.
  rm -f "$state/LoadState" "$log"
  STATE_DIR="$state" STATE_LOG="$log" PATH="$stubs:$PATH" \
    "$script" --root "$root" > "$root/out2.log" 2>&1
  grep -q "user hardware-monitor does not exist" "$root/out2.log"
  if grep -q "systemctl stop" "$log"; then
    echo "unexpected stop on clean rerun" >&2
    exit 1
  fi
  if grep -q "userdel" "$log"; then
    echo "unexpected userdel on clean rerun" >&2
    exit 1
  fi

  # Stale process guard: fail closed, remove nothing.
  root="$TMP_ROOT/hw-uninstall-guard"
  state="$root/state"
  log="$root/ops.log"
  stubs="$TMP_ROOT/hw-uninstall-stubs-guard"
  seed_hw_uninstall_host "$root"
  make_hw_uninstall_stubs "$stubs" 0
  rc=0
  err="$(STATE_DIR="$state" STATE_LOG="$log" PATH="$stubs:$PATH" \
    "$script" --root "$root" 2>&1)" || rc=$?
  [[ "$rc" -eq 1 ]]
  grep -q "processes still run as hardware-monitor" <<< "$err"
  [[ -e "$root/etc/systemd/system/hardware-monitor-agent.service" ]]
  [[ -e "$root/etc/ai-proxy-hub/hardware-monitor-agent.token" ]]
  [[ ! -e "$state/user-removed" ]]

  # Dry run changes nothing.
  root="$TMP_ROOT/hw-uninstall-dry"
  state="$root/state"
  log="$root/ops.log"
  stubs="$TMP_ROOT/hw-uninstall-stubs-dry"
  seed_hw_uninstall_host "$root"
  make_hw_uninstall_stubs "$stubs" 1
  STATE_DIR="$state" STATE_LOG="$log" PATH="$stubs:$PATH" \
    "$script" --dry-run --root "$root" > "$root/out.log" 2>&1
  [[ -e "$root/etc/systemd/system/hardware-monitor-agent.service" ]]
  [[ -e "$root/etc/ai-proxy-hub/hardware-monitor-agent.token" ]]
  [[ -e "$root/opt/ai-proxy-hub/hardware-monitor-agent/agent.py" ]]
  [[ ! -e "$state/user-removed" ]]
  grep -q "dry-run complete: nothing was changed" "$root/out.log"
}

test_hardware_control_deployment_wiring() {
  local compose="$REPO_ROOT/docker-compose.yml"
  local config="$REPO_ROOT/deploy/hardware-control/config.example.json"
  local agent="$REPO_ROOT/cmd/hardware-control-agent/main.go"
  assert_file_contains "$compose" './.runtime/hardware-control:/run/hardware-control:ro'
  assert_file_contains "$agent" 'mux.Handle(controlv1connect.HardwareControlServiceSetModeProcedure'
  assert_file_contains "$REPO_ROOT/deploy/hardware-control-agent/spark-systemctl.sudoers" \
    'systemctl enable --now tensorfold-dsv41.service'
  # A switch carries enablement with itself, so the rule must cover retiring
  # the replaced profile and the bare enable used by the rollback.
  assert_file_contains "$REPO_ROOT/deploy/hardware-control-agent/spark-systemctl.sudoers" \
    'systemctl disable --now tensorfold-glm53.service'
  assert_file_contains "$REPO_ROOT/deploy/hardware-control-agent/spark-systemctl.sudoers" \
    'systemctl enable tensorfold-glm53.service'

  # The control agent is one static Go binary that serves the shared contract, so
  # its unit must not depend on an interpreter. The Python revision stays on the
  # hosts as the documented rollback path until every host is migrated.
  local unit="$REPO_ROOT/deploy/hardware-control-agent/hardware-control-agent.service"
  local agent_readme="$REPO_ROOT/deploy/hardware-control-agent/README.md"
  assert_file_contains "$unit" 'ExecStart=%h/Services/hardware-control-agent/hardware-control-agent'
  assert_file_not_contains "$unit" "/usr/bin/python3"
  assert_file_contains "$unit" "UMask=0077"
  assert_file_contains "$agent_readme" "hub.hardware.control.v1.HardwareControlService"
  assert_file_contains "$agent_readme" "./cmd/hardware-control-agent"
  # Migrated hosts read the prefixed variable; the old spelling stays accepted
  # so a host can be rolled back without a Hub change.
  assert_file_contains "$agent_readme" "HARDWARE_CONTROL_STRATA_CONFIG="
  assert_file_contains "$agent_readme" '`STRATA_CONFIG_FILE` is still accepted'
  python3 - "$config" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
targets = {target["id"]: target for target in data["control"]["targets"]}
assert set(targets) == {"rebecca", "spark2"}
assert targets["rebecca"]["baseUrl"] == "http://host.docker.internal:18195"
assert targets["spark2"]["baseUrl"] == "http://host.docker.internal:18196"
assert all(target["tokenFile"].startswith("/run/hardware-control/tokens/control/") for target in targets.values())
assert all("token" not in target for target in targets.values())
PY
}


seed_deploy_preview_env() { # $1 = fixture root; sets DP_SHA_A / DP_SHA_B
  local root="$1"
  local ws="$root/ws"
  local origin="$root/origin.git"
  local svc="$root/svc"
  local prod="$svc/ai-proxy-hub"
  local prev="$svc/ai-proxy-hub-preview"
  mkdir -p "$root/bin" "$svc"

  # fake ssh: run the payload stdin locally (the script sends `bash -s`)
  cat > "$root/bin/fakessh" <<'SH'
#!/bin/sh
export PATH="$(dirname "$0"):$PATH"
exec bash -s
SH
  chmod +x "$root/bin/fakessh"
  cat > "$root/bin/docker" <<'SH'
#!/bin/sh
case "${1:-}" in
  inspect)
    case "${2:-}" in
      --format)
        case "${3:-}" in
          '{{.Config.Image}}') printf '%s\n' 'ai-proxy-hub-searxng:v0.9.7' ;;
          '{{range .Config.Env}}{{println .}}{{end}}') printf '%s\n' 'SEARXNG_BUNDLE=1' ;;
          *) exit 1 ;;
        esac
        ;;
      *) exit 1 ;;
    esac
    ;;
  ps)
    printf '%s\n' 'ai-proxy-hub-preview	60a5eeb70899'
    printf '%s\n' 'ai-proxy-hub-preview-pi-agent	029526184d27'
    ;;
  *) exit 0 ;;
esac
SH
  chmod +x "$root/bin/docker"

  # git fixture: A = 0.1.0 base, B = pushed preview candidate commit, and C
  # adds one feat after newest stable v0.2.5 so inference recommends minor.
  git init -q --bare "$origin"
  git clone -q "$origin" "$ws" 2>/dev/null
  git -C "$ws" config user.email test@example.com
  git -C "$ws" config user.name test
  git -C "$ws" symbolic-ref HEAD refs/heads/main
  printf '{"version": "0.1.0"}\n' > "$ws/app-metadata.json"
  git -C "$ws" add app-metadata.json
  git -C "$ws" commit -qm "init 0.1.0"
  git -C "$ws" tag v0.1.0
  DP_SHA_A="$(git -C "$ws" rev-parse HEAD)"
  printf '{"version": "0.1.1-preview.20260901.deadbeef"}\n' > "$ws/app-metadata.json"
  git -C "$ws" add app-metadata.json
  git -C "$ws" commit -qm "chore: prepare 0.1.1-preview.20260901.deadbeef preview candidate"
  DP_SHA_B="$(git -C "$ws" rev-parse HEAD)"
  git -C "$ws" tag v0.2.5
  git -C "$ws" tag v0.2.5-preview.20260901.00000000
  printf 'feature fixture\n' > "$ws/feature.txt"
  git -C "$ws" add feature.txt
  git -C "$ws" commit -qm "feat: add version inference fixture"
  DP_SHA_C="$(git -C "$ws" rev-parse HEAD)"
  git -C "$ws" push -q origin main --tags
  git -C "$origin" symbolic-ref HEAD refs/heads/main
  # The test's invariant is local main at B, origin/main at C: dry-run and
  # Gate-1 cases then prove the script ff-merges the candidate from origin
  # without mutating anything. Pushing C moved the local branch too, so pin
  # it back; bash 3.2 (macOS) never enforced the comparison, bash 5 exits on
  # the first false [[ ]] under set -e.
  git -C "$ws" reset --hard -q "$DP_SHA_B"

  # production instance fixture (script must never mutate it)
  mkdir -p "$prod/server/data"
  create_minimal_hub_db "$prod/server/data/hub.db"
  printf 'production credentials\n' > "$prod/server/data/credentials.json"
  python3 - "$prod/server/data/hub.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("INSERT INTO sessions VALUES (?, ?, ?)", ("production-session", 4102444800000, '{"admin":true}'))
db.execute("INSERT INTO service_config VALUES (?, ?, ?)", ("breezeTtsBaseUrl", "http://production-breeze:17860", 1))
db.commit()
db.close()
PY
  printf 'auth\n' > "$prod/server/data/openai-codex-auth.json"
  printf 'sentinel\n' > "$prod/server/data/sentinel.txt"
  printf '20260702.0\n' > "$prod/server/data/DATA_VERSION"
  printf 'CONTAINER_NAME=ai-proxy-hub\nHOST_PORT=4002\nIMAGE_TAG=v0.7.8\nPUBLIC_DOMAIN=ai.example.invalid\n' > "$prod/.env"

  # preview instance fixture: clean checkout at A plus untracked local state
  # (.env / server/data / deploy must stay untracked so the dirty check
  # (tracked files only) passes even after the .env edits)
  git clone -q "$origin" "$prev"
  git -C "$prev" checkout -q --detach "$DP_SHA_A"
  printf 'CONTAINER_NAME=ai-proxy-hub-preview\nHOST_PORT=4003\nIMAGE_TAG=old-tag\nSESSION_SECRET=keep-me\nTRUSTED_LAN_MODE=0\nTRUST_PROXY=1\nGITHUB_COPILOT_ENABLED=1\nFOUNDRY_IMAGE_KEY=retired-secret\nFOUNDRY_IMAGE_DEPLOYMENT=retired\nCHAT_MODELS=retired\nH3_COMFYUI_BASE_URL=http://old-host\nCOMFYUI_OPS_TOKEN=retired-secret\nPI_AGENT_BASE_URL=http://pi-agent:4317\n' > "$prev/.env"
  mkdir -p "$prev/server/data"
  create_minimal_hub_db "$prev/server/data/hub.db"
  printf 'preview credentials\n' > "$prev/server/data/credentials.json"
  python3 - "$prev/server/data/hub.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.execute("INSERT INTO sessions VALUES (?, ?, ?)", ("preview-session", 4102444800000, '{"admin":true,"csrfToken":"preview-only"}'))
db.execute("INSERT INTO sessions VALUES (?, ?, ?)", ("expired-preview-session", 1, '{"admin":true}'))
db.execute("INSERT INTO service_config VALUES (?, ?, ?)", ("breezeTtsBaseUrl", "http://host.docker.internal:17860", 2))
db.execute("INSERT INTO service_config VALUES (?, ?, ?)", ("preview-only-service", "keep-preview-only", 3))
db.commit()
db.close()
PY
  printf '20260702.0\n' > "$prev/server/data/DATA_VERSION"
  cp -R "$REPO_ROOT/deploy" "$prev/deploy"
  mkdir -p "$prev/server/src"
  cp "$REPO_ROOT/server/src/"{fleet-storage-migration,storage-policy}.json "$prev/server/src/"
  printf '{"status":"ok","version":"0.7.8"}\n' > "$root/prod-health.json"
}

deploy_preview_prod_fp() { # $1 = dir; sha256 over its sorted file tree
  python3 - "$1" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
digest = hashlib.sha256()
for dirpath, _, filenames in os.walk(root):
    for name in sorted(filenames):
        path = os.path.join(dirpath, name)
        digest.update(os.path.relpath(path, root).encode() + b"\0")
        with open(path, "rb") as f:
            digest.update(f.read())
print(digest.hexdigest())
PY
}

test_deploy_preview_script() {
  local script="$REPO_ROOT/deploy/scripts/deploy-preview.sh"
  bash -n "$script"
  local up_payload="$TMP_ROOT/deploy-preview-up-payload.sh"
  awk '
    /^  cat > "\$UP_FILE" <<UPLO$/ { in_up = 1; next }
    in_up && /^UPLO$/ { exit }
    in_up { print }
  ' "$script" > "$up_payload"
  assert_file_contains "$up_payload" 'timed_phase() {'
  # Execute the generated remote payload through its first Docker command;
  # the data-refresh fixture below uses --skip-docker and cannot catch shell errors here.
  local compose_root="$TMP_ROOT/preview-compose" compose_status compose_output compose_args
  mkdir -p "$compose_root/bin" "$compose_root/ai-proxy-hub-preview-deploy-logs"
  touch "$compose_root/ai-proxy-hub-preview-deploy-logs/preview-deploy-test.log"
  cat > "$compose_root/bin/docker" <<'SH'
#!/bin/sh
printf '%s\n' "$*" > "$COMPOSE_TEST_ARGS"
exit 23
SH
  chmod +x "$compose_root/bin/docker"
  compose_status=0
  compose_args="$compose_root/args"
  compose_output="$(
    { printf 'cat <<PAYLOAD\n'; cat "$up_payload"; printf 'PAYLOAD\n'; } |
      PREVIEW_DIR="$compose_root" SERVICE_ROOT="$compose_root" DEPLOY_ID=test \
      DEPLOY_BUNDLE_FLAG=1 CANDIDATE_VERSION=test LIGHT_HUB_ONLY=0 \
      ALLOW_MISSING_CONTROL=0 ENGINE_LINK=0 PREVIEW_URL=https://preview.example.test PI_CHECK_SNIPPET=: bash -eu |
      PATH="$compose_root/bin:$PATH" COMPOSE_TEST_ARGS="$compose_args" bash 2>&1
  )" || compose_status=$?
  if [[ $compose_status -ne 23 ]]; then
    printf 'Expected Docker startup stub to stop the remote payload; got %s:\n%s\n' "$compose_status" "$compose_output" >&2
    exit 1
  fi
  [[ "$(cat "$compose_args")" == 'compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml up -d --no-build --pull never' ]]
  local deploy_payload="$TMP_ROOT/deploy-preview-deploy-payload.sh"
  awk '
    /^cat > "\$DEPLOY_FILE" <<DEPLO$/ { in_deploy = 1; next }
    in_deploy && /^DEPLO$/ { exit }
    in_deploy { print }
  ' "$script" > "$deploy_payload"
  assert_file_contains "$deploy_payload" 'git tag -d "\$IMAGE_TAG" >/dev/null 2>&1 || true'
  assert_file_contains "$deploy_payload" 'timed_phase git.fetch git fetch origin --prune --tags'
  assert_file_not_contains "$script" 'up -d --build'
  assert_file_not_contains "$script" 'go build'
  assert_file_not_contains "$script" 'git.push_candidate'
  assert_file_contains "$up_payload" 'up -d --no-build --pull never --no-deps ai-proxy-hub'
  assert_file_contains "$up_payload" 'LIGHT_HUB_ONLY'
  assert_file_not_contains "$script" '--fleet-quic'
  assert_file_not_contains "$up_payload" 'docker-compose.quic.yml'
  assert_file_contains "$script" 'merge-base --is-ancestor "$PREVIEW_HEAD" "$LIGHT_TARGET_REF"'
  assert_file_contains "$script" '--light requires --data-refresh keep'
  assert_file_contains "$up_payload" 'exec > >(tee -a'
  assert_file_contains "$deploy_payload" 'timed_phase preview.data.refresh_allowlist'
  assert_file_not_contains "$deploy_payload" 'rm -rf server/data'
  assert_file_contains "$REPO_ROOT/Dockerfile" 'chown node:node /app/server/data'
  assert_file_not_contains "$REPO_ROOT/Dockerfile" 'chown -R node:node /app'
  assert_file_contains "$REPO_ROOT/Dockerfile" "run build:container"
  assert_file_contains "$REPO_ROOT/web/app/package.json" '"build:container": "vite build"'
  assert_file_contains "$REPO_ROOT/web/admin/package.json" '"build:container": "vite build"'
  assert_file_contains "$REPO_ROOT/deploy/pi-agent/Dockerfile" "-name '*.map' -o -name '*.mp4'"
  local pi_dockerfile="$REPO_ROOT/deploy/pi-agent/Dockerfile"
  local dockerfile
  for dockerfile in "$REPO_ROOT/Dockerfile" "$pi_dockerfile"; do
    awk '
      /^COPY scripts\/install-system-tools\.cjs / { tools = 1 }
      /^RUN pnpm install --frozen-lockfile$/ { installed = tools; exit }
      END { exit !installed }
    ' "$dockerfile" || { echo "Root lifecycle scripts must be copied before pnpm install in $dockerfile" >&2; exit 1; }
  done
  assert_file_contains "$script" 'curl -q -fsS --connect-timeout 5 --max-time 15'
  assert_file_contains "$pi_dockerfile" 'FROM dependencies AS compile'
  assert_file_contains "$pi_dockerfile" 'FROM dependencies AS production'
  assert_file_contains "$pi_dockerfile" 'COPY --chown=node:node --from=compile /app/deploy/pi-agent/dist ./pideploy/dist'
  assert_file_contains "$pi_dockerfile" 'COPY --chown=node:node --from=production /app/pideploy ./pideploy'
  assert_file_contains "$pi_dockerfile" 'RUN node --input-type=module -e'
  assert_file_contains "$REPO_ROOT/Dockerfile" 'chown 1000:1000 /app/server/data'
  assert_file_not_contains "$REPO_ROOT/Dockerfile" 'chown -R 1000:1000 /app'

  local root="$TMP_ROOT/deploy-preview"
  seed_deploy_preview_env "$root"
  local ws="$root/ws"
  local svc="$root/svc"
  local prod="$svc/ai-proxy-hub"
  local prev="$svc/ai-proxy-hub-preview"
  local backup_root="$svc/ai-proxy-hub-preview-data-backups"
  local common=(--ssh-bin "$root/bin/fakessh" --ssh-target local --service-root "$svc"
                --no-prod-wal-checkpoint --skip-docker)
  local rc out err_file token key
  local prod_fp_before
  prod_fp_before="$(deploy_preview_prod_fp "$prod")"

  # --help exits clean and documents the single plan gate + rollback.
  rc=0; out="$("$script" --help 2>&1)" || rc=$?
  [[ $rc -eq 0 ]]
  grep -q -- "--approve-gate1" <<<"$out"
  grep -q "Phase timings are printed and persisted" <<<"$out"
  if grep -q -- "--approve-gate2" <<<"$out"; then
    echo "help still exposes removed Gate 2 approval" >&2
    exit 1
  fi
  grep -q -- "--rollback" <<<"$out"
  grep -q -- "--version-bump auto|major|minor|patch" <<<"$out"

  # A non-interactive mutation cannot silently accept its own inferred version.
  rc=0
  "$script" --branch main --repo-dir "$ws" --approve-gate1 0.3.0-preview \
    >"$root/no-version.out" 2>&1 || rc=$?
  [[ $rc -eq 2 ]]
  grep -q 'requires the user-confirmed --candidate-version' "$root/no-version.out"

  # Unknown arguments fail closed with usage.
  rc=0; err_file="$root/unknown.err"
  "$script" --definitely-not-a-flag >"$root/unknown.out" 2>"$err_file" || rc=$?
  [[ $rc -eq 2 ]]
  grep -q "unknown argument" "$err_file"

  # --branch --dry-run recommends a minor version from the feat commit and
  # changes nothing locally or on origin. An explicit bump override stays usable.
  rc=0; err_file="$root/branch.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --branch main --dry-run --pi-searxng-bundle 1 --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -Eq 'version estimate +: v0\.2\.5 \+ minor -> 0\.3\.0 .*1 feat' <<<"$out"
  grep -Eq 'candidate version +: 0\.3\.0-preview\.[0-9]{8}\.[0-9a-f]{8}' <<<"$out"
  grep -q 'preserve Preview database, identity, Fleet and local files' <<<"$out"
  [[ "$(git -C "$ws" rev-parse main)" == "$DP_SHA_B" ]]
  [[ -z "$(git -C "$ws" status --porcelain)" ]]
  [[ "$(cut -f1 <<<"$(git -C "$ws" ls-remote origin refs/heads/main)")" == "$DP_SHA_C" ]]

  rc=0; err_file="$root/patch-override.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --branch main --version-bump patch --dry-run --pi-searxng-bundle 1 \
    --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -Eq 'version estimate +: v0\.2\.5 \+ patch -> 0\.2\.6' <<<"$out"

  # Auto bundle detection must read the container config, not the `docker ps`
  # image field (which can be an image ID after Compose recreates a container).
  rc=0; err_file="$root/auto-bundle.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" --dry-run --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -Eq 'searxng +: single-container bundle' <<<"$out"
  grep -Eq 'image +: ai-proxy-hub-searxng:v0\.1\.1-preview\.20260901\.deadbeef' <<<"$out"

  # --candidate-commit accepts any hex abbreviation of at least 6 characters
  # and resolves it to the full SHA in the plan; shorter or non-hex refs fail.
  rc=0; err_file="$root/short-sha.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "${DP_SHA_B:0:7}" --dry-run --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -q "candidate commit     : $DP_SHA_B" <<<"$out"
  rc=0; err_file="$root/short-sha-len.err"
  "$script" --candidate-commit "${DP_SHA_B:0:5}" --dry-run --repo-dir "$ws" "${common[@]}" \
    >"$root/short-sha-len.out" 2>"$err_file" || rc=$?
  [[ $rc -eq 2 ]]
  grep -q 'at least 6 characters' "$err_file"
  rc=0; err_file="$root/short-sha-hex.err"
  "$script" --candidate-commit 'zz123456' --dry-run --repo-dir "$ws" "${common[@]}" \
    >"$root/short-sha-hex.out" 2>"$err_file" || rc=$?
  [[ $rc -eq 2 ]]
  grep -q 'not found locally' "$err_file"

  # Flow A Light requires fast-forward ancestry and kept data, then narrows
  # frontend-only work to the Hub service without changing remote state.
  rc=0; err_file="$root/light-plan.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" --light --dry-run --data-refresh keep \
    --pi-searxng-bundle 1 --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -q 'Flow A Light' <<<"$out"
  grep -q 'change scope.*hub-only.*Pi/workspaces remain running' <<<"$out"
  grep -q 'container actions.*replace ai-proxy-hub only' <<<"$out"
  rc=0; err_file="$root/light-data.err"
  "$script" --candidate-commit "$DP_SHA_B" --light --dry-run --repo-dir "$ws" \
    "${common[@]}" >"$root/light-data.out" 2>"$err_file" || rc=$?
  [[ $rc -eq 2 ]]
  grep -q -- '--light requires --data-refresh keep' "$err_file"

  # Non-TTY without --approve-gate1 fails closed at Gate 1; nothing mutates.
  rc=0; err_file="$root/gate1.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" --pi-searxng-bundle 1 --repo-dir "$ws" "${common[@]}" \
    </dev/null 2>"$err_file")" || rc=$?
  [[ $rc -eq 2 ]]
  grep -q "Gate 1 (plan confirm) failed closed" "$err_file"
  [[ "$(git -C "$prev" rev-parse HEAD)" == "$DP_SHA_A" ]]
  grep -q '^IMAGE_TAG=old-tag$' "$prev/.env"

  # Production and Preview have independently paired Riko devices.
  for data in "$prod/server/data" "$prev/server/data"; do
    python3 - "$data/hub.db" "$prod/server/data/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    production = sys.argv[1] == sys.argv[2]
    db.executemany("INSERT INTO api_keys VALUES (?, ?, ?, 'prefix', 1, NULL, 1)", [
        ("retained", "Matching owner", "matching-key"),
        ("replaced", "Changed owner", "production-key" if production else "preview-key"),
    ])
    db.execute("CREATE TABLE fleet_devices (id TEXT PRIMARY KEY, api_key_id TEXT, name TEXT, platform TEXT, token_hash TEXT UNIQUE)")
    db.execute("INSERT INTO fleet_devices VALUES (?, 'retained', 'riko', 'macOS', ?)",
               ('prod-device', 'prod-token-hash') if production else ('riko-device', 'riko-token-hash'))
    if production:
        db.execute("INSERT INTO service_config VALUES ('azureLlmModels', 'model-from-prod', 1)")
    else:
        db.executescript("""
            CREATE TABLE workspace_state (api_key_id TEXT, name TEXT, data TEXT, updated_at INTEGER, PRIMARY KEY(api_key_id,name));
            INSERT INTO workspace_state VALUES ('retained','device-order','{"ids":["riko-device"]}',30);
            INSERT INTO workspace_state VALUES ('replaced','shell','{"root":"old"}',31);
            CREATE TABLE workspace_transaction_clients (api_key_id TEXT, client_id TEXT, sequence INTEGER);
            INSERT INTO workspace_transaction_clients VALUES ('replaced','old-client',4);
            CREATE TABLE fleet_workspaces (api_key_id TEXT, id TEXT, name TEXT, name_key TEXT,
              is_default INTEGER, data TEXT, updated_at INTEGER, order_key TEXT,
              PRIMARY KEY (api_key_id, id), UNIQUE (api_key_id, name_key));
            CREATE INDEX fleet_workspace_order ON fleet_workspaces(api_key_id, order_key);
            CREATE TABLE fleet_workspace_clients (api_key_id TEXT, workspace_id TEXT, client_id TEXT,
              sequence INTEGER, payload_hash TEXT, PRIMARY KEY (api_key_id, workspace_id, client_id));
            INSERT INTO fleet_workspaces VALUES
              ('retained', 'old-link', 'Old default', 'old default', 1, '{"root":{"id":"pane"}}', 50, 'z'),
              ('retained', 'first-tab', 'First', 'first', 0, NULL, 40, 'a'),
              ('replaced', 'private-link', 'Private', 'private', 1, NULL, 40, 'a');
            INSERT INTO fleet_workspace_clients VALUES ('retained', 'old-link', 'client', 5, 'hash');
        """)
PYTEST
  done
  local gated="$root/unclassified.db"
  cp "$prev/server/data/hub.db" "$gated"
  python3 - "$gated" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('CREATE TABLE unclassified (id INTEGER)')
PYTEST
  if python3 "$REPO_ROOT/deploy/scripts/preview-data.py" check "$gated" "$prod/server/data/hub.db" > "$root/gated.out" 2>&1; then
    echo 'Unclassified table did not stop Preview refresh' >&2; exit 1
  fi
  assert_file_contains "$root/gated.out" 'contains unclassified tables: unclassified'
  # Spec 63 compatibility: production instances may still carry the retired
  # device_compat_enrollments table (it drops only in the .8 migration), so
  # its presence must pass the refresh audit, not stop the deployment.
  local legacy_compat="$root/legacy-compat.db"
  cp "$prod/server/data/hub.db" "$legacy_compat"
  python3 - "$legacy_compat" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('CREATE TABLE device_compat_enrollments (id TEXT PRIMARY KEY, token_hash TEXT, name_hint TEXT, created_at INTEGER, used_at INTEGER, device_id TEXT)')
PYTEST
  if ! python3 "$REPO_ROOT/deploy/scripts/preview-data.py" check "$prev/server/data/hub.db" "$legacy_compat" > "$root/legacy-compat.out" 2>&1; then
    echo 'Retired device_compat_enrollments in production stopped Preview refresh' >&2
    cat "$root/legacy-compat.out" >&2; exit 1
  fi
  prod_fp_before="$(deploy_preview_prod_fp "$prod")"
  local mislabeled_fleet="$root/mislabeled-fleet"
  mkdir "$mislabeled_fleet"
  cp "$prod/server/data/hub.db" "$mislabeled_fleet/hub.db"
  cp "$REPO_ROOT/deploy/migrations/data/VERSION" "$mislabeled_fleet/DATA_VERSION"
  rc=0
  "$REPO_ROOT/deploy/scripts/migrate-data.sh" --data-dir "$mislabeled_fleet" > "$root/mislabeled.out" 2>&1 || rc=$?
  [[ $rc -ne 0 ]]
  assert_file_contains "$root/mislabeled.out" 'incompatible fleet_workspaces schema'
  local legacy_fleet="$root/legacy-fleet"
  mkdir "$legacy_fleet"
  cp "$prev/server/data/hub.db" "$legacy_fleet/hub.db"
  printf '20260702.0\n' > "$legacy_fleet/DATA_VERSION"
  "$REPO_ROOT/deploy/scripts/migrate-data.sh" --data-dir "$legacy_fleet"
  python3 - "$legacy_fleet/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT id, position FROM fleet_workspaces WHERE api_key_id = 'retained' ORDER BY position").fetchall() == [("first-tab", 0), ("old-link", 1)]
    assert "order_key" not in {column[1] for column in db.execute("PRAGMA table_info(fleet_workspaces)")}
    db.execute('SELECT continuation_token_hash, tailnet_key_box, tailnet_key_expires_at, tailnet_recovering, finalize_token_box FROM engine_enrollments').fetchall()
    db.execute("INSERT INTO tailnet_node_retirements VALUES ('42', 'tag:engine', 100)")
PYTEST
  # Upgrade an actual .11 shape with existing Fleet credentials and pending tokens.
  local pre_confirmation="$root/pre-confirmation"
  mkdir "$pre_confirmation"
  cp "$legacy_fleet/hub.db" "$pre_confirmation/hub.db"
  printf '20260702.11\n' > "$pre_confirmation/DATA_VERSION"
  python3 - "$pre_confirmation/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('DROP INDEX idx_fleet_staged_token')
    db.execute('ALTER TABLE fleet_enrollments DROP COLUMN staged_token_hash')
    db.execute("INSERT INTO fleet_enrollments (id, api_key_id, token_hash, tag, created_at) VALUES ('pending', 'retained', 'enroll-hash', 'tag:fleet-a', 1)")
    db.execute("UPDATE fleet_devices SET token_hash = 'current-hash' WHERE id = 'riko-device'")
PYTEST
  "$REPO_ROOT/deploy/scripts/migrate-data.sh" --data-dir "$pre_confirmation"
  python3 - "$pre_confirmation/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT token_hash, staged_token_hash FROM fleet_enrollments WHERE id = 'pending'").fetchone() == ('enroll-hash', None)
    assert db.execute("SELECT token_hash FROM fleet_devices WHERE id = 'riko-device'").fetchone() == ('current-hash',)
PYTEST
  # Production stays on the pre-enrollment schema while Preview already
  # owes a node logout. Refresh must retain that Preview-owned work.
  python3 "$REPO_ROOT/deploy/scripts/preview-data.py" refresh "$legacy_fleet/hub.db" "$prod/server/data/hub.db"
  python3 - "$legacy_fleet/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute('SELECT key_id, tag, not_before FROM tailnet_node_retirements').fetchall() == [('42', 'tag:engine', 100)]
PYTEST

  mkdir -p "$backup_root"/pre-{cleanup-20261102T162746Z,fleet-recovery-20261202T201322Z-huytgi28,riko-restore-20261208T032942Z-p30qfhm7,refresh-20261101T000000Z}
  mkdir "$backup_root/unrelated"
  ln -s "$backup_root/unrelated" "$backup_root/pre-refresh-20260101T000000Z"

  # Full scripted deploy: candidate commit, required Pi capability, data refresh from prod.
  rc=0; err_file="$root/full.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" \
    --approve-gate1 0.1.1-preview.20260901.deadbeef \
    --data-refresh auto --pi-searxng-bundle 1 \
    --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  assert_file_not_contains "$err_file" 'compose: command not found'
  [[ "$(git -C "$prev" rev-parse HEAD)" == "$DP_SHA_B" ]]
  grep -q '^IMAGE_TAG=v0.1.1-preview.20260901.deadbeef$' "$prev/.env"
  for key in PI_AGENT_CONTAINER_NAME PI_AGENT_INTERNAL_TOKEN PI_SEARXNG_BASE_URL; do
    [[ "$(grep -c "^${key}=" "$prev/.env")" -eq 1 ]]
  done
  assert_file_not_contains "$prev/.env" "PI_AGENT_ENABLED"
  assert_file_not_contains "$prev/.env" "PI_AGENT_DEFAULT_MODE_ENABLED"
  grep -q '^PI_AGENT_CONTAINER_NAME=ai-proxy-hub-preview-pi-agent$' "$prev/.env"
  assert_file_not_contains "$prev/.env" "PI_AGENT_BASE_URL="
  for key in TRUST_PROXY GITHUB_COPILOT_ENABLED FOUNDRY_IMAGE_KEY FOUNDRY_IMAGE_DEPLOYMENT CHAT_MODELS H3_COMFYUI_BASE_URL COMFYUI_OPS_TOKEN; do
    assert_file_not_contains "$prev/.env" "${key}="
  done
  grep -q '^SESSION_SECRET=keep-me$' "$prev/.env"
  grep -q '^TRUSTED_LAN_MODE=0$' "$prev/.env"
  grep -Eq '^PI_AGENT_INTERNAL_TOKEN=[0-9a-f]{64}$' "$prev/.env"
  grep -q '^PI_SEARXNG_BASE_URL=http://ai-proxy-hub:8080$' "$prev/.env"
  grep -q '^HOST_PORT=4003$' "$prev/.env"
  local deploy_log
  deploy_log="$(find "$svc/ai-proxy-hub-preview-deploy-logs" -maxdepth 1 \
    -type f -name 'preview-deploy-*.log' -print | sort | tail -1)"
  [[ -f "$deploy_log" ]]
  grep -Eq '^@timing end phase=preview.data.backup_existing status=0 elapsed_seconds=[0-9]+' "$deploy_log"
  grep -Eq '^@timing end phase=preview.data.preflight status=0 elapsed_seconds=[0-9]+' "$deploy_log"
  grep -Eq '^@timing end phase=preview.data.migrate status=0 elapsed_seconds=[0-9]+' "$deploy_log"
  grep -Eq '^@timing end phase=preview.data.refresh_allowlist status=0 elapsed_seconds=[0-9]+' "$deploy_log"
  grep -Eq '^@timing end phase=remote.total status=0 elapsed_seconds=[0-9]+' "$deploy_log"
  ! grep -Fq "$(grep '^PI_AGENT_INTERNAL_TOKEN=' "$prev/.env" | cut -d= -f2)" "$deploy_log"
  grep -Fq "$svc/ai-proxy-hub-preview-deploy-logs" <<<"$out"
  python3 - "$svc/ai-proxy-hub-preview-deploy-logs" "$deploy_log" <<'PY'
import os, stat, sys
directory, filename = sys.argv[1:]
assert stat.S_IMODE(os.stat(directory).st_mode) == 0o700
assert stat.S_IMODE(os.stat(filename).st_mode) == 0o600
PY
  find "$prev" -maxdepth 1 -type f -name '.env.*.bak' | grep -q .
  find "$backup_root" -maxdepth 1 -type d -name 'pre-refresh-*' | grep -q .
  [[ -f "$prev/server/data/hub.db" ]]
  [[ -f "$prev/server/data/credentials.json" ]]
  [[ "$(cat "$prev/server/data/credentials.json")" == "preview credentials" ]]
  python3 - "$prev/server/data/hub.db" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
rows = db.execute("SELECT sid, data FROM sessions ORDER BY sid").fetchall()
assert {row[0] for row in rows} == {"preview-session", "expired-preview-session"}, rows
configs = dict(db.execute("SELECT key, value FROM service_config").fetchall())
assert configs == {"breezeTtsBaseUrl": "http://host.docker.internal:17860", "preview-only-service": "keep-preview-only", "azureLlmModels": "model-from-prod"}, configs
db.close()
PY
  [[ "$(cat "$prev/server/data/DATA_VERSION")" == "$(cat "$REPO_ROOT/deploy/migrations/data/VERSION")" ]]
  python3 - "$prev/server/data/hub.db" <<'PYTEST'
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("SELECT id, api_key_id, name, platform, token_hash FROM fleet_devices").fetchall() == [
        ("riko-device", "retained", "riko", "macOS", None)]
    assert db.execute("SELECT api_key_id, id, is_default, data, position FROM fleet_workspaces WHERE api_key_id = 'retained' ORDER BY position").fetchall() == [
        ("retained", "first-tab", 0, None, 0), ("retained", "old-link", 1, '{"root":{"id":"pane"}}', 1),
    ]
    assert db.execute("SELECT * FROM fleet_device_order").fetchall() == [('retained', '{"ids":["riko-device"]}', 30)]
    assert db.execute("SELECT key_hash FROM api_keys WHERE id='replaced'").fetchone() == ('preview-key',)
    assert db.execute("SELECT workspace_id, sequence FROM fleet_workspace_clients WHERE client_id='client'").fetchall() == [('old-link', 5)]
    assert db.execute("SELECT w.is_default,w.data,c.sequence FROM fleet_workspaces w JOIN fleet_workspace_clients c ON w.api_key_id=c.api_key_id AND w.id=c.workspace_id WHERE c.client_id='old-client'").fetchone() == (0, '{"root":"old"}', 4)
    assert not db.execute("SELECT 1 FROM sqlite_master WHERE name IN ('workspace_state','workspace_transaction_clients')").fetchone()
PYTEST
  [[ ! -e "$prev/server/data/sentinel.txt" ]]
  [[ -f "$prev/server/data/DATA_VERSION" ]]
  # cp-basename regression: content must land inside server/data, never a
  # stray top-level data/ dir (the admin-ENOENT incident).
  [[ ! -e "$prev/data" ]]
  # Production is read-only: byte-identical file tree after the deploy.
  [[ "$(deploy_preview_prod_fp "$prod")" == "$prod_fp_before" ]]

  # Idempotent re-deploy of the same candidate: env keys stay single, the
  # existing token is kept, a second data backup is produced.
  token="$(grep '^PI_AGENT_INTERNAL_TOKEN=' "$prev/.env" | cut -d= -f2)"
  sleep 1
  rc=0; err_file="$root/rerun.err"
  out="$(env PROD_HEALTH_URL="file://$root/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" \
    --approve-gate1 0.1.1-preview.20260901.deadbeef \
    --data-refresh auto --pi-searxng-bundle 1 \
    --repo-dir "$ws" "${common[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  [[ "$(grep '^PI_AGENT_INTERNAL_TOKEN=' "$prev/.env" | cut -d= -f2)" == "$token" ]]
  for key in PI_AGENT_CONTAINER_NAME PI_AGENT_INTERNAL_TOKEN PI_SEARXNG_BASE_URL; do
    [[ "$(grep -c "^${key}=" "$prev/.env")" -eq 1 ]]
  done
  grep -q '^IMAGE_TAG=v0.1.1-preview.20260901.deadbeef$' "$prev/.env"
  [[ "$(find "$backup_root" -maxdepth 1 -type d -name 'pre-refresh-*' | wc -l | tr -d ' ')" -eq 2 ]]
  [[ "$(find "$backup_root" -maxdepth 1 -type d -name 'pre-*' | wc -l | tr -d ' ')" -eq 5 ]]
  [[ ! -e "$backup_root/pre-refresh-20261101T000000Z" ]]
  [[ -d "$backup_root/unrelated" && -L "$backup_root/pre-refresh-20260101T000000Z" ]]

  # --data-refresh keep: back up and migrate the existing Preview, without copying production.
  local root_g="$TMP_ROOT/deploy-preview-keep"
  seed_deploy_preview_env "$root_g"
  local prev_g="$root_g/svc/ai-proxy-hub-preview"
  local common_g=(--ssh-bin "$root_g/bin/fakessh" --ssh-target local --service-root "$root_g/svc"
                  --no-prod-wal-checkpoint --skip-docker)
  rc=0; err_file="$root_g/keep.err"
  out="$(env PROD_HEALTH_URL="file://$root_g/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" \
    --approve-gate1 0.1.1-preview.20260901.deadbeef \
    --data-refresh keep --pi-searxng-bundle 1 \
    --repo-dir "$root_g/ws" "${common_g[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  [[ "$(git -C "$prev_g" rev-parse HEAD)" == "$DP_SHA_B" ]]
  grep -q '^IMAGE_TAG=v0.1.1-preview.20260901.deadbeef$' "$prev_g/.env"
  local keep_backups=("$root_g/svc/ai-proxy-hub-preview-data-backups"/pre-refresh-*)
  [[ ${#keep_backups[@]} -eq 1 && -d "${keep_backups[0]}" ]]
  [[ "$(cat "${keep_backups[0]}/DATA_VERSION")" == 20260702.0 ]]
  [[ -s "${keep_backups[0]}/hub.db" ]]
  [[ "$(cat "$prev_g/server/data/DATA_VERSION")" == "$(cat "$REPO_ROOT/deploy/migrations/data/VERSION")" ]]
  [[ ! -e "$prev_g/server/data/sentinel.txt" ]]
  [[ "$(cat "$prev_g/server/data/credentials.json")" == "preview credentials" ]]

  # Corrupted production hub.db: integrity check fails closed (non-zero, db error).
  local root_h="$TMP_ROOT/deploy-preview-bad"
  seed_deploy_preview_env "$root_h"
  local prod_h="$root_h/svc/ai-proxy-hub"
  local common_h=(--ssh-bin "$root_h/bin/fakessh" --ssh-target local --service-root "$root_h/svc"
                  --no-prod-wal-checkpoint --skip-docker)
  local fail_root="$root_h/svc/ai-proxy-hub-preview-data-backups"
  mkdir -p "$fail_root"/pre-refresh-2025010{1,2,3,4,5,6}T000000Z
  printf 'definitely not a sqlite database\n' > "$prod_h/server/data/hub.db"
  rc=0; err_file="$root_h/bad.err"
  out="$(env PROD_HEALTH_URL="file://$root_h/prod-health.json" "$script" \
    --candidate-commit "$DP_SHA_B" \
    --approve-gate1 0.1.1-preview.20260901.deadbeef \
    --data-refresh auto --pi-searxng-bundle 1 \
    --repo-dir "$root_h/ws" "${common_h[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -ne 0 ]]
  grep -q "not a database" "$err_file" || grep -q "not a database" <<<"$out"
  [[ -d "$fail_root/pre-refresh-20250101T000000Z" ]]

  # Rollback: back to the previous candidate commit, .env from the newest
  # .env.*.bak (i.e. pre-deploy state), including the original Pi base URL.
  local root_i="$TMP_ROOT/deploy-preview-rollback"
  seed_deploy_preview_env "$root_i"
  local prev_i="$root_i/svc/ai-proxy-hub-preview"
  printf 'services: {}\n' > "$prev_i/docker-compose.yml"
  cp "$prev_i/.env" "$root_i/original.env"
  local common_i=(--ssh-bin "$root_i/bin/fakessh" --ssh-target local --service-root "$root_i/svc"
                  --no-prod-wal-checkpoint --skip-docker)
  local a_i
  local b_i
  a_i="$DP_SHA_A"
  b_i="$DP_SHA_B"
  rc=0; err_file="$root_i/deploy.err"
  out="$(env PROD_HEALTH_URL="file://$root_i/prod-health.json" "$script" \
    --candidate-commit "$b_i" \
    --approve-gate1 0.1.1-preview.20260901.deadbeef \
    --data-refresh auto --pi-searxng-bundle 1 \
    --repo-dir "$root_i/ws" "${common_i[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  grep -Eq '^PI_AGENT_INTERNAL_TOKEN=[0-9a-f]{64}$' "$prev_i/.env"
  rc=0; err_file="$root_i/rollback.err"
  out="$(env PROD_HEALTH_URL="file://$root_i/prod-health.json" "$script" \
    --rollback --preview-commit "$a_i" --approve-rollback "$a_i" \
    --repo-dir "$root_i/ws" "${common_i[@]}" 2>"$err_file")" || rc=$?
  [[ $rc -eq 0 ]]
  [[ "$(git -C "$prev_i" rev-parse HEAD)" == "$a_i" ]]
  grep -q '^IMAGE_TAG=old-tag$' "$prev_i/.env"
  cmp "$root_i/original.env" "$prev_i/.env"
  find "$prev_i" -maxdepth 1 -type f -name '.env.rollback-*' | grep -q .
}

test_verify_online_deployment_version_gate() {
  local script="$REPO_ROOT/deploy/scripts/verify-online-deployment.sh"
  bash -n "$script"
  assert_file_contains "$script" "--expect-version"
  assert_file_contains "$script" "version does not match"

  # Behavior proof: a hub-shaped stub server (http + --allow-http) must pass
  # with a matching --expect-version and fail with a mismatch.
  local root="$TMP_ROOT/verify-ver"
  mkdir -p "$root"
  cat > "$root/stub_server.py" <<'PY'
import http.server
import json
import socket
import sys

s = socket.socket()
s.bind(("127.0.0.1", 0))
port = s.getsockname()[1]
s.close()

Q = chr(39)
BUNDLE = ("(function(){var loginCard=%slogin-card%s;var keyField=%scpx_%s;"
          "var hint=%s?key=...%s;void loginCard;void keyField;void hint;})();") % (Q, Q, Q, Q, Q, Q)
FORM = '<form action="/admin/login" method="post"><input name="username"><input name="password"></form>'
APP = '<html><head><script src="/app/assets/inline.js"></script></head><body></body></html>'

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, status, body, headers=None, content_type="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        if isinstance(body, str):
            body = body.encode()
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            health = {"ok": True, "version": "9.8.7"}
            self._send(200, json.dumps(health))
        elif self.path in ("/admin", "/admin/"):
            self._send(302, "", headers={"Location": "/admin/login"}, content_type="text/html")
        elif self.path == "/admin/login":
            self._send(200, FORM, content_type="text/html")
        elif self.path in ("/app", "/app/"):
            self._send(200, APP, content_type="text/html")
        elif self.path == "/app/assets/inline.js":
            self._send(200, BUNDLE, content_type="application/javascript")
        elif self.path.startswith("/api/"):
            self._send(401, json.dumps({"error": "unauthorized"}))
        else:
            self._send(404, json.dumps({"error": "not found"}))

print(port, flush=True)
http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
PY
  local server_pid
  python3 "$root/stub_server.py" > "$root/stub.port" 2>/dev/null &
  server_pid=$!
  for _ in $(seq 1 25); do
    if curl --silent --output /dev/null --connect-timeout 1 --max-time 1 "http://127.0.0.1:$(head -n1 "$root/stub.port" 2>/dev/null || echo 0)/health" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  local port
  port="$(head -n1 "$root/stub.port" | tr -d '[:space:]')"
  local base="http://127.0.0.1:$port"
  "$script" --base-url "$base" --allow-http --expect-version 9.8.7 >/dev/null 2>&1 || {
    echo "verify: must pass on matching --expect-version" >&2; exit 1; }
  if "$script" --base-url "$base" --allow-http --expect-version 9.8.9 >/dev/null 2>&1; then
    echo "verify: must fail on --expect-version mismatch" >&2; exit 1; fi
  kill "$server_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true
}

test_backup_prod_archive_integrity() {
  local script="$REPO_ROOT/deploy/scripts/backup-prod.sh"
  bash -n "$script"
  assert_file_contains "$script" "verify_archive()"
  assert_file_contains "$script" "gzip -t"
  assert_file_contains "$script" "tar -tzf"

  # Prune sanity: 5 seeded archives + 1 fresh -> newest 5 kept.
  local service_root="$TMP_ROOT/backup-integrity"
  local prod="$service_root/ai-proxy-hub-prod"
  mkdir -p "$prod/server/data"
  printf 'archive-marker-abc123\n' > "$prod/server/data/value.txt"
  printf 'COMPOSE_PROJECT_NAME=ai-proxy-hub-prod\n' > "$prod/.env"
  printf 'services: {}\n' > "$prod/docker-compose.yml"
  local legacy="$service_root/ai-proxy-hub-prod-backups" i
  mkdir "$legacy"
  for i in 1 2 3 4 5; do
    printf 'seed' > "$legacy/ai-proxy-hub-prod-backup-2026010$i-000000.tar.gz"
  done
  printf 'seed' > "$service_root/ai-proxy-hub-prod-backup-20260106-000000.tar.gz"
  touch "$legacy/ai-proxy-hub-prod-backup-20260101-000000.tar.gz"
  ln -s "$prod/.env" "$legacy/ai-proxy-hub-prod-backup-20260131-000000.tar.gz"
  local backup
  backup="$(BACKUP_KEEP=99 "$script" --service-root "$service_root" --prod-dir-name ai-proxy-hub-prod)"
  [[ -f "$backup" ]]
  tar -tzf "$backup" | grep -q 'server/data/value.txt'
  [[ "$(find "$service_root" -type f -name 'ai-proxy-hub-prod-backup-*.tar.gz' | wc -l | tr -d ' ')" -eq 5 ]]
  [[ ! -e "$legacy/ai-proxy-hub-prod-backup-20260101-000000.tar.gz" ]]
  [[ ! -e "$legacy/ai-proxy-hub-prod-backup-20260102-000000.tar.gz" ]]
  [[ -L "$legacy/ai-proxy-hub-prod-backup-20260131-000000.tar.gz" ]]
  [[ "$backup" == "$service_root/ai-proxy-hub-prod-backup-"* ]]

  # verify_archive() unit: fresh archive passes; a corrupted archive fails closed.
  local fn="$TMP_ROOT/verify_archive.sh"
  sed -n '/^verify_archive()/,/^}/p' "$script" > "$fn"
  [[ -s "$fn" ]]
  local rc=0
  bash -c "source '$fn'; verify_archive '$backup'" || rc=$?
  [[ $rc -eq 0 ]]
  local broken="$service_root/broken.tar.gz"
  head -c 100 "$backup" > "$broken"
  rc=0
  bash -c "source '$fn'; verify_archive '$broken'" || rc=$?
  [[ $rc -ne 0 ]]
}


test_deploy_release_to_prod_postdeploy_gate_and_hygiene() {
  local script="$REPO_ROOT/deploy/scripts/deploy-release-to-prod.sh"
  bash -n "$script"

  local fn_release_version="$TMP_ROOT/release-version.sh"
  sed -n '/^release_version_from_tag()/,/^}/p' "$script" > "$fn_release_version"
  [[ -s "$fn_release_version" ]]
  [[ "$(bash -c "source '$fn_release_version'; release_version_from_tag v0.8.14")" == "0.8.14" ]]
  [[ "$(bash -c "source '$fn_release_version'; release_version_from_tag 0.8.14")" == "0.8.14" ]]

  assert_file_contains "$script" "deploy_postdeploy_gate()"
  assert_file_contains "$script" "check_disk_space"
  assert_file_contains "$script" "prune_failed_dirs"
  assert_file_contains "$script" "postdeploy verification failed; restoring previous production"

  local root="$TMP_ROOT/postgate"
  mkdir -p "$root/data" && rm -rf "$root/data"
  local good_ver="$root/good.sh"
  local bad_ver="$root/bad.sh"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$good_ver"
  printf '#!/usr/bin/env bash\nexit 1\n' > "$bad_ver"
  chmod +x "$good_ver" "$bad_ver"
  local fn_gate="$root/gate.sh"
  sed -n '/^deploy_postdeploy_gate()/,/^}/p' "$script" > "$fn_gate"
  [[ -s "$fn_gate" ]]

  # Unreachable health URL -> gate must fail (no false success). The test pins
  # fast poll settings so the negative path does not wait out the production
  # defaults (36 x 5s).
  local rc=0
  DEPLOY_VERIFY_SCRIPT="$good_ver" DEPLOY_POSTDEPLOY_POLLS=2 DEPLOY_POSTDEPLOY_SLEEP=0 \
    bash -c "source '$fn_gate'; deploy_postdeploy_gate http://127.0.0.1:1/health 0.8.13" \
    || rc=$?
  [[ $rc -ne 0 ]]

  # Health ok + correct version + verifier pass -> gate passes.
  local server_pid
  mkdir -p "$root/stub"
  printf '%s' '{"ok":true,"version":"0.8.13"}' > "$root/stub/health"
  port="$(python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)"
  ( cd "$root/stub" && exec python3 -m http.server "$port" --bind 127.0.0.1 ) &
  server_pid=$!
  sleep 1
  # When the optional verifier override is absent, derive the public URL from
  # the production .env instead of aborting under `set -u`.
  mkdir -p "$root/prod"
  printf 'PUBLIC_DOMAIN=127.0.0.1:%s\n' "$port" > "$root/prod/.env"
  rc=0
  PROD_DIR="$root/prod" DEPLOY_VERIFY_SCRIPT="$good_ver" \
    DEPLOY_POSTDEPLOY_POLLS=2 DEPLOY_POSTDEPLOY_SLEEP=0 \
    bash -c "set -u; PROD_DIR='$root/prod'; source '$fn_gate'; unset DEPLOY_VERIFY_BASE_URL; deploy_postdeploy_gate http://127.0.0.1:$port/health 0.8.13" \
    || rc=$?
  [[ $rc -eq 0 ]]
  rc=0
  DEPLOY_VERIFY_SCRIPT="$good_ver" DEPLOY_VERIFY_BASE_URL="http://127.0.0.1:$port" \
    DEPLOY_POSTDEPLOY_POLLS=2 DEPLOY_POSTDEPLOY_SLEEP=0 \
    bash -c "source '$fn_gate'; deploy_postdeploy_gate http://127.0.0.1:$port/health 0.8.13" \
    || rc=$?
  [[ $rc -eq 0 ]]
  # correct URL but version mismatch -> fails even with a passing verifier.
  rc=0
  DEPLOY_VERIFY_SCRIPT="$good_ver" DEPLOY_POSTDEPLOY_POLLS=3 DEPLOY_POSTDEPLOY_SLEEP=0 \
    bash -c "source '$fn_gate'; deploy_postdeploy_gate http://127.0.0.1:$port/health 0.8.12" \
    || rc=$?
  [[ $rc -ne 0 ]]
  # correct version but verifier fails -> fails.
  rc=0
  DEPLOY_VERIFY_SCRIPT="$bad_ver" DEPLOY_VERIFY_BASE_URL="http://127.0.0.1:$port" \
    DEPLOY_POSTDEPLOY_POLLS=2 DEPLOY_POSTDEPLOY_SLEEP=0 \
    bash -c "source '$fn_gate'; deploy_postdeploy_gate http://127.0.0.1:$port/health 0.8.13" \
    || rc=$?
  [[ $rc -ne 0 ]]
  kill "$server_pid" 2>/dev/null || true
  wait "$server_pid" 2>/dev/null || true

  # prune_failed_dirs keeps only the newest failed-* roots.
  local fn_prune="$root/prune.sh"
  sed -n '/^prune_failed_dirs()/,/^}/p' "$script" > "$fn_prune"
  [[ -s "$fn_prune" ]]
  local pdir="$root/prune"
  mkdir -p "$pdir"
  mkdir -p "$pdir/ai-proxy-hub-prod.failed-20260101-000000" "$pdir/ai-proxy-hub-prod.failed-20260102-000000" "$pdir/ai-proxy-hub-prod.failed-20260103-000000"
  bash -c "source '$fn_prune'; prune_failed_dirs '$pdir' ai-proxy-hub-prod 1"
  [[ -d "$pdir/ai-proxy-hub-prod.failed-20260103-000000" ]]
  local kept
  kept="$(find "$pdir" -maxdepth 1 -type d -name 'ai-proxy-hub-prod.failed-*' | wc -l | tr -d ' ')"
  [[ "$kept" -eq 1 ]]

  # check_disk_space: honors the injected minimum and names the cleanup targets.
  # check_disk_space depends on the single-line human_bytes helper, so source
  # both from the script.
  local fn_disk="$root/disk.sh"
  sed -n '/^check_disk_space()/,/^}/p' "$script" > "$fn_disk"
  grep '^human_bytes() ' "$script" >> "$fn_disk"
  [[ -s "$fn_disk" ]]
  grep -q 'human_bytes' "$fn_disk"
  local disk_root="$root/disk"
  mkdir -p "$disk_root"
  local out rc
  out=""
  rc=0
  out="$(bash -c "source '$fn_disk'; SERVICE_ROOT='$disk_root'; PROD_DIR='$disk_root'; PROD_DIR_NAME=ai-proxy-hub-prod; DEPLOY_PRECHECK_MIN_BYTES=1000000000000; check_disk_space" 2>&1)" || rc=1
  [[ $rc -ne 0 ]]
  # The over-min failure message must name the failed-production cleanup targets.
  grep -q "failed-" <<< "$out"
  out=""
  rc=0
  out="$(bash -c "source '$fn_disk'; SERVICE_ROOT='$disk_root'; PROD_DIR='$disk_root'; PROD_DIR_NAME=ai-proxy-hub-prod; DEPLOY_PRECHECK_MIN_BYTES=1; check_disk_space" 2>&1)" || rc=1
  [[ $rc -eq 0 ]]
}
test_caddy_request_body_budget() {
  local config="$REPO_ROOT/deploy/caddy/Caddyfile.example"
  assert_file_contains "$config" "max_size 100MB"
  assert_file_not_contains "$config" "max_size 30MB"
  # HTTP keeps the safeguard; WS preserves the protocol handshake in each site.
  [[ "$(grep -Fc 'header_up Connection ""' "$config")" -eq 2 ]]
  [[ "$(grep -Fc 'header_up Connection Upgrade' "$config")" -eq 2 ]]
  [[ "$(grep -Fc 'header_up Upgrade websocket' "$config")" -eq 2 ]]
  [[ "$(grep -Fc 'reverse_proxy @websocket ' "$config")" -eq 2 ]]
  assert_file_contains "$config" 'header_regexp Connection "(?i)(^|,)[ \t]*upgrade[ \t]*(,|$)"'
  assert_file_contains "$config" 'header_regexp Upgrade "(?i)^websocket$"'
  assert_file_contains "$config" 'method GET'
  [[ "$(grep -Fc 'import ai_proxy_site_common' "$config")" -eq 2 ]]
}

test_fleet_lab_bundle() {
  local bundle="$TMP_ROOT/bundle" lab="$TMP_ROOT/device" target
  local stage="$REPO_ROOT/deploy/tests/stage-fleet-gateway.sh"
  mkdir "$bundle"
  for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64 windows-amd64.exe; do
    echo "$target" > "$bundle/hub-fleet-gateway-$target"
  done
  COMPAT_LAB_GATEWAY_BIN_DIR="$bundle" bash "$stage" "$lab"
  diff -r "$bundle" "$lab/bin"
  [[ -x "$lab/bin/hub-fleet-gateway-linux-amd64" ]]
  [[ -s $lab/connect.sh ]]
  if cmp -s "$lab/connect.sh" "$REPO_ROOT/hub-fleet-gateway/connect.sh"; then return 1; fi
  : > "$bundle/hub-fleet-gateway-windows-amd64.exe"
  if COMPAT_LAB_GATEWAY_BIN_DIR="$bundle" bash "$stage" "$lab" 2>/dev/null; then return 1; fi
}

test_fleet_lab_bundle
test_caddy_request_body_budget
python3 "$REPO_ROOT/deploy/tests/caddy-websocket.test.py"
python3 "$REPO_ROOT/deploy/tests/matrix-caddy.test.py"
python3 "$REPO_ROOT/deploy/tests/matrix-backup-docker.test.py"
CADDY_TEMPLATE="$REPO_ROOT/deploy/caddy/Caddyfile.matrix.example" \
  python3 "$REPO_ROOT/deploy/tests/caddy-websocket.test.py"
node --test "$REPO_ROOT/deploy/tests/preview-rollback-health.test.cjs"
node --test "$REPO_ROOT/deploy/tests/hardware-control-verifier.test.cjs"
test_image_workspace_manifests
test_normalize_checkout_modes
test_hardware_monitor_deployment_wiring
test_hardware_control_deployment_wiring
test_hardware_control_deployment_check
test_hardware_monitor_agent_uninstall
test_hardware_legacy_layout_migration
python3 "$REPO_ROOT/deploy/tests/preview-artifacts.test.py"
python3 "$REPO_ROOT/deploy/tests/publication-scan.test.py"
test_deploy_preview_script
test_pi_agent_compose_service
test_headscale_compose_service
test_migrate_data_chains_steps
test_unversioned_migrates_legacy_storage
test_backup_and_restore_prod
test_deploy_release_to_prod_keeps_preview
test_verify_online_deployment_version_gate
test_deploy_release_to_prod_postdeploy_gate_and_hygiene
test_backup_prod_archive_integrity
test_comfyui_deployment_hardening
test_rebecca_backup_assets
test_online_deployment_verification_script
test_matrix_local_deployment_script
python3 "$REPO_ROOT/deploy/tests/preview-change-scope.test.py"
python3 "$REPO_ROOT/deploy/tests/preview-version-bump.test.py"

echo "deploy script tests passed"
