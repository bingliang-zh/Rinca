#!/usr/bin/env bash
# Fleet-device suite on an AUTH-ON Hub (spec 63 mode matrix). Real app + real
# Headscale on one internal Docker network: the fleet enrollment's tailnet
# admission is a PreAuthKey tagged with the owner's derived `tag:fleet-*`; the
# Go gateway joins with its OWN embedded tsnet node (the fleet-device image
# installs no system Tailscale), redeems with that address, and receives the
# Hub's tailnet dial address — every device request after that reaches the Hub
# only through the tailnet ingress (the device surface listens on loopback;
# the public listener structurally cannot serve it). The Hub publishes the
# tailnet policy document (custom mode) at enroll and unenroll, so ACL reach
# for the new fleet tag is proven by traffic, not config. Proves: one node per
# pairing, restart rejoins the SAME identity, sessions plane works over the
# tailnet, and unenroll retires device row, live connection, node, and local
# credential.
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "$HOME/.fleet-device-auth-on.XXXXXXXX")
lab="fleet-auth-on-${work##*.}"
device="$lab-device"
hub="$lab-hub"
hs="$lab-hs"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
device_image=${COMPAT_LAB_FLEET_DEVICE_IMAGE:-compat-lab-fleet-device:ubuntu24}
headscale_image=headscale/headscale:0.29.7
# The suite's wall-clock budget is a first-class assertion (spec 63): slow is
# a failure. Images are verified and binaries built before the clock starts.
wall_clock_limit=300
cleanup() {
  # LAB_KEEP=1 leaves the containers and workdir up for post-mortem debugging.
  [[ ${LAB_KEEP:-} == 1 ]] && return
  docker rm -f "$device" "$hub" "$hs" >/dev/null 2>&1 || true
  docker network rm "$lab" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
if [[ ! -f "$ROOT/server/dist/server.js" ]]; then echo 'Run pnpm build first.' >&2; exit 1; fi
for image in "$hub_image" "$device_image" "$headscale_image"; do docker image inspect "$image" >/dev/null; done
case "$(docker info --format '{{.Architecture}}')" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) exit 1 ;; esac
mkdir "$work/public" "$work/dev" "$work/hub" "$work/hub-data" "$work/hs" "$work/fleet" \
  "$work/fleet/bin" "$work/fleet/app"
chmod 0777 "$work/dev"
# The published Gateway release layout (internal/fleetgateway/release.go): the
# Node Pi worker sidecar files and the installer's Pi setup program under `app/`,
# one Gateway program per supported platform under `bin/`, and the installers at
# the Gateway root. The gateway digests exactly that tree into `gateway.revision`,
# so the lab installs the real layout rather than a stub.
for node_program in pi-images.js pi-native-worker.mjs pi-path.mjs pi-provider.js pi-reply.js pi-ui-component.js pi-ui-dialogs.js; do
  cp "$ROOT/hub-fleet-gateway/$node_program" "$work/fleet/app/$node_program"
done
cp "$ROOT/hub-fleet-gateway/connect.sh" "$ROOT/hub-fleet-gateway/connect.ps1" "$work/fleet/"
for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64 windows-amd64; do
  goos=${target%-*}; goarch=${target#*-}
  case $target in windows-*) suffix=.exe ;; *) suffix= ;; esac
  (cd "$ROOT" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath \
    -o "$work/fleet/bin/hub-fleet-gateway-$target$suffix" ./cmd/hub-fleet-gateway)
  chmod 0755 "$work/fleet/bin/hub-fleet-gateway-$target$suffix"
done
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath \
  -o "$work/public/hub-engine-daemon-linux-$arch" ./cmd/hub-engine-daemon)
