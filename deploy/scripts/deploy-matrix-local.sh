#!/usr/bin/env bash
set -Eeuo pipefail

# Fast local verification deployment for ai.matrix.local.com.
#
# This intentionally does not use the preview candidate/release flow:
# no version bump, release tag, data refresh, or production change.
# Back up and pause instance-local supervision before sync; preserve owner
# state, build/pin the runtime, verify HTTPS/WebSocket/owners, then resume.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SSH_TARGET="${MATRIX_SSH_TARGET:-matrix}"
SERVICE_ROOT="${MATRIX_SERVICE_ROOT:-}"
SERVICE_DIR_NAME="${MATRIX_SERVICE_DIR_NAME:-ai-proxy-hub}"
BASE_URL="${MATRIX_BASE_URL:-https://ai.matrix.local.com}"
SKIP_HEALTH=0

usage() {
  cat <<'USAGE'
deploy-matrix-local.sh — fast local verification deployment.

This path skips all release/preview gates and deploys the current worktree
directly to Matrix. It preserves the remote .env, server/data, and .runtime.

Options:
  --ssh-target <host>       SSH host (default: matrix)
  --service-root <dir>      Remote Services directory (default: $HOME/Services)
  --service-dir-name <n>    Remote service directory (default: ai-proxy-hub)
  --base-url <url>          Local verification URL (default: https://ai.matrix.local.com)
  --skip-health             Skip the post-recreate health smoke check
  -h, --help                Show this help
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ssh-target) SSH_TARGET="${2:-}"; shift 2 ;;
    --service-root) SERVICE_ROOT="${2:-}"; shift 2 ;;
    --service-dir-name) SERVICE_DIR_NAME="${2:-}"; shift 2 ;;
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --skip-health) SKIP_HEALTH=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# A linked worktree has a .git file rather than a directory.
[[ -e "$REPO_ROOT/.git" ]] || { echo "not a git checkout: $REPO_ROOT" >&2; exit 2; }
command -v rsync >/dev/null 2>&1 || { echo "rsync is required" >&2; exit 2; }
command -v ssh >/dev/null 2>&1 || { echo "ssh is required" >&2; exit 2; }

