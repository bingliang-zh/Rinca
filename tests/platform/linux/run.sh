#!/usr/bin/env bash
# Native only on disposable GitHub Linux VMs. The default runs in a separate
# systemd container; never install anything into the developer's login.
set -euo pipefail
umask 077
surface=${1:?engine or fleet}; mode=${2:?on or off}; kind=${3:-container}
case "$surface:$mode" in engine:on|engine:off|fleet:on|fleet:off) ;; *) exit 2 ;; esac
case $kind in
  native) [[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux && $(uname -s) == Linux && $EUID != 0 && -n ${RUNNER_TEMP:-} ]] || { echo 'Native platform testing requires a disposable GitHub-hosted Linux runner.' >&2; exit 2; } ;;
  container) ;;
  *) exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
fixtures="$repo/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "$HOME/.rinca-irl.XXXXXXXX")
lab="irl-${work##*.}"; hub=$lab-hub; hs=$lab-hs; device=$lab-device
image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
evidence=${PLATFORM_EVIDENCE:-$PWD/platform-$surface-$mode-$kind.json}
[[ ! -e $evidence ]] || { rmdir "$work"; echo 'Expected a new evidence path' >&2; exit 2; }
cleanup() {
  if [[ $kind == native && -f $work/hosts ]]; then
    sudo -n python3 - "$lab" <<'PY'
import sys
from pathlib import Path
p=Path('/etc/hosts'); suffix=' # '+sys.argv[1]+'\n'
p.write_text(''.join(line for line in p.read_text().splitlines(True) if not line.endswith(suffix)))
PY
    systemctl --user unset-environment SSL_CERT_FILE NODE_EXTRA_CA_CERTS || true
  fi
  docker rm -fv "$device" "$hub" "$hs" >/dev/null 2>&1 || true
  docker network rm "$lab" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
retry() { local i; for i in {1..45}; do if "$@"; then return; fi; sleep 1; done; return 1; }
case $(docker info --format '{{.Architecture}}') in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) exit 2 ;; esac
mkdir "$work/public" "$work/hub" "$work/hs" "$work/out"
chmod 755 "$work/public"
cp "$repo/web/app/src/fleet/connectCommand.ts" "$work/public/"
cp "$fixtures/engine.py" "$work/public/"
bin=hub-engine-daemon-linux-$arch
if [[ -n ${PLATFORM_RELEASE_DIR:-} ]]; then
  cp "$PLATFORM_RELEASE_DIR/$bin" "$work/public/$bin"
