#!/usr/bin/env bash
set -Eeuo pipefail

# Fast local verification deployment for the private Matrix instance.
#
# This intentionally does not use the preview candidate/release flow:
# no version bump, release tag, data refresh, or production change.
# Back up and pause instance-local supervision before sync; preserve owner
# state, pin already built images, and verify HTTPS/WebSocket/owners.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

SSH_TARGET="${MATRIX_SSH_TARGET:-matrix}"
SERVICE_ROOT="${MATRIX_SERVICE_ROOT:-}"
SERVICE_DIR_NAME="${MATRIX_SERVICE_DIR_NAME:-ai-proxy-hub}"
BASE_URL="${MATRIX_BASE_URL:-}"
SKIP_HEALTH=0
LOCAL_IMAGES=''
ARTIFACT_RUN=''
phase() { printf '[matrix-local] %s +%ss %s\n' "$(date -u +%FT%TZ)" "$SECONDS" "$*"; }

usage() {
  cat <<'USAGE'
deploy-matrix-local.sh — fast local verification deployment.

This path skips all release/preview gates and deploys the current worktree
directly to Matrix. It preserves the remote .env, server/data, and .runtime.

Choose exactly one prebuilt source (no implicit local or remote build):
  --local-images <tag>      Transfer rinca-matrix-{hub,pi}:<tag> via SSH
  --artifact-run <id>       Use a matching main Build Preview run for HEAD

Options:
  --ssh-target <host>       SSH host (default: matrix)
  --service-root <dir>      Remote Services directory (default: $HOME/Services)
  --service-dir-name <n>    Remote service directory (default: ai-proxy-hub)
  --base-url <url>          Required private HTTPS origin (or MATRIX_BASE_URL)
  --skip-health             Skip the post-recreate health smoke check
  -h, --help                Show this help
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local-images) LOCAL_IMAGES="${2:?missing image tag}"; shift 2 ;;
    --artifact-run) ARTIFACT_RUN="${2:?missing artifact run}"; shift 2 ;;
    --ssh-target) SSH_TARGET="${2:-}"; shift 2 ;;
    --service-root) SERVICE_ROOT="${2:-}"; shift 2 ;;
    --service-dir-name) SERVICE_DIR_NAME="${2:-}"; shift 2 ;;
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --skip-health) SKIP_HEALTH=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

