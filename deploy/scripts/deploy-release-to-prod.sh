#!/usr/bin/env bash
set -euo pipefail

# Deploy an immutable release tag through an independent production candidate.
# Preview is a long-lived validation environment: this script never reads,
# stops, rewrites, or renames the preview checkout or its container.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

SERVICE_ROOT="${SERVICE_ROOT:-$HOME/Services}"
PROD_DIR_NAME="${PROD_DIR_NAME:-ai-proxy-hub-prod}"
BACKUP_DIR="${BACKUP_DIR:-}"
RELEASE_TAG="${RELEASE_TAG:-}"
FROM_VERSION="${FROM_VERSION:-}"
TO_VERSION="${TO_VERSION:-}"
REPO_URL="${REPO_URL:-}"
TTS_SOURCE_DATA_DIR="${TTS_SOURCE_DATA_DIR:-}"
SKIP_DOCKER=0
ALLOW_MISSING_CONTROL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --service-root)
      SERVICE_ROOT="${2:-}"
      shift 2
      ;;
    --prod-dir-name)
      PROD_DIR_NAME="${2:-}"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="${2:-}"
      shift 2
      ;;
    --release-tag)
      RELEASE_TAG="${2:-}"
      shift 2
      ;;
    --from)
      FROM_VERSION="${2:-}"
      shift 2
      ;;
    --to)
      TO_VERSION="${2:-}"
      shift 2
      ;;
    --repo-url)
      REPO_URL="${2:-}"
      shift 2
      ;;
    --tts-source-data-dir)
      TTS_SOURCE_DATA_DIR="${2:-}"
      shift 2
      ;;
    --allow-missing-control)
      ALLOW_MISSING_CONTROL=1
      shift
      ;;
    --skip-docker)
      SKIP_DOCKER=1
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$RELEASE_TAG" ]]; then
  echo "--release-tag is required" >&2
  exit 2
fi

# Release tags keep the leading "v" for Git and image immutability, while the
# application metadata and /health endpoint expose the bare semver.
release_version_from_tag() {
  local tag="$1"
  printf '%s\n' "${tag#v}"
}

RELEASE_VERSION="$(release_version_from_tag "$RELEASE_TAG")"

# Test hooks (defaults match production behavior):
#   DEPLOY_PRECHECK_MIN_BYTES   total bytes the precheck requires free
#   DEPLOY_POSTDEPLOY_POLLS     health polling iterations before giving up
#   DEPLOY_POSTDEPLOY_SLEEP     seconds between health polls
#   DEPLOY_FAILED_KEEP          previous-production directories to retain
#   DEPLOY_VERIFY_SCRIPT        override online verifier path
#   DEPLOY_VERIFY_BASE_URL      override public URL for the online verifier

# Fail-fast disk precheck: require the live server/data size plus headroom
# BEFORE cloning, building, or stopping anything. Mid-swap ENOSPC was the
# root cause of the 2026-09-04 disk-full incident; the cleanup hints name the
# actual disk hogs (previous production dirs and old backups).
check_disk_space() {
  local data_dir="${PROD_DIR}/server/data"
  local data_bytes=0 free_bytes=0
  # Plain decimal output, %.0f not %d: mawk prints large products in
  # scientific notation and saturates %d at INT32_MAX, and these byte counts
  # feed integer comparisons below.
  [[ -d "$data_dir" ]] && data_bytes="$(du -sk "$data_dir" 2>/dev/null | awk '{printf "%.0f\n", $1 * 1024}' || echo 0)"
  free_bytes="$(df -k "$SERVICE_ROOT" 2>/dev/null | awk 'NR==2 {printf "%.0f\n", $4 * 1024}' || echo 0)"
  local required="${DEPLOY_PRECHECK_MIN_BYTES:-$((data_bytes + 4 * 1024 * 1024 * 1024))}"
  if [[ "$free_bytes" =~ ^[0-9]+$ ]] && [[ "$free_bytes" -gt 0 ]] && [[ "$free_bytes" -lt "$required" ]]; then
    {
      echo "not enough free disk space to deploy safely:"
      echo "  want at least $(human_bytes "$required") (production data $(human_bytes "$data_bytes") plus headroom)"
      echo "  have $(human_bytes "$free_bytes") free"
      echo "  free space by clearing '$PROD_DIR_NAME.failed-*' directories and old prod backups"
    } >&2
    exit 1
  fi
  echo "disk precheck: $(human_bytes "${free_bytes:-0}") free on $SERVICE_ROOT (need $(human_bytes "${required:-0}"))"
}

