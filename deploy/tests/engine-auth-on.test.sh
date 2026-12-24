#!/usr/bin/env bash
# Engine-device suite on an AUTH-ON Hub (spec 63 mode matrix). Real app +
# real Headscale on one internal Docker network: mint → admission → redeem
# (dial address returned) → dial over the tailnet dial address → data plane
# on 100.64/10 → plain-network device-surface arrivals refused with
# 403 tailnet_required → unenroll retires node and token. The Hub serves its
# device surface at its tailnet address through the embedded-node ingress —
# no host Tailscale anywhere. Ubuntu runs systemd and the TensorFold wire
# fixtures, not a production engine.
set -euo pipefail
scenario=${1:-resume}
case "$scenario" in fresh|resume) ;; *) echo 'Expected fresh or resume' >&2; exit 2 ;; esac
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "$HOME/.engine-auth-on.XXXXXXXX")
lab="engine-auth-on-${work##*.}"
device="$lab-device"
hub="$lab-hub"
hs="$lab-hs"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
device_image=${COMPAT_LAB_DEVICE_IMAGE:-compat-lab-device:ubuntu24}
headscale_image=headscale/headscale:0.29.7
# The suite's wall-clock budget is a first-class assertion (spec 63): slow
# is a failure. Binaries are built and images verified before the clock.
start_seconds=$SECONDS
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
start_seconds=$SECONDS
# The Hub writes its daemon link as root; keep the parent owned by this
# runner so the EXIT trap can unlink it on a native Linux bind mount.
mkdir -p "$work/public" "$work/dev" "$work/hub-data/hub-engine-daemon"
chmod 0777 "$work/dev"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$work/public/hub-engine-daemon-linux-$arch" ./cmd/hub-engine-daemon)
chmod 0755 "$work/public/hub-engine-daemon-linux-$arch"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Engine Auth-On Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
# Readable by the container's fixture UID even when it differs from the host UID.
chmod 0755 "$work/public"
chmod 0644 "$work/public/ca.pem"
sign() {
  local dir=$1 names=$2
  mkdir "$dir"
  openssl req -newkey rsa:2048 -nodes -subj '/CN=lab fixture service' -keyout "$dir/server.key" -out "$dir/request" >/dev/null 2>&1
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$names" > "$dir/extensions"
  openssl x509 -req -days 2 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/extensions" -out "$dir/server.pem" >/dev/null 2>&1
}
sign "$work/hs" 'DNS:hs,DNS:compat-headscale.test'
sign "$work/hub" 'DNS:compat-hub.test'
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
headscale() { docker exec "$hs" /ko-app/headscale -c /lab/config.yaml "$@"; }
act_as_device() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem "$@"; }
# The auth-on Hub has no trusted-LAN bypass: the suite drives the real
# session login (credentials.json seeded below with a legacy SHA-256 hash
# the server upgrades transparently) and presents the session CSRF token.
hub_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 20 -b /lab-work/jar -H "X-CSRF-Token: $(<"$work/csrf")" \
    "https://compat-hub.test:4443$route" "$@"
}
device_json() { act_as_device cat "$@"; }
# The Hub's own tagged node must be registered before any enrollment can
# publish a dial address; the ingress joins it with the provisioned key.
hub_node_ready() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
# Headscale 0.29 CLI omits logged-out nodes entirely; the presence of a
# tag:hub node with a tailnet address IS the registration proof.
assert any("tag:hub" in (n.get("tags") or []) and any(str(a).startswith("100.64.") for a in (n.get("ip_addresses") or [])) for n in nodes), [(n.get("name"), n.get("tags")) for n in nodes]'
}
node_count() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
assert len([n for n in nodes if "tag:engine" in (n.get("tags") or [])]) == int(sys.argv[1]), [n.get("tags") for n in nodes]' "$1"
}
probe_link() {
  local expected=${1:-} id peer root=/home/fixture/.hub-engine-daemon-managed/pairings
  id=$(<"$work/hub/hub-id")
  peer=$id
  { printf '%s\n' "$id"; device_json "$root/$id/tailnet-address"; device_json "$root/$peer/data-token"; } \
    | docker exec -i -e "EXPECT_STATUS=$expected" "$hub" node /lab-fixtures/probe-link.cjs
}
run_install() {
  # Execute the exact Admin command, passing it through stdin instead of the
  # Docker command line. Its internal pipeline keeps job diagnostics redacted.
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["command"])' "$work/enrollment.json" \
    | docker exec -i --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
      CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem \
      HUB_ENGINE_HOST=spark HUB_ENGINE_MONITOR_ONLY=0 "$@" \
      bash -o pipefail -s
}
reboot_device() {
  docker restart --time=20 "$device" >/dev/null
  retry 30 act_as_device systemctl --user show-environment >/dev/null
  retry 30 act_as_device systemctl --user is-active --quiet hub-engine-daemon-managed.service
}

