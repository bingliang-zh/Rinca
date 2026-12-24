#!/usr/bin/env bash
# Private, single-host installation. Does not manage the reverse proxy.
set -Eeuo pipefail

fail() { echo "[local] $*" >&2; exit 1; }
phase() { printf '[local] %s +%ss %s\n' "$(date -u +%FT%TZ)" "$SECONDS" "$*"; }
usage() {
  cat <<'HELP'
deploy-local.sh [--auth-mode on|off] [--commit SHA] [--artifact-run ID]
                [--service-root DIR] [--service-dir-name NAME]
Run on the Docker host. First install requires an explicit auth mode:
  off   trusted private LAN only; no login, no Headscale
  on    requires managed Headscale settings in the instance .env
Default: $HOME/.rinca, latest origin/main. Version: BASE-preview.YYYYMMDD.SHA8
from the selected commit, unless --artifact-run pins a published version.
Reuse a matching verified Actions build or compile if none exists. Local builds
require a local Docker socket, not host Go or Buildx. An explicit run must verify.
HELP
}

private_secret() {
  local file=$1 key=$2
  if [[ ! -e $file ]]; then
    python3 - "$file" "$key" <<'PY'
import secrets, sys
with open(sys.argv[1], 'x') as out:
    print(sys.argv[2] + '=' + secrets.token_hex(32), file=out)
PY
  fi
  chmod 600 "$file"
  grep -Eq "^$key=[0-9a-f]{64}$" "$file" || fail "invalid private configuration: $file"
}

init_local_env() {
  umask 077
  mkdir -p .runtime
  chmod 700 .runtime
  touch .env
  chmod 600 .env
  local trusted=0
  if [[ $1 == off ]]; then trusted=1; fi
  if ! grep -q '^TRUSTED_LAN_MODE=' .env; then
    if [[ -s .env ]]; then printf '\n' >> .env; fi
    printf 'TRUSTED_LAN_MODE=%s\n' "$trusted" >> .env
  fi
  private_secret .runtime/secrets.env PI_AGENT_INTERNAL_TOKEN
  if [[ $1 == on ]]; then private_secret .runtime/session.env SESSION_SECRET; fi
}

local_backup_archive() {
  (umask 077
   docker run --rm --read-only --network none --cap-drop ALL --cap-add DAC_OVERRIDE \
     --security-opt no-new-privileges:true --user 0:0 \
     --mount "type=bind,src=$1,dst=/source,readonly" --entrypoint tar "$2" -czpf - \
     --exclude='./.git' --exclude='./node_modules' --exclude='./.pnpm-store' \
     --exclude='./server/node_modules' --exclude='./server/dist' \
     --exclude='./web/*/node_modules' --exclude='./web/*/dist' \
     --exclude='./deploy/pi-agent/node_modules' --exclude='./deploy/pi-agent/dist' \
     -C /source . > "$3")
}

backup_instance() {
  local backup="$(dirname "$PWD")/rinca-local-backups/$operation" name image
  mkdir -p "$backup"
  for name in rinca-local rinca-local-pi-agent; do
    image=$(docker inspect -f '{{.Image}}' "$name")
    docker image tag "$image" "$name-rollback:$operation"
    printf '%s %s\n' "$name" "$image" >> "$backup/images.txt"
  done
  restart_old=1
  docker stop --time 30 rinca-local >/dev/null
  local_backup_archive "$PWD" "$image" "$backup/service.tar.gz"
  docker start rinca-local >/dev/null
  restart_old=0
  tar -tzf "$backup/service.tar.gz" > "$backup/members.txt"
  grep -Fxq './.env' "$backup/members.txt"
  phase "verified backup: $backup"
}

build_local_images() {
  local socket=$1 cli labels builder
  # Only this pinned CLI gets the daemon socket. No host home, credentials,
  # or instance directory is mounted. Build stages receive just their context.
  cli=docker:29-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439
  builder=(docker run --rm -i --entrypoint docker
    --mount "type=bind,src=$socket,dst=/var/run/docker.sock"
    --mount "type=bind,src=$tmp/source,dst=/src,readonly" -w /src "$cli" buildx)
  "${builder[@]}" inspect --bootstrap </dev/null || fail 'Check local Docker socket access, BuildKit support and Docker Hub connectivity'
  # Keep rollback images addressable even on a rebuild of the same revision.
  hub="rinca-local-hub:$revision-$operation"
  pi="rinca-local-pi:$revision-$operation"
  labels=(--label "org.opencontainers.image.revision=$revision" --label "org.opencontainers.image.version=$version")
  "${builder[@]}" build --load "${labels[@]}" -t "$hub" --target "$target" . </dev/null
  "${builder[@]}" build --load "${labels[@]}" -t "$pi" -f deploy/pi-agent/Dockerfile . </dev/null
  # Stream the scratch stage to the host user; no root-owned bind-mount output.
  "${builder[@]}" build --output type=tar,dest=- -f - . < "$scripts/local-installers.Dockerfile" |
    tar -xf - -C "$tmp"
}