else
  (cd "$repo" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$work/public/$bin" ./cmd/hub-engine-daemon)
fi
chmod 755 "$work/public/$bin"; chmod 644 "$work/public/"{connectCommand.ts,engine.py}
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=IRL-CA -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" 2>/dev/null
chmod 644 "$work/public/ca.pem"
sign() {
  local dir=$work/$1
  openssl req -newkey rsa:2048 -nodes -subj /CN=IRL -keyout "$dir/server.key" -out "$dir/request" 2>/dev/null
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$2" > "$dir/ext"
  openssl x509 -req -days 1 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/ext" -out "$dir/server.pem" 2>/dev/null
}
sign hub DNS:compat-hub.test
docker network create "$lab" >/dev/null
headscale() { docker exec "$hs" /ko-app/headscale -c /lab/config.yaml "$@"; }
nodes() { headscale nodes list -o json | python3 -c 'import json,sys; a=json.load(sys.stdin);sys.exit(not(len(a)==1 and "tag:hub" in a[0]["tags"]))'; }
settings=(-e TRUSTED_LAN_MODE=1)
if [[ $mode == on ]]; then
  sign hs DNS:hs,DNS:compat-headscale.test
  cp "$here/headscale.yaml" "$work/hs/config.yaml"
  docker run -d --name "$hs" --network "$lab" --network-alias hs --network-alias compat-headscale.test \
    --tmpfs /tmp -v "$work/hs:/lab:ro" headscale/headscale:0.29.7 -c /lab/config.yaml serve >/dev/null
  retry headscale users list >/dev/null 2>&1
  headscale users create lab >/dev/null
  headscale apikeys create --expiration 1h > "$work/hub/api-token"
  headscale preauthkeys create --user 1 --expiration 1h --tags tag:hub > "$work/hub/ingress-key"
  python3 -c 'import uuid;print(uuid.uuid4())' > "$work/hub/hub-id"
  python3 -c 'import json,hashlib;print(json.dumps(dict(adminUsername="lab-admin",adminPasswordHash=hashlib.sha256(b"lab-suite-password").hexdigest(),sessionEpoch=1,githubToken="",copilotPlan="",setupAt="lab")))' > "$work/hub/credentials.json"
  settings=(-e HUB_ENGINE_LINK_PORT=9193 -e HUB_DEVICE_LISTEN_PORT=4100 -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id
    -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 -e HUB_HEADSCALE_API_URL=https://hs:8443
    -e HUB_HEADSCALE_TOKEN_FILE=/lab-hub/api-token -e HUB_HEADSCALE_USER_ID=1 -e HUB_HEADSCALE_TAG=tag:engine
    -e HUB_ENGINE_LINK_STATE_DIR=/lab-state/link -e HUB_TAILNET_NODE_GRACE_MS=10000)
fi
docker run -d --name "$hub" --network "$lab" --network-alias compat-hub.test --user 0 \
  -v "$work/hub:/lab-hub:ro" -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  "${settings[@]}" --entrypoint bash "$image" -ec '
    mkdir -p /lab-state/data/hub-engine-daemon; ln -s /lab-public/hub-engine-daemon-linux-* /lab-state/data/hub-engine-daemon/
    if [[ -f /lab-hub/credentials.json ]]; then cp /lab-hub/credentials.json /lab-state/data/; fi
    node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null
if [[ $mode == on ]]; then
  docker exec -d -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id -e HUB_INGRESS_STATE_DIR=/lab-state/ingress \
    -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 -e HUB_INGRESS_JOIN_KEY_FILE=/lab-hub/ingress-key \
    -e HUB_INGRESS_UPSTREAM=127.0.0.1:4100 -e HUB_ENGINE_LINK_BIND=127.0.0.1:9193 "$hub" "/lab-public/$bin" hub-ingress
  retry nodes 2>/dev/null
fi
retry docker exec "$hub" node -e 'fetch("http://127.0.0.1:4000/health").then(r=>process.exit(r.ok?0:1))' 2>/dev/null
if [[ $kind == native ]]; then
  # Linux Docker bridges are reachable by their host. Nothing is published to other machines.
  ip() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
  printf '%s compat-hub.test # %s\n' "$(ip "$hub")" "$lab" > "$work/hosts"
  if [[ $mode == on ]]; then printf '%s compat-headscale.test # %s\n' "$(ip "$hs")" "$lab" >> "$work/hosts"; fi
  sudo -n tee -a /etc/hosts < "$work/hosts" >/dev/null
  sudo -n loginctl enable-linger "$(id -un)"
  export XDG_RUNTIME_DIR=/run/user/$(id -u)
  retry systemctl --user show-environment >/dev/null 2>&1
  systemctl --user set-environment SSL_CERT_FILE="$work/public/ca.pem" NODE_EXTRA_CA_CERTS="$work/public/ca.pem"
  python3 -B "$here/scenario.py" "$surface" "$mode" "$kind" "$work/public" "$work/out"
else
  chmod 777 "$work/out"
  docker run -d --name "$device" --hostname irl-device --network "$lab" --privileged --cgroupns=private \
    --tmpfs /run --tmpfs /run/lock -v "$work/public:/lab-public:ro" -v "$here:/lab-driver:ro" \
    -v "$work/out:/lab-out" "${COMPAT_LAB_FLEET_DEVICE_IMAGE:-compat-lab-fleet-device:ubuntu24}" >/dev/null
  retry docker exec "$device" loginctl enable-linger fixture 2>/dev/null
  as_user() { docker exec -u fixture -w /home/fixture -e HOME=/home/fixture -e XDG_RUNTIME_DIR=/run/user/1000 "$device" "$@"; }
  retry as_user systemctl --user show-environment >/dev/null 2>&1
  as_user systemctl --user set-environment SSL_CERT_FILE=/lab-public/ca.pem NODE_EXTRA_CA_CERTS=/lab-public/ca.pem
  as_user python3 -B /lab-driver/scenario.py "$surface" "$mode" "$kind" /lab-public /lab-out
fi
if [[ $mode == on ]]; then retry nodes 2>/dev/null || { echo 'Headscale did not retire the test node' >&2; exit 1; }; fi
cp "$work/out/evidence.json" "$evidence"
printf '%s/%s Linux %s passed; evidence: %s\n' "$surface" "$mode" "$kind" "$evidence"
