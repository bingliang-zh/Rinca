#!/usr/bin/env bash
set -euo pipefail
script=$(cd "$(dirname "$0")/../scripts" && pwd)/deploy-local.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if HOME=$tmp bash "$script" >"$tmp/out" 2>&1; then exit 1; fi
grep -q 'first install requires --auth-mode' "$tmp/out"
test ! -e "$tmp/.rinca/.env"
source "$script"
repo=$(cd "$(dirname "$script")/../.." && pwd)
cd "$tmp"
(
  # With no native Go/Buildx, all three outputs must still use the disposable CLI.
  scripts=$repo/deploy/scripts
  revision=abc operation=test target=searxng-runtime version=1.0.0
  docker() {
    case "$*" in
      'run --rm '*docker:*' buildx inspect'*) ;;
      'run --rm '*docker:*' buildx build '*--load*) echo image >> builds ;;
      'run --rm '*docker:*' buildx build '*type=tar*) echo installers >> builds; tar -cf - -T /dev/null ;;
      *) echo "unexpected host command: docker $*" >&2; exit 1 ;;
    esac
  }
  build_local_images /var/run/docker.sock
  [[ $(<builds) == $'image\nimage\ninstallers' ]]
)
init_local_env off
[[ $(<.env) == TRUSTED_LAN_MODE=1 ]]
test ! -e .runtime/session.env
python3 -c 'import os;assert os.stat(".runtime/secrets.env").st_mode & 0o777 == 0o600'
cp .runtime/secrets.env first
init_local_env off
cmp first .runtime/secrets.env
if docker compose version >/dev/null 2>&1; then
  cp "$repo/docker-compose.yml" .
  hub=local:test pi=local-pi:test auth=off search_url=''
  write_override .runtime/local-images.yml
  docker compose -p rinca-local -f docker-compose.yml -f .runtime/local-images.yml config --format json |
    python3 -c 'import sys,json
services=json.load(sys.stdin)["services"]
hub,pi=[services[k]["environment"] for k in ("ai-proxy-hub","pi-agent")]
assert hub["PI_AGENT_INTERNAL_TOKEN"] == pi["PI_AGENT_INTERNAL_TOKEN"]
assert all(e["PI_SEARCH_PROVIDER"] == "exa" and "SESSION_SECRET" not in e for e in (hub,pi))'
fi
mkdir auth && cd auth
init_local_env on
grep -q '^SESSION_SECRET=' .runtime/session.env
if grep -Eq 'SECRET|TOKEN' .env; then exit 1; fi
python3 "$(dirname "$script")/../tests/local-source.test.py"