# Keep only the newest $keep previous-production directories; older ones are
# redundant with the newest production backup (deploy/SPEC.md disk hygiene).
# Directories carry a sortable UTC stamp, so name order is time order.
prune_failed_dirs() {
  local root_dir="$1" name="$2" keep="${3:-1}"
  local old_list old
  old_list="$(ls -d "$root_dir/$name.failed-"* 2>/dev/null | sort -r | tail -n +$((keep + 1)) || true)"
  while IFS= read -r old; do
    [[ -n "$old" ]] && { echo "prune previous production: $old"; rm -rf -- "$old"; }
  done <<< "$old_list"
  return 0
}

# Post-swap acceptance gate (AGENTS.md step 8, scripted): wait for the NEW
# production health endpoint to report the release version, then run the
# cookie-free online verification against the public URL. A failure here is a
# deployment failure: the caller restores the previous production directory.
deploy_postdeploy_gate() {
  local health_url="$1" expected_version="$2"
  local polls="${DEPLOY_POSTDEPLOY_POLLS:-36}"
  local poll_sleep="${DEPLOY_POSTDEPLOY_SLEEP:-5}"
  local verify_script="${DEPLOY_VERIFY_SCRIPT:-$SCRIPT_DIR/verify-online-deployment.sh}"
  local i health="" reported=""
  for ((i = 0; i < polls; i++)); do
    health="$(curl -fsS -m 10 "$health_url" 2>/dev/null || true)"
    if printf '%s' "$health" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
      reported="$(printf '%s' "$health" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
      [[ "$reported" == "$expected_version" ]] && break
      echo "postdeploy: /health reachable but wrong version (reported ${reported:-(none)}, expected $expected_version); retrying" >&2
    fi
    (( poll_sleep > 0 )) && sleep "$poll_sleep"
  done
  if ! printf '%s' "$health" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
    echo "postdeploy: production health endpoint never became ok at $health_url" >&2
    return 1
  fi
  if [[ "$reported" != "$expected_version" ]]; then
    echo "postdeploy: /health version does not match: reported ${reported:-(none)}, expected $expected_version" >&2
    return 1
  fi
  echo "postdeploy: /health ok (version $reported)"
  if [[ ! -f "$verify_script" ]]; then
    echo "postdeploy: online verifier missing: $verify_script" >&2
    return 1
  fi
  local public_url="${DEPLOY_VERIFY_BASE_URL:-}"
  if [[ -z "$public_url" && -f "$PROD_DIR/.env" ]]; then
    local domain
    domain="$(grep -E '^PUBLIC_DOMAIN=' "$PROD_DIR/.env" | head -1 | cut -d= -f2- || true)"
    if [[ -n "$domain" ]]; then public_url="https://$domain"; fi
  fi
  if [[ -z "$public_url" ]]; then
    echo "postdeploy: no public URL for online verification (set PUBLIC_DOMAIN in the production .env)" >&2
    return 1
  fi
  if ! "$verify_script" --base-url "$public_url" --expect-version "$expected_version"; then
    echo "postdeploy: online verification failed at $public_url" >&2
    return 1
  fi
  echo "postdeploy: online verification passed ($public_url)"
  return 0
}