chmod 0755 "$work/public/hub-engine-daemon-linux-$arch"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Fleet Device Auth-On Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
sign() {
  local dir=$1 names=$2
  mkdir -p "$dir"
  openssl req -newkey rsa:2048 -nodes -subj '/CN=lab fixture service' -keyout "$dir/server.key" -out "$dir/request" >/dev/null 2>&1
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$names" > "$dir/extensions"
  openssl x509 -req -days 2 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/extensions" -out "$dir/server.pem" >/dev/null 2>&1
}
sign "$work/hs" 'DNS:hs,DNS:compat-headscale.test'
sign "$work/hub" 'DNS:compat-hub.test'
# The dial address certificate must be valid for the address the ingress node
# actually gets; sequential allocation makes the first tailnet node 100.64.0.1.
sign "$work/ingress" 'IP:100.64.0.1,IP:100.64.0.2,IP:100.64.0.3'
start_seconds=$SECONDS
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
headscale() { docker exec "$hs" /ko-app/headscale -c /lab/config.yaml "$@"; }
act_as_device() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem "$@"; }
# Auth-on means real admin auth: form login, then the rotated CSRF token.
hub_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 20 -b /lab-work/jar -H "X-CSRF-Token: $(<"$work/csrf")" \
    "https://compat-hub.test:4443$route" "$@"
}
fleet_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 25 -H "Authorization: Bearer $(<"$work/api-key")" \
    "https://compat-hub.test:4443$route" "$@"
}
device_json() { act_as_device cat "$@"; }
gateway_journal() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  journalctl --no-pager -q ${SINCE:+--since="$SINCE"} "$@" \
  _SYSTEMD_USER_UNIT=hub-fleet-gateway.service 2>/dev/null || true; }
# journalctl --since is a local-time filter inside the container; capture the
# marker only while it is set, and take it from the container's own clock.
journal_mark() { SINCE=$(docker exec "$device" date -u '+%Y-%m-%d %H:%M:%S'); }
# Captured, then grepped: an early `grep -q` exit plus pipefail would report
# the truncated journal writer as the failure.
journal_has() {
  local needle=$1 log
  log=$(gateway_journal)
  grep -qE "$needle" <<<"$log"
}
fleet_node_count() {
  local json
  json=$(headscale nodes list -o json) || return 1
  printf '%s' "$json" | python3 -c 'import json,sys,re
try:
    nodes = json.load(sys.stdin)
except Exception:
    raise SystemExit(1)
# Headscale 0.29 CLI omits logged-out nodes; presence with a tailnet address
# IS the registration proof (spec 63 0.29 decision).
fleet = [n for n in nodes if any(re.fullmatch(r"tag:fleet-[a-f0-9]{16}", t) for t in (n.get("tags") or []))]
assert len(fleet) == int(sys.argv[1]), [(n.get("name"), n.get("tags")) for n in nodes]
if sys.argv[1] != "0":
    assert any(n.get("online") for n in fleet), [(n.get("name"), n.get("online")) for n in fleet]' "$1" 2>/dev/null || return 1
}
hub_node_ready() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
assert any("tag:hub" in (n.get("tags") or []) and any(str(a).startswith("100.64.") for a in (n.get("ip_addresses") or [])) for n in nodes), [(n.get("name"), n.get("tags")) for n in nodes]'
}
reboot_gateway() {
  docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
    systemctl --user restart hub-fleet-gateway.service
}

# The mode boundary asserts itself (spec 63): an authenticated Hub missing its
# HUB_HEADSCALE_* set is a startup configuration error. Captured rather than
# piped into `grep -q` (pipefail + early grep exit would blame the writer).
incomplete=$(docker run --rm --network=none -v "$work/hub-data:/lab-state/data" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data --entrypoint node "$hub_image" \
  --disable-warning=ExperimentalWarning dist/server.js 2>&1 | sed -n 1,40p || true)
grep -q invalid_network_mode_config <<<"$incomplete" \
  || { echo 'An auth-on Hub without HUB_HEADSCALE_* must fail startup.' >&2; exit 1; }

docker network create --internal "$lab" >/dev/null
# Database policy mode: the Hub owns the document and uploads it through the
# API (tailnetPolicySync) — so fleet-tag reach is granted by the Hub at
# enroll time and proven by the traffic below, not by a lab-edited file.
cat > "$work/hs/config.yaml" <<'YAML'
server_url: https://compat-headscale.test:8443
listen_addr: 0.0.0.0:8443
metrics_listen_addr: ''
grpc_listen_addr: 127.0.0.1:50443
unix_socket: /tmp/headscale.sock
tls_cert_path: /lab/server.pem
tls_key_path: /lab/server.key
noise:
  private_key_path: /tmp/noise.key
prefixes:
  v4: 100.64.0.0/24
  allocation: sequential