# Mode boundaries assert themselves (spec 63): an authenticated Hub without
# HUB_HEADSCALE_* is a startup configuration error, and TRUSTED_LAN_MODE=1
# with leftover Headscale settings is one too. These containers must refuse
# to boot long before any tailnet exists.
source "$fixtures/assert-invalid-network-mode.sh"
assert_invalid_network_mode "$hub_image" \
  -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 -e HUB_HEADSCALE_API_URL=https://compat-headscale.test:8443
assert_invalid_network_mode "$hub_image" \
  -e TRUSTED_LAN_MODE=1 -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443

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
  # The Hub reconciles its own rendered policy through the management API
  # and read-back-verifies it before listening (spec 63 startup gate).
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
docker network create --internal "$lab" >/dev/null
docker run -d --name "$hs" --network "$lab" --network-alias hs --network-alias compat-headscale.test \
  --tmpfs /tmp -v "$work/hs:/lab:ro" "$headscale_image" -c /lab/config.yaml serve >/dev/null
if ! retry 24 headscale users list >/dev/null 2>&1; then docker logs "$hs"; exit 1; fi
headscale users create lab >/dev/null
headscale apikeys create --expiration 1h > "$work/hub/api-token"
# The Hub's own node joins tagged tag:hub through this admission.
headscale preauthkeys create --user 1 --expiration 1h --tags tag:hub > "$work/hub/ingress-key"
python3 -c 'import uuid; print(uuid.uuid4())' > "$work/hub/hub-id"
# Auth-on means real admin auth: seed credentials the suite logs in with.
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
  -v "$fixtures:/lab-fixtures:ro" \
  -v "$ROOT/server/dist:/app/server/dist:ro" -v "$ROOT/server/engine:/app/server/engine:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e HUB_ENGINE_LINK_PORT=9193 \
  -e HUB_DEVICE_LISTEN_PORT=4100 \
  -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id \
  -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  -e HUB_HEADSCALE_API_URL=https://hs:8443 -e HUB_HEADSCALE_TOKEN_FILE=/lab-hub/api-token \
  -e HUB_HEADSCALE_USER_ID=1 -e HUB_HEADSCALE_TAG=tag:engine \
  -e HUB_ENGINE_LINK_STATE_DIR=/lab-state/link -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  --entrypoint bash "$hub_image" -ec 'mkdir -p /lab-state/data/hub-engine-daemon; ln -sf /lab-public/hub-engine-daemon-linux-* /lab-state/data/hub-engine-daemon/;
    node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null
# The device surface must exist at the dial address before any enrollment
# can publish it, so the ingress joins first and the Hub resolves its own
# tag:hub node from there.
spawn_ingress_with_env() {
  docker exec -d -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id \
    -e HUB_INGRESS_STATE_DIR=/lab-state/ingress -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
    -e HUB_INGRESS_JOIN_KEY_FILE=/lab-hub/ingress-key -e HUB_INGRESS_UPSTREAM=127.0.0.1:4100 \
    -e HUB_ENGINE_LINK_BIND=127.0.0.1:9193 -e HUB_ENGINE_LINK_FAULT_FILE=/lab-state/link-fault \
    "$hub" bash -ec 'echo $$ > /lab-state/ingress.pid; exec /lab-public/hub-engine-daemon-linux-* hub-ingress'
}
spawn_ingress_with_env
retry 40 hub_node_ready 2>/dev/null || { docker logs "$hub" | tail -30; docker logs "$hs" | tail -20; exit 1; }

docker run -d --name "$device" --hostname compat-device --network "$lab" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
  -v "$work/dev:/lab-work" "$device_image" >/dev/null
# systemd-tmpfiles may race the hook scripts' /tmp scratch on first boot.
retry 5 docker exec "$device" bash -ec 'cp /lab-public/ca.pem /usr/local/share/ca-certificates/compat-lab-ca.crt; update-ca-certificates' >/dev/null
docker exec "$device" loginctl enable-linger fixture
retry 30 docker exec "$device" systemctl is-active --quiet tensorfold-glm53.service
retry 20 act_as_device systemctl --user show-environment >/dev/null
retry 25 docker exec "$hub" node -e 'fetch("http://127.0.0.1:4000/health").then(r=>process.exit(r.ok?0:1))'