# Hardware mode control lives in the instance-owned runtime directory, which
# deployment never creates or copies from Preview, so a release can roll out
# with the mode switch silently absent on Production while telemetry still
# looks healthy. Check the running container's own view: monitor configured but
# control absent, or a configured controller unreachable, fails before anything
# is stopped. --allow-missing-control is the explicit opt-out for an instance
# that intentionally does not control modes.
check_hardware_control() {
  local stage="$1"
  if [[ "$SKIP_DOCKER" -eq 1 ]]; then
    echo "hardware control ($stage): skipped with --skip-docker"
    return 0
  fi
  if [[ ! -f "$SCRIPT_DIR/verify-hardware-control.cjs" ]]; then
    echo "hardware control ($stage): verifier missing next to this script: $SCRIPT_DIR" >&2
    return 1
  fi
  local container running
  container="$(grep -E '^CONTAINER_NAME=' "$PROD_DIR/.env" | head -1 | cut -d= -f2-)"
  if [[ -z "$container" ]]; then
    echo "hardware control ($stage): no CONTAINER_NAME in $PROD_DIR/.env" >&2
    return 1
  fi
  running="$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null || echo false)"
  if [[ "$running" != "true" ]]; then
    echo "hardware control ($stage): skipped, $container is not running"
    return 0
  fi
  local args=()
  if [[ "$ALLOW_MISSING_CONTROL" -eq 1 ]]; then args+=(--allow-missing-control); fi
  local report status=0
  report="$(docker exec -i "$container" node --disable-warning=ExperimentalWarning - "${args[@]}" \
      < "$SCRIPT_DIR/verify-hardware-control.cjs" 2>&1)" || status=$?
  printf '%s\n' "$report" | sed "s/^/hardware control ($stage): /"
  if [[ "$status" -ne 0 ]]; then
    echo "hardware control check failed ($stage)" >&2
    return 1
  fi
  return 0
}

# Swap the previous production back in when the post-deploy gate fails.
restore_previous_production() {
  local failed_dir="$1"
  echo "restoring previous production: $failed_dir" >&2
  rm -rf -- "$PROD_DIR"
  mv "$failed_dir" "$PROD_DIR" || { echo "restoration move failed: $failed_dir -> $PROD_DIR" >&2; exit 1; }
  (cd "$PROD_DIR" && docker compose up -d) || { echo "restored production failed to start" >&2; exit 1; }
}

# Human-readable byte sizes for the precheck reporting.
human_bytes() { local b="${1:-0}"; awk -v b="$b" 'BEGIN { if (b >= 1073741824) printf "%.1fG", b/1073741824; else if (b >= 1048576) printf "%.1fM", b/1048576; else if (b >= 1024) printf "%.1fK", b/1024; else printf "%d", b; }'; }

if [[ -z "$BACKUP_DIR" ]]; then
  BACKUP_DIR="$SERVICE_ROOT"
fi

PROD_DIR="$SERVICE_ROOT/$PROD_DIR_NAME"
if [[ ! -d "$PROD_DIR" ]]; then
  echo "production directory not found: $PROD_DIR" >&2
  exit 1
fi
if [[ ! -f "$PROD_DIR/.env" ]]; then
  echo "production .env not found: $PROD_DIR/.env" >&2
  exit 1
fi
if [[ -z "$REPO_URL" ]]; then
  REPO_URL="$(git -C "$PROD_DIR" remote get-url origin 2>/dev/null || true)"
fi
if [[ -z "$REPO_URL" ]]; then
  echo "--repo-url is required when production has no origin remote" >&2
  exit 1
fi

# Data versions are DATA-COMPATIBILITY versions (form YYYYMMDD.N, stored in
# server/data/DATA_VERSION and deploy/migrations/data/VERSION), NOT app
# versions. Passing app versions here makes migrate-data.sh fail with
# "invalid data version" (observed 2026-09-04). When --from/--to are omitted
# they are auto-detected below from the two sidecar files, which is the
# recommended invocation.
detect_data_version() {
  local sidecar="$1"
  if [[ -f "$sidecar" ]]; then
    cat "$sidecar"
  else
    echo "unversioned"
  fi
}

require_env_key() {
  local file="$1"
  local key="$2"
  local count
  count="$(grep -Ec "^${key}=" "$file" || true)"
  if [[ "$count" != "1" ]]; then
    echo "$file must contain exactly one $key= entry" >&2
    exit 1
  fi
}

set_env_key() {
  local file="$1"
  local key="$2"
  local value="$3"
  require_env_key "$file" "$key"
  python3 - "$file" "$key" "$value" <<'PY'
import sys
path, key, value = sys.argv[1:]
lines = open(path, "r", encoding="utf-8").read().splitlines()
with open(path, "w", encoding="utf-8") as handle:
    for line in lines:
        if line.startswith(key + "="):
            handle.write(f"{key}={value}\n")
        else:
            handle.write(line + "\n")
PY
}

mkdir -p "$SERVICE_ROOT" "$BACKUP_DIR"
CANDIDATE_DIR="$(mktemp -d "$SERVICE_ROOT/.${PROD_DIR_NAME}.candidate.XXXXXX")"
PROD_STOPPED=0
CANDIDATE_MOVED=0

