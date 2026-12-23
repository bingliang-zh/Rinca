#!/usr/bin/env bash
set -euo pipefail
script=$(cd "$(dirname "$0")/../scripts" && pwd)/deploy-local.sh
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if HOME=$tmp bash "$script" >"$tmp/out" 2>&1; then exit 1; fi
grep -q 'first install requires --auth-mode' "$tmp/out"
test ! -e "$tmp/.rinca/.env"
source "$script"
cd "$tmp"
init_local_env off
[[ $(<.env) == TRUSTED_LAN_MODE=1 ]]
test ! -e .runtime/session.env
python3 -c 'import os;assert os.stat(".runtime/secrets.env").st_mode & 0o777 == 0o600'
cp .runtime/secrets.env first
init_local_env off
cmp first .runtime/secrets.env
mkdir auth && cd auth
init_local_env on
grep -q '^SESSION_SECRET=' .runtime/session.env
! grep -q 'SECRET\|TOKEN' .env