database:
  type: sqlite
  sqlite:
    path: /tmp/headscale.sqlite
disable_check_updates: true
log:
  level: warn
logtail:
  enabled: false
policy:
  mode: database
dns:
  magic_dns: false
  override_local_dns: false
derp:
  urls: []
  auto_update_enabled: false
  server:
    enabled: true
    region_id: 999
    region_code: lab
    region_name: Lab DERP
    stun_listen_addr: 0.0.0.0:3478
    private_key_path: /tmp/derp.key
    automatically_add_embedded_derp_region: true
    verify_clients: true
YAML
docker run -d --name "$hs" --network "$lab" --network-alias hs --network-alias compat-headscale.test \
  --tmpfs /tmp -v "$work/hs:/lab:ro" "$headscale_image" -c /lab/config.yaml serve >/dev/null
if ! retry 24 headscale users list >/dev/null 2>&1; then docker logs "$hs"; exit 1; fi
headscale users create lab >/dev/null
headscale apikeys create --expiration 1h > "$work/hub/api-token"
headscale preauthkeys create --user 1 --expiration 1h --tags tag:hub > "$work/hub/ingress-key"
python3 -c 'import uuid; print(uuid.uuid4())' > "$work/hub/hub-id"
python3 - "$work/hub-data/credentials.json" <<'PY'
import hashlib, json, sys
json.dump({'adminUsername': 'lab-admin',
           'adminPasswordHash': hashlib.sha256(b'lab-suite-password').hexdigest(),
           'sessionEpoch': 1, 'githubToken': '', 'copilotPlan': '', 'setupAt': 'lab'},
          open(sys.argv[1], 'w'))
PY
chmod 0600 "$work/hub-data/credentials.json"

docker run -d --name "$hub" --network "$lab" --network-alias compat-hub.test --user 0 \
  -v "$work/hub:/lab-hub:ro" -v "$work/public:/lab-public:ro" -v "$work/hub-data:/lab-state/data" \
  -v "$work/ingress:/lab-ingress:ro" -v "$fixtures:/lab-fixtures:ro" \
  -v "$ROOT/server/dist:/app/server/dist:ro" -v "$ROOT/server/engine:/app/server/engine:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data \
  -e HUB_DEVICE_LISTEN_PORT=4100 -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id \
  -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  -e HUB_HEADSCALE_API_URL=https://hs:8443 -e HUB_HEADSCALE_TOKEN_FILE=/lab-hub/api-token \
  -e HUB_HEADSCALE_USER_ID=1 -e HUB_HEADSCALE_TAG=tag:engine \
  -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  --entrypoint bash "$hub_image" -ec 'mkdir -p /lab-state/data/hub-engine-daemon; ln -sf /lab-public/hub-engine-daemon-linux-* /lab-state/data/hub-engine-daemon/;
    node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null
# The device surface must exist at the dial address before any redeem can
# publish it, so the ingress node joins first.
docker exec -d -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id \
  -e HUB_INGRESS_STATE_DIR=/lab-state/ingress -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  -e HUB_INGRESS_JOIN_KEY_FILE=/lab-hub/ingress-key -e HUB_INGRESS_UPSTREAM=127.0.0.1:4100 \
  -e HUB_INGRESS_CERT_FILE=/lab-ingress/server.pem -e HUB_INGRESS_KEY_FILE=/lab-ingress/server.key \
  -e HUB_INGRESS_CA_FILE=/lab-public/ca.pem \
  "$hub" bash -ec 'echo $$ > /lab-state/ingress.pid; exec /lab-public/hub-engine-daemon-linux-* hub-ingress'
retry 40 hub_node_ready 2>/dev/null || { docker logs "$hub" | tail -30; docker logs "$hs" | tail -20; exit 1; }

# The fleet device: systemd in a private cgroup namespace, real Node 22 + Pi
# for the unchanged sidecar, and NO system Tailscale client anywhere.
docker run -d --name "$device" --hostname compat-fleet-device --network "$lab" \
  --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
  -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
  -v "$work/fleet:/lab-gateway:ro" -v "$work/dev:/lab-work" "$device_image" >/dev/null