cleanup() {
  local status=$?
  if [[ "$CANDIDATE_MOVED" -eq 0 && -d "$CANDIDATE_DIR" ]]; then
    rm -rf -- "$CANDIDATE_DIR"
  fi
  if [[ "$status" -ne 0 && "$PROD_STOPPED" -eq 1 && "$CANDIDATE_MOVED" -eq 0 && "$SKIP_DOCKER" -eq 0 ]]; then
    echo "deployment failed before the directory switch; restarting existing production" >&2
    (cd "$PROD_DIR" && docker compose up -d) || true
  fi
  exit "$status"
}
trap cleanup EXIT

# Disk-space precheck runs before the clone/build: the deploy keeps a
# candidate repo copy, a production backup, and the previous production
# directory on the filesystem hosting <service-root>. Backups and stale
# previous-production directories filled that disk mid-deploy ("No space
# left on device", observed 2026-09-04); fail fast instead.
check_disk_space
check_hardware_control predeploy


git clone --quiet --no-checkout "$REPO_URL" "$CANDIDATE_DIR"
git -C "$CANDIDATE_DIR" checkout --quiet --detach "refs/tags/$RELEASE_TAG"
ACTUAL_TAG="$(git -C "$CANDIDATE_DIR" describe --tags --exact-match 2>/dev/null || true)"
if [[ "$ACTUAL_TAG" != "$RELEASE_TAG" ]]; then
  echo "candidate is not checked out at $RELEASE_TAG; found ${ACTUAL_TAG:-none}" >&2
  exit 1
fi

FROM_VERSION="${FROM_VERSION:-$(detect_data_version "$PROD_DIR/server/data/DATA_VERSION")}"
TO_VERSION="${TO_VERSION:-$(detect_data_version "$CANDIDATE_DIR/deploy/migrations/data/VERSION")}"
echo "data migration: ${FROM_VERSION} -> ${TO_VERSION}"

# Production owns its runtime configuration. Copy it unchanged, then update
# only the release-derived image tag; never promote preview credentials.
cp -p "$PROD_DIR/.env" "$CANDIDATE_DIR/.env"
require_env_key "$CANDIDATE_DIR/.env" "IMAGE_TAG"
set_env_key "$CANDIDATE_DIR/.env" "IMAGE_TAG" "$RELEASE_TAG"
# Remove retired provider overrides and the retired hosted Agent Compose
# overlay from the candidate only. Leave the original rollback env intact.
python3 - "$CANDIDATE_DIR/.env" <<'PY'
import sys
path = sys.argv[1]
retired = {
    "CHAT_MODELS",
    "COMFYUI_BASE_URL",
    "COMFYUI_OPS_BASE_URL",
    "COMFYUI_OPS_TOKEN",
    "FOUNDRY_IMAGE_DEPLOYMENT",
    "FOUNDRY_IMAGE_ENDPOINT",
    "FOUNDRY_IMAGE_KEY",
    "H3_COMFYUI_BASE_URL",
    "IMAGE_MODELS",
    "PI_AGENT_BASE_URL",
    "PI_AGENT_DEFAULT_MODE_ENABLED",
    "PI_AGENT_ENABLED",
}
with open(path, encoding="utf-8") as source:
    lines = source.readlines()
separator = next((line.partition("=")[2].strip() for line in lines
                  if line.startswith("COMPOSE_PATH_SEPARATOR=")), ":") or ":"
with open(path, "w", encoding="utf-8") as target:
    for line in lines:
        key, _, value = line.partition("=")
        if key in retired:
            continue
        if key == "COMPOSE_FILE":
            files = value.strip().strip("\"'").split(separator)
            active = [file for file in files
                      if file.removeprefix("./") != ".agent-workspaces/compose.json"]
            if active != files:
                if active:
                    target.write(f"{key}={separator.join(active)}\n")
                continue
        target.write(line)
PY

# Hardware Monitor runtime (topology config plus per-target tokens) is
# production-owned like the .env: copy it unchanged when present. The
# candidate never takes runtime configuration from preview.
if [[ -d "$PROD_DIR/.runtime" ]]; then
  rm -rf -- "$CANDIDATE_DIR/.runtime"
  cp -a "$PROD_DIR/.runtime" "$CANDIDATE_DIR/.runtime"