if [[ -z "$SERVICE_ROOT" ]]; then
  REMOTE_HOME="$(ssh "$SSH_TARGET" 'printf %s "$HOME"')"
  [[ "$REMOTE_HOME" == /* ]] || { echo "could not resolve remote HOME" >&2; exit 1; }
  SERVICE_ROOT="$REMOTE_HOME/Services"
fi

REMOTE_DIR="$SERVICE_ROOT/$SERVICE_DIR_NAME"
OPERATION="matrix-$(date -u +%Y%m%dT%H%M%SZ)-$$"

ssh "$SSH_TARGET" bash -s -- "$REMOTE_DIR" "$OPERATION" <<'PREPARE'
set -Eeuo pipefail
cd "$1"
operation="$2"
umask 077
test -f .env
test -f docker-compose.matrix.yml
test -d server/data
[[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ai-proxy-hub-matrix)" == ai-proxy-hub-matrix ]]
[[ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' ai-proxy-hub-matrix)" == ai-proxy-hub ]]
backup="$(dirname "$PWD")/ai-proxy-hub-matrix-backups/$operation"
mkdir -p "$backup"
for name in ai-proxy-hub-matrix ai-proxy-hub-matrix-pi-agent; do
  image="$(docker inspect -f '{{.Image}}' "$name")"
  docker image tag "$image" "$name-rollback:$operation"
  printf '%s %s\n' "$name" "$image" >> "$backup/images.txt"
done
cp -p ../caddy/Caddyfile "$backup/Caddyfile"
matrix_backup_archive() {
  # Read private container-owned data without changing its permissions.
  # Only the service root is mounted, read-only; the host owns the output.
  (
    umask 077
    docker run --rm --read-only --network none \
      --cap-drop ALL --cap-add DAC_OVERRIDE \
      --security-opt no-new-privileges:true --user 0:0 \
      --mount "type=bind,src=$1,dst=/source,readonly" \
      --entrypoint tar "$2" -czpf - \
      --exclude='./.git' --exclude='./node_modules' \
      --exclude='./server/node_modules' --exclude='./server/dist' \
      --exclude='./web/*/node_modules' --exclude='./web/*/dist' \
      --exclude='./deploy/pi-agent/node_modules' --exclude='./deploy/pi-agent/dist' \
      -C /source . > "$3"
  )
}
trap 'docker start ai-proxy-hub-matrix >/dev/null' EXIT
docker stop --time 30 ai-proxy-hub-matrix >/dev/null
# The SearXNG Hub has a reduced BusyBox tar; the pinned Pi image has GNU tar.
matrix_backup_archive "$PWD" "$(docker inspect -f '{{.Image}}' ai-proxy-hub-matrix-pi-agent)" "$backup/service.tar.gz"
docker start ai-proxy-hub-matrix >/dev/null
trap - EXIT
gzip -t "$backup/service.tar.gz"
tar -tzf "$backup/service.tar.gz" > "$backup/members.txt"
test -s "$backup/members.txt"
sha256sum "$backup/service.tar.gz" > "$backup/service.tar.gz.sha256"
echo "[matrix-local] verified backup: $backup"
PREPARE

echo "[matrix-local] syncing current worktree to $SSH_TARGET:$REMOTE_DIR"
rsync -az --delete \
  --exclude='/.env' \
  --exclude='/.env.bak*' \
  --exclude='/.git/' \
  --exclude='/node_modules/' \
  --exclude='/.pnpm-store/' \
  --exclude='/.runtime/' \
  --exclude='/.tmp/' \
  --exclude='/certs/' \
  --exclude='/server/data/' \
  --exclude='/docker-compose.matrix.yml' \
  --exclude='**/node_modules/' \
  --exclude='**/dist/' \
  "$REPO_ROOT/" "$SSH_TARGET:$REMOTE_DIR/"

ssh "$SSH_TARGET" bash -s -- "$REMOTE_DIR" "$BASE_URL" "$SKIP_HEALTH" "$OPERATION" <<'REMOTE'
set -Eeuo pipefail
REMOTE_DIR="$1"
BASE_URL="${2%/}"
SKIP_HEALTH="$3"
OPERATION="$4"

cd "$REMOTE_DIR"
umask 077
# The project name must remain independent of the source directory name.
compose=(docker compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml -f docker-compose.matrix.yml --project-name ai-proxy-hub-matrix --profile pi)

"${compose[@]}" config --quiet
"${compose[@]}" build
docker exec ai-proxy-hub-matrix node -e 'const m=require("/app/server/dist/trustedLanMode.js"); if(m.isTrustedLanMode()) m.trustedLanApiKey();'
"${compose[@]}" config --quiet
"${compose[@]}" up -d

for i in $(seq 1 24); do
  hub="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ai-proxy-hub-matrix 2>/dev/null || true)"
  agent="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ai-proxy-hub-matrix-pi-agent 2>/dev/null || true)"
  echo "[matrix-local] [$i] hub=$hub agent=$agent"
  if [[ "$hub" == "running healthy" && "$agent" == "running healthy" ]]; then
    break
  fi
  case "$hub $agent" in
    *unhealthy*|*exited*|*dead*)
      "${compose[@]}" logs --tail=120
      exit 1
      ;;
  esac
  sleep 5
done

hub="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ai-proxy-hub-matrix)"
agent="$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' ai-proxy-hub-matrix-pi-agent)"
[[ "$hub" == "running healthy" && "$agent" == "running healthy" ]] || {
  "${compose[@]}" logs --tail=120
  exit 1
}


if [[ "$SKIP_HEALTH" -eq 0 ]]; then
  # Stage and validate the whole candidate, but change only the exact AI sites.
  candidate="$PWD/.runtime/Caddyfile.matrix-candidate"
  before="$PWD/.runtime/Caddyfile.before-$OPERATION"
  python3 deploy/scripts/configure-matrix-caddy.py --config ../caddy/Caddyfile --output "$candidate"
  docker exec -i matrix-caddy caddy validate --config /dev/stdin --adapter caddyfile < "$candidate"
  cp -p ../caddy/Caddyfile "$before"
  # Preserve the inode of Caddy's single-file bind mount.
  cat "$candidate" > ../caddy/Caddyfile
  if ! docker exec matrix-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
    cat "$before" > ../caddy/Caddyfile
    docker exec matrix-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
    echo "[matrix-local] Caddy reload failed; previous configuration restored" >&2
    exit 1
  fi
  health="$(curl --cacert .runtime/matrix-local-ca.pem -sS --fail --connect-timeout 5 --max-time 20 "$BASE_URL/health")"
  printf '%s\n' "$health" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' || {
    echo "[matrix-local] /health did not report ok=true" >&2
    exit 1
  }
  echo "[matrix-local] health: ok"
  docker exec -i -e "MATRIX_BASE_URL=$BASE_URL" ai-proxy-hub-matrix node < deploy/scripts/verify-matrix-edge.cjs
  # The hardware runtime directory is instance-owned, so this path never creates
  # it either; ask the running Hub whether mode control matches telemetry.
  if [[ -f deploy/scripts/verify-hardware-control.cjs ]]; then
    docker exec -i ai-proxy-hub-matrix node --disable-warning=ExperimentalWarning \
      < deploy/scripts/verify-hardware-control.cjs
  else
    echo "[matrix-local] hardware control: skipped, this checkout has no verifier"
  fi

else
  echo "[matrix-local] verification skipped"
fi

echo "[matrix-local] deployed current worktree to $REMOTE_DIR"
REMOTE
