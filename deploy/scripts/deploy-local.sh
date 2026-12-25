#!/usr/bin/env bash
# Private, single-host installation. Does not manage the reverse proxy.
set -Eeuo pipefail

fail() { echo "[local] $*" >&2; exit 1; }
phase() { printf '[local] %s +%ss %s\n' "$(date -u +%FT%TZ)" "$SECONDS" "$*"; }
usage() {
  cat <<'HELP'
deploy.sh [--name NAME] [--instance-dir DIR] [--auth-mode on|off]
          [--commit SHA] [--artifact-run ID] [--plan]
          [--recreate | --rotate-node | --clean-install] [--confirm-instance NAME]
Default upgrade preserves Hub and Tailnet state. --recreate replaces app
containers only. --rotate-node replaces only the ingress (requires clients
with dial_peer). --clean-install resets persisted data after backup.
Rotation and clean installation require --confirm-instance NAME.
Default name: rinca (deploy.sh) or rinca-local (legacy deploy-local.sh).
The name sets the Compose project and container names. --plan is read-only.
Legacy directory options: --service-root DIR and --service-dir-name NAME.
Run on the Docker host. First install requires an explicit auth mode:
  off   trusted private LAN only; no login, no Headscale
  on    requires managed Headscale settings in the instance .env
Default directory: $HOME/.rinca; $HOME/Services/NAME for other named instances.
Default source: latest origin/main. Version: BASE-preview.YYYYMMDD.SHA8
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
     ${4:+"--exclude=./headscale/data/db.sqlite" "--exclude=./headscale/data/db.sqlite-wal" "--exclude=./headscale/data/db.sqlite-shm"} --exclude='./headscale/run' \
     --exclude='./server/node_modules' --exclude='./server/dist' \
     --exclude='./web/*/node_modules' --exclude='./web/*/dist' \
     --exclude='./deploy/pi-agent/node_modules' --exclude='./deploy/pi-agent/dist' \
     -C /source . > "$3")
}

resume_previous() {
  if [[ -n ${restart_old[0]:-} ]]; then
    docker start "${restart_old[@]}" >/dev/null
    restart_old=()
  fi
}

backup_instance() {
  local name image reader running snapshot=''
  backup="$(dirname "$PWD")/$project-backups/$operation"
  mkdir -p "$(dirname "$backup")"
  mkdir "$backup"
  for name in "$project" "$project-pi-agent"; do
    image=$(docker inspect -f '{{.Image}}' "$name")
    docker image tag "$image" "$name-rollback:$operation"
    printf '%s %s\n' "$name" "$image" >> "$backup/images.txt"
  done
  reader=$image
  if [[ -n $old_headscale ]]; then
    image=$(docker inspect -f '{{.Image}}' "$old_headscale")
    docker image tag "$image" "$old_headscale-rollback:$operation"
    printf '%s %s\n' "$old_headscale" "$image" >> "$backup/images.txt"
    if [[ $action == clean-install ]]; then lifecycle check-reset; else lifecycle preflight; fi
  fi
  # A managed node's live SQLite WAL must not be copied by tar. Freeze
  # Headscale only for an explicitly confirmed whole-environment reset.
  local writers=("$project")
  if [[ $action == clean-install ]]; then
    writers+=("$project-pi-agent")
    if [[ -n $old_headscale ]]; then writers+=("$old_headscale"); fi
  fi
  # Determine all writer states before interrupting any of them. A failed
  # inspect is not the same as a stopped container.
  local to_stop=()
  for name in "${writers[@]}"; do
    running=$(docker inspect -f '{{.State.Running}}' "$name") || fail "cannot inspect writer $name"
    case $running in
      true) to_stop+=("$name") ;;
      false) ;;
      *) fail "unknown writer state for $name" ;;
    esac
  done
  for name in ${to_stop[@]+"${to_stop[@]}"}; do
    restart_old=("$name" ${restart_old[@]+"${restart_old[@]}"})
    docker stop --time 30 "$name" >/dev/null
  done
  if [[ -n $old_headscale && $action != clean-install ]]; then
    lifecycle snapshot-db
    snapshot=online
  fi
  local_backup_archive "$PWD" "$reader" "$backup/service.tar.gz" "$snapshot"
  tar -tzf "$backup/service.tar.gz" > "$backup/members.txt"
  grep -Fxq './.env' "$backup/members.txt"
  # Leave the Hub stopped for cutover; the EXIT trap restores it on failure
  # before migration or a destructive maintenance operation begins.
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
  hub="$project-hub:$revision-$operation"
  pi="$project-pi:$revision-$operation"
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
    container_name: $project
    environment:
      PI_SEARCH_PROVIDER: "\${PI_SEARCH_PROVIDER:-exa}"
    env_file:
      - .runtime/secrets.env