retry 5 docker exec "$device" bash -ec 'cp /lab-public/ca.pem /usr/local/share/ca-certificates/compat-lab-ca.crt; update-ca-certificates' >/dev/null
docker exec "$device" loginctl enable-linger fixture
retry 20 act_as_device systemctl --user show-environment >/dev/null
retry 25 docker exec "$hub" node -e 'fetch("http://127.0.0.1:4000/health").then(r=>process.exit(r.ok?0:1))'
tailscale_client=$(docker exec "$device" bash -ec 'command -v tailscale || true')
[[ -z $tailscale_client ]] || { echo "the fleet-device image ships a Tailscale client at $tailscale_client" >&2; exit 1; }

# Admin session for state changes.
act_as_device curl -sS --max-time 20 -c /lab-work/jar -o /lab-work/login.html https://compat-hub.test:4443/admin/login
form_csrf=$(python3 -c 'import re,sys; m=re.search(r"name=.csrfToken. value=.([0-9a-f]+).", open(sys.argv[1]).read()); print(m.group(1))' "$work/dev/login.html")
act_as_device curl -sS --max-time 20 -b /lab-work/jar -c /lab-work/jar -o /dev/null \
  --data-urlencode 'username=lab-admin' --data-urlencode 'password=lab-suite-password' \
  --data-urlencode "csrfToken=$form_csrf" https://compat-hub.test:4443/admin/login
act_as_device curl -fsS --max-time 20 -b /lab-work/jar -c /lab-work/jar https://compat-hub.test:4443/admin/api/csrf > "$work/csrf.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["csrfToken"])' "$work/csrf.json" > "$work/csrf"

# The owner key derives the fleet tailnet tag; mint an enrollment with it.
hub_request /admin/api/keys -H 'Content-Type: application/json' -d '{"name":"fleet-auth-on-lab"}' > "$work/key.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["key"])' "$work/key.json" > "$work/api-key"
fleet_request /api/fleet/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/enrollment.json"
enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/enrollment.json")
enroll_token=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$work/enrollment.json")

# Install the published layout into the Gateway home (the installer's job),
# then enroll: the CLI asks the Hub for tailnet admission, joins with its own
# embedded node, and redeems with that node's address.
docker exec --user fixture "$device" bash -ec \
  'install -d -m 0700 "$HOME/.hub-fleet-gateway" && cp -a /lab-gateway/. "$HOME/.hub-fleet-gateway/" \
   && chmod -R u+rwX "$HOME/.hub-fleet-gateway"'
printf '%s\n' "$enroll_token" \
  | docker exec -i --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
    SSL_CERT_FILE=/lab-public/ca.pem NODE_EXTRA_CA_CERTS=/lab-public/ca.pem \
    /home/fixture/.hub-fleet-gateway/bin/hub-fleet-gateway-linux-$arch enroll https://compat-hub.test:4443 \
    > "$work/enroll.log" 2>&1 \
  || { echo 'auth-on fleet enroll failed.' >&2; tail -20 "$work/enroll.log" >&2; exit 1; }
# The auth-on enrollment MUST have joined a tailnet node (the mirror of the
# auth-off suite's zero-mention assertion): the embedded node state proves the
# join happened through the pairing's own identity.
docker exec "$device" bash -ec 'ls -d /home/fixture/.hub-fleet-gateway/pairings/*/tailscale >/dev/null' \
  || { echo 'the auth-on enrollment wrote no embedded node state:'; tail -10 "$work/enroll.log" >&2; exit 1; }

device_json /home/fixture/.hub-fleet-gateway/credentials.json > "$work/credentials.json"
python3 - "$work/credentials.json" <<'PY'
import json, re, sys
pairings = json.load(open(sys.argv[1]))["hubs"]
assert list(pairings) == ["https://compat-hub.test:4443"], list(pairings)
pairing = pairings["https://compat-hub.test:4443"]
assert re.fullmatch(r"[A-Za-z0-9_-]{43}", pairing["deviceToken"]), pairing
# Spec 63 mode binding: the tailnet dial address is persisted at redeem and
# is what every later device request uses — not the bootstrap URL.
assert re.fullmatch(r"https://100\.64\.\d+\.\d+", pairing.get("dialUrl", "")), pairing
assert pairing.get("hubId"), pairing
PY
fleet_request /api/fleet/enrollments | python3 -c 'import json,re,sys
rows = json.load(sys.stdin)["enrollments"]
row, = [row for row in rows if row["id"] == sys.argv[1]]
assert row["usedAt"] and row["deviceId"], row
assert re.fullmatch(r"tag:fleet-[a-f0-9]{16}", row["tag"]), row' "$enroll_id"