BASE_URL=${BASE_URL%/}
[[ $BASE_URL =~ ^https://[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$ ]] || { echo 'Set MATRIX_BASE_URL to the Matrix HTTPS origin' >&2; exit 2; }
if [[ -n $LOCAL_IMAGES && -n $ARTIFACT_RUN || -z $LOCAL_IMAGES && -z $ARTIFACT_RUN ]]; then
  echo 'Choose --local-images TAG or --artifact-run ID; Matrix never builds images' >&2; exit 2
fi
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

revision=$(git -C "$REPO_ROOT" rev-parse HEAD)
version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$REPO_ROOT/app-metadata.json")
phase 'preflight'
ssh "$SSH_TARGET" bash -s -- "$REMOTE_DIR" <<'CHECK'
set -eu
cd "$1"
test -f .env && test -f docker-compose.matrix.yml && test -d server/data || exit 1
[[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ai-proxy-hub-matrix) == ai-proxy-hub-matrix ]]
[[ $(docker info --format '{{.OSType}}/{{.Architecture}}') == linux/x86_64 ]]
CHECK
if [[ -n $LOCAL_IMAGES ]]; then
  [[ $LOCAL_IMAGES =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]] || { echo 'Invalid tag' >&2; exit 2; }
  hub_image="rinca-matrix-hub:$LOCAL_IMAGES"
  pi_image="rinca-matrix-pi:$LOCAL_IMAGES"
  for image in "$hub_image" "$pi_image"; do
    info=$(docker image inspect -f '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")
    [[ $info == "linux/amd64 $revision" ]] || { echo "Wrong platform or revision: $image" >&2; exit 1; }
  done
  ids=$(docker image inspect -f '{{.Id}}' "$hub_image" "$pi_image")
  phase 'transfer docker save -> docker load'
  docker image save "$hub_image" "$pi_image" | gzip -1 | ssh "$SSH_TARGET" docker image load
  loaded=$(ssh "$SSH_TARGET" "docker image inspect -f '{{.Id}}' '$hub_image' '$pi_image'")
  [[ $loaded == "$ids" ]] || { echo 'Loaded image IDs differ from local images' >&2; exit 1; }
else
  [[ $ARTIFACT_RUN =~ ^[0-9]+$ && -z $(git -C "$REPO_ROOT" status --porcelain) ]] || { echo 'Artifact run requires a clean checkout and numeric run ID' >&2; exit 2; }
  bundle=$(mktemp -d)
  trap 'rm -rf -- "$bundle"' EXIT
  origin=$(git -C "$REPO_ROOT" remote get-url origin)
  repo=${origin#git@github.com:}; repo=${repo#https://github.com/}
  phase 'verify Actions bundle and pull GHCR images'
  python3 "$SCRIPT_DIR/preview_artifacts.py" fetch "$bundle" "$revision" "$version" searxng-runtime "${repo%.git}" "$ARTIFACT_RUN"
  read -r hub_image pi_image < "$bundle/images"
  ssh "$SSH_TARGET" bash -s -- "$revision" "$version" searxng-runtime "$hub_image" "$pi_image" 0 digest-only < "$SCRIPT_DIR/stage-preview-images.sh"
fi
phase 'images ready; retaining rollback images and backing up Matrix'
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
      --exclude='./.git' --exclude='./node_modules' --exclude='./.pnpm-store' \
      --exclude='./server/node_modules' --exclude='./server/dist' \
      --exclude='./web/*/node_modules' --exclude='./web/*/dist' \
      --exclude='./deploy/pi-agent/node_modules' --exclude='./deploy/pi-agent/dist' \
      -C /source . > "$3"
  )
}
echo "[matrix-local] $(date -u +%FT%TZ) stop Hub for coherent backup"
trap 'docker start ai-proxy-hub-matrix >/dev/null' EXIT
docker stop --time 30 ai-proxy-hub-matrix >/dev/null
# The SearXNG Hub has a reduced BusyBox tar; the pinned Pi image has GNU tar.
matrix_backup_archive "$PWD" "$(docker inspect -f '{{.Image}}' ai-proxy-hub-matrix-pi-agent)" "$backup/service.tar.gz"
docker start ai-proxy-hub-matrix >/dev/null
trap - EXIT
echo "[matrix-local] $(date -u +%FT%TZ) old Hub restarted; verifying archive"
gzip -t "$backup/service.tar.gz"
tar -tzf "$backup/service.tar.gz" > "$backup/members.txt"
test -s "$backup/members.txt"
sha256sum "$backup/service.tar.gz" > "$backup/service.tar.gz.sha256"
echo "[matrix-local] verified backup: $backup"
PREPARE

phase 'sync deployment files only'
(
  cd "$REPO_ROOT"
  rsync -azR --exclude='__pycache__' docker-compose.yml docker-compose.searxng-bundle.yml \
    deploy/scripts/ deploy/migrations/data/ deploy/caddy/Caddyfile.matrix.example \
    server/src/storage-policy.json "$SSH_TARGET:$REMOTE_DIR/"
)
if [[ -n $ARTIFACT_RUN ]]; then
  phase 'stage and verify Engine Daemon installers'
  (cd "$bundle" && COPYFILE_DISABLE=1 tar -cf - SHA256SUMS RAW_SHA256SUMS revision manifest.json \
    hub-engine-daemon-{linux,darwin}-{amd64,arm64}.gz hub-engine-daemon-windows-{amd64,arm64}.exe.gz) \
    | ssh "$SSH_TARGET" "set -eo pipefail; umask 077; cd '$REMOTE_DIR/.runtime'; mkdir '$OPERATION';
      cd '$OPERATION'; tar -xf -; sha256sum --strict -c SHA256SUMS;
      for f in *.gz; do gzip -dc -- \"\$f\" > \"\${f%.gz}\"; done; sha256sum --strict -c RAW_SHA256SUMS"
fi
phase 'validate Compose and switch images'
ssh "$SSH_TARGET" bash -s -- "$REMOTE_DIR" "$BASE_URL" "$SKIP_HEALTH" "$OPERATION" "$hub_image" "$pi_image" "$version" <<'REMOTE'
set -Eeuo pipefail
REMOTE_DIR="$1"
BASE_URL="${2%/}"
SKIP_HEALTH="$3"
OPERATION="$4"

cd "$REMOTE_DIR"
umask 077
# The project name must remain independent of the source directory name.
override=.runtime/matrix-images.yml
printf 'services:\n  ai-proxy-hub:\n    image: %s\n    environment:\n      CODEX_LOCAL_BASE_URL: %s/api/v1\n  pi-agent:\n    image: %s\n' "$5" "$BASE_URL" "$6" > "$override.next"
compose=(docker compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml -f docker-compose.matrix.yml -f "$override" --project-name ai-proxy-hub-matrix --profile pi)
docker exec ai-proxy-hub-matrix node -e 'const m=require("/app/server/dist/trustedLanMode.js"); if(m.isTrustedLanMode()) m.trustedLanApiKey();'
mv "$override.next" "$override"
"${compose[@]}" config --quiet
if [[ $(cat server/data/DATA_VERSION 2>/dev/null || echo unversioned) != $(cat deploy/migrations/data/VERSION) ]]; then
  echo "[matrix-local] $(date -u +%FT%TZ) stop Hub for pending migration"
  docker stop --time 30 ai-proxy-hub-matrix >/dev/null
  bash deploy/scripts/migrate-data.sh --data-dir "$PWD/server/data"
fi
if [[ $5 == ghcr.io/* ]]; then
  stage=".runtime/$OPERATION"
  data=server/data/hub-engine-daemon
  mkdir -p "$data"
  for file in hub-engine-daemon-{linux,darwin}-{amd64,arm64} hub-engine-daemon-windows-{amd64,arm64}.exe; do
    install -m 0755 "$stage/$file" "$data/.$file.next"
    install -m 0644 "$stage/$file.gz" "$data/.$file.gz.next"
    mv -f "$data/.$file.next" "$data/$file"
    mv -f "$data/.$file.gz.next" "$data/$file.gz"
  done
  mv "$stage/manifest.json" .runtime/matrix-build.json
  rm -rf -- "$stage"
fi
echo "[matrix-local] $(date -u +%FT%TZ) compose up --no-build --pull never"
"${compose[@]}" up -d --no-build --pull never
for entry in "ai-proxy-hub-matrix=$5" "ai-proxy-hub-matrix-pi-agent=$6"; do
  [[ $(docker inspect -f '{{.Image}}' "${entry%%=*}") == $(docker image inspect -f '{{.Id}}' "${entry#*=}") ]] || { echo 'Unexpected running image' >&2; exit 1; }
done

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
  echo "[matrix-local] $(date -u +%FT%TZ) healthy; verifying Caddy and public edge"
  # Stage and validate the whole candidate, but change only the exact AI sites.
  candidate="$PWD/.runtime/Caddyfile.matrix-candidate"
  before="$PWD/.runtime/Caddyfile.before-$OPERATION"
  python3 deploy/scripts/configure-matrix-caddy.py --host "${BASE_URL#https://}" --config ../caddy/Caddyfile --output "$candidate"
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
  python3 -c 'import json,sys; assert json.load(sys.stdin)["version"] == sys.argv[1]' "$7" <<< "$health"
  echo "[matrix-local] health: ok, version $7"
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

echo "[matrix-local] deployed prebuilt images to $REMOTE_DIR"
REMOTE
phase "complete: $OPERATION"