YAML
  if [[ $auth == on ]]; then echo '      - .runtime/session.env' >> "$1"; fi
  cat >> "$1" <<YAML
  pi-agent:
    image: $pi
    container_name: $project-pi-agent
    environment:
      PI_SEARCH_PROVIDER: "\${PI_SEARCH_PROVIDER:-exa}"
      PI_SEARXNG_BASE_URL: "\${PI_SEARXNG_BASE_URL:-$search_url}"
    env_file:
      - .runtime/secrets.env
YAML
  if [[ $auth == on ]]; then
    printf '  headscale:\n    container_name: %s-headscale\n' "$project" >> "$1"
  fi
}

verify_local() {
  local name state port entry i
  for entry in "$project=$hub" "$project-pi-agent=$pi"; do
    [[ $(docker inspect -f '{{.Image}}' "${entry%%=*}") == "$(docker image inspect -f '{{.Id}}' "${entry#*=}")" ]] || fail 'unexpected running image'
  done
  for name in "$project" "$project-pi-agent"; do
    for ((i=0; i<30; i++)); do
      state=$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' "$name")
      case $state in 'running healthy') break;; *unhealthy*|exited*|dead*) break;; esac
      sleep 4
    done
    [[ $state == 'running healthy' ]] || fail "$name: $state"
  done
  port=$(docker port "$project" 4000/tcp | head -1)
  curl --noproxy '*' -fsS --max-time 20 "http://127.0.0.1:${port##*:}/health" |
    python3 -c 'import json,sys; h=json.load(sys.stdin); sys.exit(0 if h.get("ok") is True and h.get("version")==sys.argv[1] else "unexpected Hub health/version")' "$version"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return 0; fi
scripts=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$scripts/../.." && pwd)
root=$HOME dir=.rinca auth='' commit='' run='' project=rinca-local
instance='' legacy_dir=0 named=0 plan=0 action=upgrade confirm='' backup=''
while (($#)); do
  case $1 in
    --auth-mode) auth=${2:?expected on or off} ;;
    --commit) commit=${2:?expected commit SHA} ;;
    --artifact-run) run=${2-} ;;
    --name) project=${2:?expected instance name}; named=1 ;;
    --instance-dir) instance=${2:?expected directory} ;;
    --service-root) root=${2:?expected directory}; legacy_dir=1 ;;
    --service-dir-name) dir=${2:?expected name}; legacy_dir=1 ;;
    --plan) plan=1; shift; continue ;;
    --recreate|--rotate-node|--clean-install)
      [[ $action == upgrade ]] || fail 'choose exactly one lifecycle operation'
      action=${1#--}; shift; continue ;;
    --confirm-instance) confirm=${2:?expected exact project name} ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option: $1" ;;
  esac
  shift 2