# One Pi session in Pi's own layout for the sessions-plane probe.
session_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
docker exec --user fixture "$device" bash -ec \
  'mkdir -p "$HOME/.pi/agent/sessions/-home-fixture-work" "$HOME/work"'
printf '{"type":"session","id":"%s","timestamp":"2026-01-02T03:04:05.000Z","cwd":"/home/fixture/work","version":1}\n{"type":"message","timestamp":1767322000000,"message":{"role":"user","content":"fixture"}}\n{"type":"message","timestamp":1767322060000,"message":{"role":"assistant","content":"answer"}}\n' \
  "$session_id" \
  | docker exec -i --user fixture "$device" bash -ec \
    'cat > "$HOME/.pi/agent/sessions/-home-fixture-work/2026-01-02T03:04:05.000Z_'"$session_id"'.jsonl"'

# Run as a systemd user service.
docker exec -i --user fixture "$device" bash -ec \
  'mkdir -p "$HOME/.config/systemd/user" && cat > "$HOME/.config/systemd/user/hub-fleet-gateway.service"' <<'UNIT'
[Unit]
Description=Hub fleet gateway (auth-on lab)

[Service]
Environment=SSL_CERT_FILE=/lab-public/ca.pem
Environment=NODE_EXTRA_CA_CERTS=/lab-public/ca.pem
ExecStart=/home/fixture/.hub-fleet-gateway/bin/hub-fleet-gateway-linux-ARCH run
Restart=always

[Install]
WantedBy=default.target
UNIT
docker exec --user fixture "$device" bash -ec \
  'sed -i "s/ARCH/'"$arch"'/" "$HOME/.config/systemd/user/hub-fleet-gateway.service"'
docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 systemctl --user daemon-reload
docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 systemctl --user start hub-fleet-gateway.service

device_online() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
devices = json.load(sys.stdin)["devices"]
assert len(devices) == 1, devices
device, = devices
assert device["online"] and device["platform"] == "Linux", device
print(device["id"])' > "$work/device-id"
}
if ! retry 90 device_online; then
  echo 'the fleet device never came online over the tailnet' >&2
  gateway_journal -n 40 >&2 || true
  docker logs "$hub" 2>&1 | tail -20 >&2 || true
  exit 1
fi
device_id=$(<"$work/device-id")
if ! retry 30 journal_has 'hub connected'; then
  echo 'the gateway never reported an accepted device connection' >&2
  gateway_journal -n 40 >&2
  exit 1
fi

# Exactly ONE tailnet node for the pairing, tagged with the owner's derived
# fleet tag, online — an embedded node per Hub pairing, never a host client.
if ! retry 30 fleet_node_count 1; then
  headscale nodes list -o json | python3 -m json.tool >&2 || true
  exit 1
fi
# The device plane arrives structurally through the tailnet: the device
# surface listener lives on loopback and its only peer is the ingress splice.
device_surface_live() {
  docker exec -e 'EXPECT_PORT=4100' -e 'EXPECT_LOCAL=127.0.0.1' "$hub" \
    node /lab-fixtures/probe-peer.cjs >/dev/null
}
if ! retry 15 device_surface_live; then
  docker exec -e 'EXPECT_PORT=4100' "$hub" node /lab-fixtures/probe-peer.cjs >&2 || true
  echo 'no live device-surface session through the tailnet ingress' >&2
  exit 1
fi

# Sessions plane over the tailnet connection.
fleet_sessions() {
  { printf '%s\n%s\n%s\n' "$(<"$work/api-key")" "$device_id" "$session_id"; } \
    | docker exec -i "$hub" node /lab-fixtures/probe-fleet-sessions.cjs > "$work/sessions.json";
}
if ! retry 40 fleet_sessions; then
  echo 'the fixture Pi session never reached the Hub through the tailnet device plane' >&2
  gateway_journal -n 40 >&2
  docker logs "$hub" 2>&1 | tail -20 >&2 || true
  exit 1