stage_images() {
  local arch socket
  arch=$(docker info --format '{{.Architecture}}')
  cd "$repo"
  # The private staging directory stays 0700. Allow non-root image users to
  # read files copied out of the archived Docker context.
  (umask 022; python3 "$scripts/local_source.py" resolve "$tmp" "$commit" "$run" "$arch")
  read -r revision version target < "$tmp/selection"
  if [[ -f $tmp/images ]]; then
    read -r hub pi < "$tmp/images"
    bash "$scripts/stage-preview-images.sh" "$revision" "$version" "$target" "$hub" "$pi" 0 digest-only
  else
    phase "building $version ($revision) in temporary Docker containers"
    if [[ -z ${DOCKER_CONTEXT:-} && -n ${DOCKER_HOST:-} ]]; then
      socket=$DOCKER_HOST
    else
      socket=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
    fi
    [[ $socket == unix:///* ]] || fail 'Local builds require a local Unix Docker socket; use a verified artifact for other contexts'
    # On Docker Desktop the socket bind source is inside the Linux VM.
    if [[ $(docker info --format '{{.OperatingSystem}}') == 'Docker Desktop'* ]]; then
      socket=unix:///var/run/docker.sock
    fi
    build_local_images "${socket#unix://}"
    python3 "$scripts/local_source.py" installers "$tmp" "$revision" "$version" "$target" \
      "$(docker image inspect -f '{{.Os}}/{{.Architecture}}' "$hub")" \
      "$(docker image inspect -f '{{.Id}}' "$hub")" "$(docker image inspect -f '{{.Id}}' "$pi")"
  fi
  (cd "$tmp"; for file in hub-engine-daemon-*.gz; do gzip -dc "$file" > "${file%.gz}"; done
   shasum -a 256 -c RAW_SHA256SUMS)
  cd "$instance"
}

write_override() {
  cat > "$1" <<YAML
services:
  ai-proxy-hub:
    image: $hub
    container_name: rinca-local
    environment:
      PI_SEARCH_PROVIDER: "\${PI_SEARCH_PROVIDER:-exa}"
    env_file:
      - .runtime/secrets.env
YAML
  if [[ $auth == on ]]; then echo '      - .runtime/session.env' >> "$1"; fi
  cat >> "$1" <<YAML
  pi-agent:
    image: $pi
    container_name: rinca-local-pi-agent
    environment:
      PI_SEARCH_PROVIDER: "\${PI_SEARCH_PROVIDER:-exa}"
      PI_SEARXNG_BASE_URL: "\${PI_SEARXNG_BASE_URL:-$search_url}"
    env_file:
      - .runtime/secrets.env
YAML
}

verify_local() {
  local name state port entry i
  for entry in "rinca-local=$hub" "rinca-local-pi-agent=$pi"; do
    [[ $(docker inspect -f '{{.Image}}' "${entry%%=*}") == "$(docker image inspect -f '{{.Id}}' "${entry#*=}")" ]] || fail 'unexpected running image'
  done
  for name in rinca-local rinca-local-pi-agent; do
    for ((i=0; i<30; i++)); do
      state=$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' "$name")
      case $state in 'running healthy') break;; *unhealthy*|exited*|dead*) break;; esac
      sleep 4
    done
    [[ $state == 'running healthy' ]] || fail "$name: $state"
  done
  port=$(docker port rinca-local 4000/tcp | head -1)
  curl --noproxy '*' -fsS --max-time 20 "http://127.0.0.1:${port##*:}/health" |
    python3 -c 'import json,sys; h=json.load(sys.stdin); sys.exit(0 if h.get("ok") is True and h.get("version")==sys.argv[1] else "unexpected Hub health/version")' "$version"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi
scripts=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$scripts/../.." && pwd)
root=$HOME dir=.rinca auth='' commit='' run=''
while (($#)); do
  case $1 in
    --auth-mode) auth=${2:?expected on or off} ;;
    --commit) commit=${2:?expected commit SHA} ;;
    --artifact-run) run=${2-} ;;
    --service-root) root=${2:?expected directory} ;;
    --service-dir-name) dir=${2:?expected name} ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
  shift 2
done
[[ $dir != */* && $dir != . && $dir != .. ]] || fail 'expected a single directory name'
instance=$root/$dir
upgrade=0
if [[ -f $instance/.runtime/local-build.json ]]; then upgrade=1; fi
if [[ $upgrade == 0 && -z $auth ]]; then fail 'first install requires --auth-mode on|off'; fi
if [[ -f $instance/.env ]]; then
  previous=$(grep '^TRUSTED_LAN_MODE=' "$instance/.env" || true)
  case $previous in
    TRUSTED_LAN_MODE=1) mode=off ;;
    TRUSTED_LAN_MODE=0) mode=on ;;
    '') mode=$auth ;;
    *) fail 'invalid TRUSTED_LAN_MODE' ;;
  esac
  [[ -z $auth || $auth == "$mode" ]] || fail 'auth mode conflicts with existing configuration'
  auth=$mode
fi
[[ $auth == on || $auth == off ]] || fail 'expected --auth-mode on|off'
if [[ $auth == on ]]; then
  for key in LOGIN_URL API_URL USER_ID TOKEN_FILE TAG; do
    grep -Eq "^HUB_HEADSCALE_$key=.+" "$instance/.env" || fail "auth-on needs HUB_HEADSCALE_$key in .env"
  done
elif [[ -f $instance/.env ]] && grep -Eq '^HUB_HEADSCALE_(LOGIN_URL|API_URL|USER_ID|TOKEN_FILE|TAG)=.+' "$instance/.env"; then
  fail 'auth-off cannot use managed Headscale'
fi
umask 077
mkdir -p "$instance"
cd "$instance"
instance=$PWD
[[ $(docker info --format '{{.OSType}}') == linux ]] || fail 'Linux containers required'
for name in rinca-local rinca-local-pi-agent; do
  if owner=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}:{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$name" 2>/dev/null); then
    [[ $owner == "rinca-local:$instance" ]] || fail "$name belongs to another installation"
  elif ((upgrade)); then fail "cannot back up missing $name"; fi
done
if ((!upgrade)) && [[ -d server/data && -n $(ls -A server/data) ]]; then
  fail 'refusing to initialize over existing data'
fi
operation="local-$(date -u +%Y%m%dT%H%M%SZ)-$$"
tmp=$(mktemp -d)
restart_old=0
trap 'if ((restart_old)); then docker start rinca-local >/dev/null; fi; rm -rf -- "$tmp"' EXIT
phase 'resolving source and staging images'
stage_images
if ((upgrade)); then backup_instance; fi
init_local_env "$auth"
mkdir -p server/data
cp "$tmp/source/docker-compose.yml" .
compose=(docker compose --project-name rinca-local --env-file .env -f docker-compose.yml)
search_url=''
if [[ $target == searxng-runtime ]]; then
  cp "$tmp/source/docker-compose.searxng-bundle.yml" .
  compose+=(-f docker-compose.searxng-bundle.yml)
  search_url=http://ai-proxy-hub:8080
fi
if [[ -f docker-compose.local.yml ]]; then compose+=(-f docker-compose.local.yml); fi
override=.runtime/local-images.yml
write_override "$override.next"
"${compose[@]}" -f "$override.next" config --quiet
mv "$override.next" "$override"
if ((!upgrade)); then
  cp "$tmp/source/deploy/migrations/data/VERSION" server/data/DATA_VERSION
elif ! cmp -s server/data/DATA_VERSION "$tmp/source/deploy/migrations/data/VERSION"; then
  phase 'migrating data'
  docker stop --time 30 rinca-local >/dev/null
  bash "$tmp/source/deploy/scripts/migrate-data.sh" --data-dir "$PWD/server/data"
fi
mkdir -p server/data/hub-engine-daemon
for file in "$tmp"/hub-engine-daemon-*; do
  mode=755; if [[ $file == *.gz ]]; then mode=644; fi
  dest=server/data/hub-engine-daemon/${file##*/}
  install -m "$mode" "$file" "$dest.next"
  mv "$dest.next" "$dest"
done
phase 'starting rinca-local'
"${compose[@]}" -f "$override" up -d --no-build --pull never
# Remember what was started even if a container fails its readiness gate;
# retries must back up the new data rather than reinitialize the instance.
cp "$tmp/manifest.json" .runtime/local-build.json
verify_local
phase "healthy: $version ($revision) in $instance"