done
[[ $project =~ ^[a-z0-9][a-z0-9_-]{0,47}$ ]] || fail 'expected a lowercase Compose project name (up to 48 characters)'
[[ $dir != */* && $dir != . && $dir != .. ]] || fail 'expected a single directory name'
if [[ -n $instance ]]; then
  ((!legacy_dir)) || fail '--instance-dir conflicts with the legacy directory flags'
  [[ $instance == /* ]] || fail '--instance-dir must be an absolute path'
elif ((named && !legacy_dir)) && [[ $project != rinca ]]; then
  instance=$HOME/Services/$project
else
  instance=$root/$dir
fi
[[ ! -L $instance/.env && ! -L $instance/.runtime && ! -L $instance/.runtime/deploy-project && ! -L $instance/server/data ]] ||
  fail 'instance configuration and data paths must not be symlinks'
upgrade=0
if [[ -f $instance/.runtime/local-build.json ]]; then upgrade=1; fi
if [[ -f $instance/.runtime/deploy-project ]]; then
  [[ $(<"$instance/.runtime/deploy-project") == "$project" ]] || fail 'directory belongs to a different Compose project; renaming requires explicit adoption'
elif ((upgrade)) && [[ $project != rinca-local ]]; then
  fail 'legacy installation uses project rinca-local; use --name rinca-local'
fi
if [[ $action != upgrade && $upgrade == 0 ]]; then fail "$action requires an installed instance"; fi
if [[ ( $action == rotate-node || $action == recreate ) && ( -n $run || -n $commit ) ]]; then fail "$action cannot also upgrade the application"; fi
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
if ((!upgrade)) && [[ -d $instance/server/data && -n $(ls -A "$instance/server/data") ]]; then
  fail 'refusing to initialize over existing data'
fi
if [[ $action == rotate-node && $auth != on ]]; then fail 'rotate-node requires Auth On'; fi
if [[ $action == rotate-node || $action == clean-install ]]; then
  [[ -f $instance/.env ]] && grep -Eq '^TRUSTED_LAN_MODE=[01]$' "$instance/.env" || fail 'maintenance requires a persisted authentication mode'
  [[ ! -e $instance/docker-compose.local.yml ]] || fail 'review custom Compose mounts before maintenance'
  if [[ $auth == on ]]; then
    grep -Fxq 'COMPOSE_PROFILES=headscale' "$instance/.env" || fail 'maintenance requires a dedicated Headscale'
    grep -Fxq 'HUB_HEADSCALE_API_URL=http://headscale:8080' "$instance/.env" || fail 'refusing external Headscale maintenance'
    grep -Fxq 'HUB_HEADSCALE_TOKEN_FILE=/run/engine-headscale/management.token' "$instance/.env" || fail 'expected standard management path'
    grep -Fxq 'HUB_INGRESS_JOIN_KEY_FILE=/run/engine-headscale/hub-ingress.join-key' "$instance/.env" || fail 'expected standard ingress key path'
    grep -Eq '^HUB_DEVICE_LISTEN_PORT=[0-9]+$' "$instance/.env" || fail 'expected embedded ingress'
    if grep -Eq '^(HUB_TAILNET_DIAL_URL|HUB_INGRESS_STATE_DIR|HUB_ENGINE_INSTANCE_ID_FILE|AI_PROXY_HUB_DATA_DIR)=.+' "$instance/.env"; then fail 'custom identity or address needs manual maintenance'; fi
  fi
  if ((!plan)) && [[ $confirm != "$project" ]]; then fail "use --confirm-instance $project for $action"; fi
  if ((!plan)) && [[ ! -f $instance/.runtime/deploy-project ]]; then fail 'upgrade legacy installation before destructive maintenance'; fi
fi
if ((plan)); then
  current=uninitialized
  printf 'Operation: %s\n' "$action"
  if [[ -f $instance/server/data/DATA_VERSION ]]; then IFS= read -r current < "$instance/server/data/DATA_VERSION" || :; fi
  printf 'Project: %s\nDirectory: %s\nAuth: %s\nData version: %s\n' "$project" "$instance" "$auth" "$current"
  printf 'Containers: %s %s-pi-agent\n' "$project" "$project"
  if [[ $auth == on ]]; then printf 'Managed Headscale container (if configured in this project): %s-headscale\n' "$project"; fi
  case $action in
    rotate-node) echo 'Replace ingress only; existing images, Hub ID and database stay in place. Requires dial_peer-aware clients.' ;;
    clean-install) echo 'RESET: Hub data, workspaces and owned Tailnet; devices must enroll again.' ;;
    *) echo 'Retain Hub registrations and Tailnet state; do not recreate Headscale.' ;;
  esac
  if [[ $action == upgrade || $action == clean-install ]]; then
    printf 'Revision request: %s\nArtifact run: %s\n' "${commit:-origin/main}" "${run:-auto}"
  else
    echo 'Images: installed versions only'
  fi
  if ((upgrade)); then printf 'Backup directory: %s/%s-backups\n' "$(dirname "$instance")" "$project"; fi
  echo 'Read-only plan; image, port and Docker ownership checks run before deployment.'
  exit 0
fi
umask 077
mkdir -p "$instance"
cd "$instance"
instance=$(pwd -P)
[[ $(docker info --format '{{.OSType}}') == linux ]] || fail 'Linux containers required'
for filter in "com.docker.compose.project=$project" "com.docker.compose.project.working_dir=$instance"; do
  owners=$(docker ps -a --filter "label=$filter" --format '{{.Label "com.docker.compose.project"}}:{{.Label "com.docker.compose.project.working_dir"}}')
  while IFS= read -r owner; do
    [[ -z $owner || $owner == "$project:$instance" ]] || fail 'Compose project or directory is owned by another installation'
  done <<< "$owners"
done
old_headscale=$(docker ps -a --filter "label=com.docker.compose.project=$project" \
  --filter 'label=com.docker.compose.service=headscale' --format '{{.Names}}')
[[ -z $old_headscale || $old_headscale == "$project-headscale" ]] || fail 'existing Headscale container name requires explicit adoption'
for name in "$project" "$project-pi-agent" "$project-headscale"; do
  if owner=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}:{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$name" 2>/dev/null); then
    [[ $owner == "$project:$instance" ]] || fail "$name belongs to another installation"
  elif ((upgrade)) && [[ $name != "$project-headscale" ]]; then fail "cannot back up missing $name"; fi
done
if ((upgrade)) && [[ ! -f server/data/DATA_VERSION || ! -f server/data/hub.db ]]; then fail 'restore existing Hub data before upgrade'; fi
if [[ $auth == off && -n $old_headscale ]]; then fail 'unexpected Headscale in auth-off project'; fi
if [[ $auth == on && $upgrade == 1 ]] && grep -Eq '^COMPOSE_PROFILES=.*headscale' .env; then
  [[ -n $old_headscale ]] || fail 'missing dedicated Headscale; restore before deployment'
  [[ $(docker inspect -f '{{.State.Running}}' "$old_headscale") == true ]] || fail 'Headscale is stopped; restore it before upgrade'
fi
if [[ $auth == on && $action != upgrade && $action != recreate && -z $old_headscale ]]; then fail 'cannot reset an external Headscale'; fi
operation="local-$(date -u +%Y%m%dT%H%M%SZ)-$$"
tmp=$(mktemp -d)
restart_old=()
trap 'resume_previous; rm -rf -- "$tmp"' EXIT
lifecycle() { python3 "$scripts/instance_lifecycle.py" "$1" "$project" "$backup"; }
if [[ $action == recreate ]]; then
  # Use the exact installed Compose files and immutable images, not a new build.
  read -r version target < <(python3 -c 'import json; d=json.load(open(".runtime/local-build.json")); print(d["version"], d["target"])')
  compose=(docker compose --project-name "$project" --env-file .env -f docker-compose.yml)
  if [[ $target == searxng-runtime ]]; then compose+=(-f docker-compose.searxng-bundle.yml); fi
  if [[ -f docker-compose.local.yml ]]; then compose+=(-f docker-compose.local.yml); fi
  compose+=(-f .runtime/local-images.yml)
  hub=$(docker inspect -f '{{.Image}}' "$project")
  pi=$(docker inspect -f '{{.Image}}' "$project-pi-agent")
  # Refuse a changed tag rather than allowing a recreate to upgrade code.
  for service in ai-proxy-hub pi-agent; do
    expected=$hub
    if [[ $service == pi-agent ]]; then expected=$pi; fi
    ref=$("${compose[@]}" config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"][sys.argv[1]]["image"])' "$service")
    [[ $(docker image inspect -f '{{.Id}}' "$ref") == "$expected" ]] || fail "$service image changed; use an upgrade"
  done
  backup_instance
  "${compose[@]}" up -d --no-build --pull never --force-recreate --no-deps ai-proxy-hub pi-agent
  restart_old=()
  verify_local
  if [[ -n $old_headscale ]]; then lifecycle verify; fi
  phase "recreated $project ($version)"
  exit 0
fi
if [[ $action != rotate-node ]]; then
  phase 'resolving source and staging images'
  stage_images
fi
if ((upgrade)); then backup_instance; fi
if [[ $action == rotate-node ]]; then
  lifecycle rotate
  restart_old=()
  phase 'verified new Hub ingress; retired only the previous node'
  exit 0
fi
if [[ $action == clean-install ]]; then
  # Keep the entire previous state outside the new instance, not under its mounts.
  lifecycle reset
  restart_old=()
  upgrade=0
fi
init_local_env "$auth"
printf '%s\n' "$project" > .runtime/deploy-project
mkdir -p server/data
cp "$tmp/source/docker-compose.yml" .
compose=(docker compose --project-name "$project" --env-file .env -f docker-compose.yml)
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
if [[ $auth == off ]]; then
  services=$("${compose[@]}" -f "$override.next" config --services)
  if grep -qx headscale <<< "$services"; then fail 'auth-off cannot start the Headscale profile'; fi
fi
mv "$override.next" "$override"
if ((!upgrade)); then
  cp "$tmp/source/deploy/migrations/data/VERSION" server/data/DATA_VERSION
elif ! cmp -s server/data/DATA_VERSION "$tmp/source/deploy/migrations/data/VERSION"; then
  phase 'migrating data'
  # Never start an older image on partially migrated data.
  restart_old=()
  bash "$tmp/source/deploy/scripts/migrate-data.sh" --data-dir "$PWD/server/data"
fi
mkdir -p server/data/hub-engine-daemon
for file in "$tmp"/hub-engine-daemon-*; do
  mode=755; if [[ $file == *.gz ]]; then mode=644; fi
  dest=server/data/hub-engine-daemon/${file##*/}
  install -m "$mode" "$file" "$dest.next"
  mv "$dest.next" "$dest"
done
phase "starting $project"
compose+=(-f "$override")
if [[ $action == clean-install && $auth == on ]]; then
  "${compose[@]}" up -d --no-build --pull never --force-recreate headscale
  lifecycle bootstrap
fi
if ((upgrade)) || [[ $action == clean-install ]]; then
  app_args=(--no-deps)
  if [[ $action == clean-install ]]; then app_args+=(--force-recreate); fi
  "${compose[@]}" up -d --no-build --pull never "${app_args[@]}" ai-proxy-hub pi-agent
else
  "${compose[@]}" up -d --no-build --pull never
fi
restart_old=()
# Remember what was started even if a container fails its readiness gate;
# retries must back up the new data rather than reinitialize the instance.
cp "$tmp/manifest.json" .runtime/local-build.json
verify_local
if [[ -n $old_headscale ]]; then lifecycle verify; fi
phase "healthy: $version ($revision) in $instance"