fi
python3 - "$work/sessions.json" <<'PY'
import json, sys
body = json.load(open(sys.argv[1]))
assert body["count"] == 1 and body["messageCounts"] == [2], body
PY
printf 'Fleet sessions plane answered through the tailnet device plane: %s\n' "$(<"$work/sessions.json")"

# The Hub sees a gateway revision distinct from the one it publishes (the lab
# layout is deliberately not the Hub's release), computed independently here.
hub_revision=$(act_as_device curl -fsS --max-time 20 \
  https://compat-hub.test:4443/downloads/fleet-gateway/manifest.json \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["revision"])')
expected_revision=$(python3 - "$work/fleet" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
members = [('app/' + n, os.path.join(root, 'app', n)) for n in
           ('pi-images.js', 'pi-native-worker.mjs', 'pi-path.mjs', 'pi-provider.js',
            'pi-reply.js', 'pi-ui-component.js', 'pi-ui-dialogs.js')]
members += [('bin/hub-fleet-gateway-' + p, os.path.join(root, 'bin', 'hub-fleet-gateway-' + p))
            for p in ('darwin-arm64', 'darwin-amd64', 'linux-arm64', 'linux-amd64',
                      'windows-amd64.exe')]
members += [('connect.ps1', os.path.join(root, 'connect.ps1')),
            ('connect.sh', os.path.join(root, 'connect.sh'))]
digest = hashlib.sha256()
for tar, path in sorted(members):
    digest.update(tar.encode())
    digest.update(b':')
    digest.update(hashlib.sha256(open(path, 'rb').read()).digest())
print(digest.hexdigest())
PY
)
device_updatable() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
device, = json.load(sys.stdin)["devices"]
assert device["online"] and device["gatewayUpgradable"], device'
}
if ! retry 30 device_updatable; then
  echo 'the Hub never observed a gateway revision for the device' >&2
  exit 1
fi
[[ $expected_revision != "$hub_revision" ]] \
  || { echo 'lab layout unexpectedly matches the Hub revision; the assertion is vacuous' >&2; exit 1; }

# Restart recovery: the pairing rejoins with the SAME embedded identity —
# still exactly one node, no re-enrollment, sessions plane answers again.
journal_mark
reboot_gateway
if ! retry 60 device_online; then
  echo 'the gateway did not reconnect after restart' >&2
  gateway_journal -n 30 >&2
  exit 1
fi
if ! retry 30 journal_has 'hub connected'; then
  echo 'the restarted gateway never reported a fresh accepted connection' >&2
  gateway_journal -n 30 >&2
  exit 1
fi
if ! retry 30 fleet_node_count 1; then
  echo 'restart produced a second tailnet node (identity not pinned)' >&2
  headscale nodes list -o json | python3 -m json.tool >&2 || true
  exit 1
fi
if ! retry 30 fleet_sessions; then
  echo 'the sessions plane stayed down after restart' >&2
  exit 1
fi
printf 'Restart rejoined the same embedded node: %s\n' "$(<"$work/sessions.json")"

# Unenroll retires everything: the row, the live connection, the tailnet node
# (gracefully — the retired node count is proven below), and the local
# credential (spec 63).
act_as_device curl -sS -o /dev/null --max-time 25 -X DELETE \
  -H "Authorization: Bearer $(<"$work/api-key")" "https://compat-hub.test:4443/api/fleet/devices/$device_id"
fleet_request /api/fleet/devices | python3 -c 'import json,sys; assert json.load(sys.stdin)["devices"] == []'
if ! retry 60 journal_has 'retired this device credential|enroll again'; then
  echo 'the gateway kept dialing with a retired credential' >&2
  gateway_journal -n 40 >&2
  exit 1
fi
if ! retry 60 fleet_node_count 0; then
  echo 'the unenrolled fleet node stayed registered' >&2
  headscale nodes list -o json | python3 -m json.tool >&2 || true
  exit 1
fi
if ! retry 30 device_json /home/fixture/.hub-fleet-gateway/credentials.json \
  | python3 -c 'import json,sys; assert not json.load(sys.stdin)["hubs"]'; then
  echo 'the gateway kept a retired pairing credential on disk' >&2
  exit 1
fi
printf 'Unenroll retired the device row, tailnet node, and local credential\n'

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'fleet-device auth-on suite passed in %ss\n' "$elapsed"