# Admin session: form login, then the rotated CSRF token for mutations.
act_as_device curl -sS --max-time 20 -c /lab-work/jar -o /lab-work/login.html https://compat-hub.test:4443/admin/login
form_csrf=$(python3 -c 'import re,sys; m=re.search(r"name=.csrfToken. value=.([0-9a-f]+).", open(sys.argv[1]).read()); print(m.group(1))' "$work/dev/login.html")
act_as_device curl -sS --max-time 20 -b /lab-work/jar -c /lab-work/jar -o /dev/null \
  --data-urlencode 'username=lab-admin' --data-urlencode 'password=lab-suite-password' \
  --data-urlencode "csrfToken=$form_csrf" https://compat-hub.test:4443/admin/login
act_as_device curl -fsS --max-time 20 -b /lab-work/jar -c /lab-work/jar https://compat-hub.test:4443/admin/api/csrf > "$work/csrf.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["csrfToken"])' "$work/csrf.json" > "$work/csrf"
hub_request /health >/dev/null

# The 403 arrival gate cannot be dead code (spec 63): a fleet device-surface
# request arriving over the plain network must be refused as a mode
# violation before authentication.
gate_status=$(act_as_device curl -sS -o /lab-work/gate.json -w '%{http_code}' \
  -H 'Authorization: Bearer not-even-valid' https://compat-hub.test:4443/api/fleet/device/transports)
[[ $gate_status == 403 ]] || { echo "Plain-network device arrival returned $gate_status, want 403." >&2; exit 1; }
grep -q tailnet_required "$work/dev/gate.json" || { cat "$work/dev/gate.json" >&2; exit 1; }

# Fresh setup runs the exact Admin command once. The separate resume
# scenario kills the installer at each early boundary and retries the token.
hub_request /admin/api/engine/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/enrollment.json"
if [[ $scenario == resume ]]; then
  for boundary in binary host-ready; do
    status=0
    run_install BASH_ENV=/lab-fixtures/installer-fault.sh "COMPAT_LAB_CUT=$boundary" \
      2>"$work/install-cut.log" || status=$?
    if [[ $status != 137 ]]; then
      sed -E 's/(token=)[[:alnum:]_-]+/\1[redacted]/g' "$work/install-cut.log" >&2
      echo "Expected SIGKILL at $boundary (exit 137); got exit $status." >&2; exit 1
    fi
    node_count 0
  done
fi
printf 'Engine auth-on onboarding scenario: %s\n' "$scenario"
# The engine service config drives the gear menu: the daemon hot-loads it
# from the watched path even though it is written before the install.
docker exec --user fixture "$device" mkdir -p /home/fixture/.config/rinca
docker exec -i --user fixture "$device" sh -c 'cat > /home/fixture/.config/rinca/engine-services.json' <<JSON
{
  "version": 1,
  "headroom": {"unifiedMiB": 256},
  "services": [
    {"id": "glm", "name": "GLM fixture", "isLlm": true, "endpoint": "http://127.0.0.1:8080",
     "commands": {"start": "sudo /usr/bin/systemctl enable --now tensorfold-glm53.service",
                  "stop": "sudo /usr/bin/systemctl disable --now tensorfold-glm53.service",
                  "status": "systemctl is-active tensorfold-glm53.service"}},
    {"id": "dsv41", "name": "DeepSeek fixture", "isLlm": true, "endpoint": "http://127.0.0.1:8081",
     "commands": {"start": "sudo /usr/bin/systemctl enable --now tensorfold-dsv41.service",
                  "stop": "sudo /usr/bin/systemctl disable --now tensorfold-dsv41.service",
                  "status": "systemctl is-active tensorfold-dsv41.service"}}
  ]
}
JSON

if ! run_install; then
  docker exec "$device" journalctl --no-pager -n 30 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service
  headscale nodes list -o json | python3 -c 'import json,sys; print([(n.get("name"), n.get("tags"), n.get("ip_addresses")) for n in json.load(sys.stdin)])'
  docker logs "$hub" 2>&1 | tail -30
  docker logs "$hs" 2>&1 | grep -Ei 'invalid|unknown|denied|unauthorized|expired|closed|failed' | sed -E 's/(hskey-[A-Za-z0-9_-]+|nodekey:[a-z0-9]+|mkey:[a-z0-9]+)/[redacted]/g' | tail -12 || true
  exit 1
fi
node_count 1
pair_root=/home/fixture/.hub-engine-daemon-managed/pairings
hub_id=$(<"$work/hub/hub-id")


# Redeem carried the Hub tailnet dial address and the agent persisted it:
# every later device request goes to that address, not the bootstrap URL.
dial_url=$(device_json "$pair_root/$hub_id/enrollment.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["dial_url"])')
[[ $dial_url == http://100.64.0.1 ]] || { echo "dial_url = $dial_url, want http://100.64.0.1" >&2; exit 1; }
engine_ip=$(device_json "$pair_root/$hub_id/tailnet-address")
[[ $engine_ip == 100.64.0.* ]] || { echo "engine tailnet address = $engine_ip" >&2; exit 1; }

# Post-redeem device polls carry the real credential; arriving over the
# plain network they are still refused — the gate is the arrival network.
device_token=$(device_json "$pair_root/$hub_id/enrollment.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["device_token"])')
status_gate=$(act_as_device curl -sS -o /lab-work/status-gate.json -w '%{http_code}' \
  -H "Authorization: Bearer $device_token" https://compat-hub.test:4443/engine/status)
[[ $status_gate == 403 ]] || { echo "Plain-network engine/status returned $status_gate, want 403." >&2; exit 1; }
grep -q tailnet_required "$work/dev/status-gate.json"


# The dialed frame plane must come up through the ingress path: the control
# scope grant only becomes grantable once the daemon's dialer has connected
# over the tailnet dial address and announced its surfaces.
enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/enrollment.json")
if ! retry 90 hub_request "/admin/api/engine/enrollments/$enroll_id/control-scope" \
  -X PUT -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null 2>&1; then
  echo "Control scope grant never became grantable for enrollment $enroll_id" >&2
  hub_request /admin/api/engine/enrollments | python3 -m json.tool >&2 || true
  docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || true
  docker logs "$hub" 2>&1 | tail -30 >&2 || true
  exit 1
fi
hub_request /admin/api/hardware/topology > "$work/topology.json"
dump_engine_units() {
  docker exec "$device" systemctl is-active tensorfold-glm53.service tensorfold-dsv41.service >&2 || true
  docker exec "$device" systemctl status --no-pager -n 5 tensorfold-glm53.service tensorfold-dsv41.service >&2 || true
  docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || \
    docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon.service >&2 || true
}

panel_ready() {
  hub_request /admin/api/hardware/control | python3 -c 'import json,sys; c=json.load(sys.stdin); assert len(c["targets"]) == 1 and not c["targets"][0]["errorCode"] and \
    [r["id"] for r in c["targets"][0]["panel"]["rows"]] == ["glm", "dsv41"] and c["targets"][0]["panel"]["rows"][0]["state"] == "running", c'
}
if ! retry 25 panel_ready; then
  echo 'Dialed control probe never answered' >&2
  hub_request /admin/api/hardware/control | python3 -m json.tool >&2 || true
  docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || true
  exit 1
fi
hub_request /admin/api/hardware/topology > "$work/topology.json"
python3 - "$work/topology.json" <<'PY'
import json, sys
card = json.load(open(sys.argv[1]))
assert len(card['targets']) == 1 and len(card['endpoints']) == 2, card
assert card['endpoints'][0]['targetIds'] == [card['targets'][0]['id']], card
assert card['endpoints'][1]['id'] == card['endpoints'][0]['id'] + ':dsv41', card
PY

# Data plane on 100.64/10: inference is forwarded through the Hub's own
# tailnet node to the engine's data-plane port. The auth-on Hub has no
# trusted-LAN bypass, so the request rides a real API key.
hub_request /admin/api/keys -H 'Content-Type: application/json' -d '{"name":"lab-suite"}' > "$work/key.json"
api_key=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["key"])' "$work/key.json")
infer() {
  act_as_device curl -fsS --max-time 20 -H "Authorization: Bearer $api_key" -H 'Content-Type: application/json' \
    -d '{"model":"GLM-5.3-Flash-EXL3","messages":[{"role":"user","content":"fixture"}]}' \
    https://compat-hub.test:4443/api/self-host/v1/chat/completions \
    | python3 -c 'import json,sys; assert json.load(sys.stdin)["choices"][0]["message"]["content"] == "fixture"'
}
retry 35 infer || { echo 'Routed inference over the tailnet data plane never worked.' >&2; exit 1; }
retry 8 probe_link 200
if probe_link 401 2>/dev/null; then echo 'probe unexpectedly accepted wrong credentials' >&2; exit 1; fi

# Plane independence: blinding the data-plane bridge (injected fault) must
# stop inference while the dialed monitor/control plane keeps answering —
# the two planes only share the one node, not each other's sessions.
docker exec "$hub" touch /lab-state/link-fault
retry 25 panel_ready 2>/dev/null || panel_ready
if infer >/dev/null 2>&1; then echo 'Inference must fail while the data-plane bridge is blind.' >&2; exit 1; fi
docker exec "$hub" rm -f /lab-state/link-fault
retry 25 infer
printf 'Data-plane blinding stopped inference without touching the dialed plane\n'

# A service start rides the dialed control plane end to end.
target_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["targets"][0]["id"])' "$work/topology.json")
service() {
  local id=$1 action=$2 expected=$3 out status
  out=$(act_as_device curl -sS --max-time 15 -b /lab-work/jar -H "X-CSRF-Token: $(<"$work/csrf")" -H 'Content-Type: application/json' \
    -d "{\"service\":{\"id\":\"$id\",\"action\":\"$action\"}}" -w $'\n%{http_code}' "https://compat-hub.test:4443/admin/api/hardware/control/$target_id")
  status=${out##*$'\n'}
  [[ $status == "$expected" ]] || { printf 'Unexpected service response: %s\n' "$out" >&2; return 1; }
}
rows_state() {
  hub_request /admin/api/hardware/control > "$work/control-last.json"
  python3 -c 'import json,sys; rows={r["id"]: r["state"] for r in json.load(open(sys.argv[1]))["targets"][0]["panel"]["rows"]}; assert rows == {"glm": sys.argv[2], "dsv41": sys.argv[3]}, rows' "$work/control-last.json" "$1" "$2"
}
service dsv41 start 202
if ! retry 60 rows_state stopped running; then
  echo 'Dialed control never started dsv41.' >&2; cat "$work/control-last.json" >&2
  dump_engine_units
  exit 1
fi
dsv41_infer() {
  local out status
  out=$(act_as_device curl -sS --max-time 20 -b /lab-work/jar -H "Authorization: Bearer $api_key" -H 'Content-Type: application/json' \
    -d '{"model":"DeepSeek-V4.1-Flash-1017","messages":[{"role":"user","content":"fixture"}]}' \
    -w $'\n%{http_code}' https://compat-hub.test:4443/api/self-host/v1/chat/completions) || { echo "dsv41 transport: $out" >&2; return 1; }
  status=${out##*$'\n'}
  [[ $status == 200 ]] || { echo "dsv41 HTTP $status: ${out%$'\n'*}" >&2; return 1; }
  printf '%s\n' "${out%$'\n'*}" | python3 -c 'import json,sys; assert json.load(sys.stdin)["choices"][0]["message"]["content"] == "fixture"'
}
if ! retry 35 dsv41_infer; then
  echo 'The dsv41 route never served the second fixture model.' >&2
  docker exec "$device" bash -ec "curl -sS --max-time 5 -H \"Authorization: Bearer \$(cat /home/fixture/.hub-engine-daemon-managed/pairings/*/data-token)\" http://127.0.0.1:8192/services/dsv41/models" >&2 || true
  hub_request /admin/api/providers >&2 || true
  exit 1
fi
service glm start 202
if ! retry 60 rows_state running stopped; then
  echo 'Dialed control never restored glm.' >&2; cat "$work/control-last.json" >&2
  dump_engine_units
  exit 1
fi

# Steady state survives a device restart: same pairing, same node.
joined_before=$(device_json "$pair_root/$hub_id/tailnet-joined")
reboot_device
retry 30 panel_ready 2>/dev/null
node_count 1
[[ $(device_json "$pair_root/$hub_id/tailnet-joined") == "$joined_before" ]]
retry 8 probe_link 200

# Unenroll retires node and token: the tailnet node is gone, the device
# writes its retirement receipt, and the bridge token stops answering.
hub_request "/admin/api/engine/enrollments/$enroll_id" -X DELETE >/dev/null
# Graceful retirement: the key expires with the call, the node sweep runs
# after the Hub's grace window (spec 63 keeps the still-connected device
# alive long enough to learn its token died).
retry 60 node_count 0 || { echo 'Engine node survived retirement.' >&2; exit 1; }
if ! retry 25 act_as_device test -f "$pair_root/$hub_id/retirement-complete"; then
  echo 'Retirement receipt never landed.' >&2
  docker exec "$device" journalctl --no-pager -q -n 20 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || true
  docker logs "$hub" 2>&1 | tail -15 >&2 || true
  exit 1
fi
device_json "$pair_root/$hub_id/enrollment.json" >/dev/null 2>&1 && { echo 'device token file survived retirement' >&2; exit 1; }
if infer >/dev/null 2>&1; then echo 'Inference must stop after unenroll.' >&2; exit 1; fi
printf 'Unenroll retired the node and the device token together\n'

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'engine auth-on suite passed in %ss\n' "$elapsed"