fi

if [[ "$SKIP_DOCKER" -eq 0 ]]; then
  (cd "$CANDIDATE_DIR" && docker compose build)
  (cd "$PROD_DIR" && docker compose down)
  PROD_STOPPED=1
fi

rm -rf -- "$CANDIDATE_DIR/server/data"
mkdir -p "$CANDIDATE_DIR/server/data"
if [[ -d "$PROD_DIR/server/data" ]]; then
  cp -a "$PROD_DIR/server/data/." "$CANDIDATE_DIR/server/data/"
fi

"$SCRIPT_DIR/migrate-data.sh" \
  --data-dir "$CANDIDATE_DIR/server/data" \
  --from "$FROM_VERSION" \
  --to "$TO_VERSION"


# Merge only the approved Azure Speech credentials from Preview when requested.
# The source database is read-only; every other production DB row stays local.
if [[ -n "$TTS_SOURCE_DATA_DIR" ]]; then
  if [[ "$(realpath "$TTS_SOURCE_DATA_DIR")" == "$(realpath "$PROD_DIR/server/data")" ]]; then
    echo "TTS source data directory must not be production data" >&2
    exit 1
  fi
  python3 - "$TTS_SOURCE_DATA_DIR/hub.db" "$CANDIDATE_DIR/server/data/hub.db" <<'PY'
import sqlite3, sys, time
source_path, target_path = sys.argv[1:]
source = sqlite3.connect(f"file:{source_path}?mode=ro", uri=True)
target = sqlite3.connect(target_path)
try:
    rows = dict(source.execute(
        "SELECT key, value FROM service_config WHERE key IN (?, ?)",
        ("azureSpeechRegion", "azureSpeechKey"),
    ).fetchall())
    region = str(rows.get("azureSpeechRegion", "")).strip()
    key = str(rows.get("azureSpeechKey", "")).strip()
    if not region or not key:
        raise SystemExit("Preview Azure Speech region/key is not fully configured")
    now = int(time.time() * 1000)
    target.executemany(
        """INSERT INTO service_config (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at""",
        [("azureSpeechRegion", region, now), ("azureSpeechKey", key, now)],
    )
    target.commit()
finally:
    source.close()
    target.close()
PY
  echo "merged Azure Speech region/key from the explicitly selected source database"
fi

BACKUP_PATH="$("$SCRIPT_DIR/backup-prod.sh" \
  --service-root "$SERVICE_ROOT" \
  --prod-dir-name "$PROD_DIR_NAME" \
  --backup-dir "$BACKUP_DIR")"
if [[ ! -f "$BACKUP_PATH" ]]; then
  echo "production backup was not created" >&2
  exit 1
fi

FAILED="$SERVICE_ROOT/$PROD_DIR_NAME.failed-$(date +%Y%m%d-%H%M%S)"
mv "$PROD_DIR" "$FAILED"
mv "$CANDIDATE_DIR" "$PROD_DIR"
CANDIDATE_MOVED=1

if [[ "$SKIP_DOCKER" -eq 0 ]]; then
  cd "$PROD_DIR"
  docker compose up -d
  docker compose ps
  docker compose logs --tail 100

  HOST_PORT="$(grep -E '^HOST_PORT=' "$PROD_DIR/.env" | head -1 | cut -d= -f2-)"
  health_url="http://127.0.0.1:${HOST_PORT:-4000}/health"
  echo "postdeploy gate: $health_url (expect version $RELEASE_VERSION)"
  if ! deploy_postdeploy_gate "$health_url" "$RELEASE_VERSION"; then
    echo "postdeploy verification failed; restoring previous production" >&2
    restore_previous_production "$FAILED"
    exit 1
  fi
  if ! check_hardware_control postdeploy; then
    echo "postdeploy hardware control verification failed; restoring previous production" >&2
    restore_previous_production "$FAILED"
    exit 1
  fi
  prune_failed_dirs "$SERVICE_ROOT" "$PROD_DIR_NAME" "${DEPLOY_FAILED_KEEP:-1}"
fi

echo "deployed $RELEASE_TAG (data $FROM_VERSION -> $TO_VERSION) to $PROD_DIR"
echo "backup: $BACKUP_PATH"
echo "previous production: $FAILED"
