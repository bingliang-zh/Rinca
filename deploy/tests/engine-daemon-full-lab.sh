#!/usr/bin/env bash
# Real application/Headscale E2E on an internal Docker network. Ubuntu runs
# systemd and two loopback TensorFold wire fixtures, not a production engine.
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "$HOME/.hub-engine-full-lab.XXXXXXXX")
lab="compat-full-${work##*.}"
device="$lab-device"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
device_image=${COMPAT_LAB_DEVICE_IMAGE:-compat-lab-device:ubuntu24}
headscale_image=headscale/headscale:0.29.7
cleanup() {
  # LAB_KEEP=1 leaves the containers and workdir up for post-mortem debugging.
  [[ ${LAB_KEEP:-} == 1 ]] && return
  docker rm -f "$device" "$lab-hub-a" "$lab-hub-b" "$lab-hs-a" "$lab-hs-b" >/dev/null 2>&1 || true
  docker network rm "$lab" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
if [[ ! -f "$ROOT/server/dist/server.js" ]]; then echo 'Run pnpm build first.' >&2; exit 1; fi
for image in "$hub_image" "$device_image" "$headscale_image"; do docker image inspect "$image" >/dev/null; done
case "$(docker info --format '{{.Architecture}}')" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) exit 1 ;; esac
mkdir "$work/public"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$work/public/hub-engine-daemon-linux-$arch" ./cmd/hub-engine-daemon)
chmod 0755 "$work/public/hub-engine-daemon-linux-$arch"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Engine Daemon Full Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
sign() {
  local dir=$1 names=$2
  mkdir "$dir"
  openssl req -newkey rsa:2048 -nodes -subj '/CN=lab fixture service' -keyout "$dir/server.key" -out "$dir/request" >/dev/null 2>&1
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$names" > "$dir/extensions"
  openssl x509 -req -days 2 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/extensions" -out "$dir/server.pem" >/dev/null 2>&1
}
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
headscale() { docker exec "$lab-hs-$1" /ko-app/headscale -c /lab/config.yaml "${@:2}"; }
spawn_link() { docker exec -d "$lab-hub-$1" bash -ec 'echo $$ > /lab-state/link.pid; exec /lab-public/hub-engine-daemon-linux-* hub-link'; }
stop_link() { docker exec "$lab-hub-$1" bash -ec 'kill -TERM "$(< /lab-state/link.pid)"'; }
act_as_device() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem "$@"; }
hub_request() {
  local side=$1 route=$2; shift 2
  act_as_device curl -fsS --max-time 20 -H 'X-CSRF-Token: trusted-lan' "https://compat-hub-$side.test:4443$route" "$@"
}
probe_link() {
  local side=$1 token_side=$2 expected=${3:-} id peer root=/home/fixture/.hub-engine-daemon-managed/pairings
  id=$(<"$work/hub-$side/hub-id")
  peer=$(<"$work/hub-$token_side/hub-id")
  { printf '%s\n' "$id"; act_as_device cat "$root/$id/tailnet-address";
    act_as_device cat "$root/$peer/data-token"; } \
    | docker exec -i -e "EXPECT_STATUS=$expected" "$lab-hub-$side" node /lab-fixtures/probe-link.cjs
}
node_count() { headscale "$1" nodes list -o json | python3 -c 'import json,sys; assert len(json.load(sys.stdin)) == int(sys.argv[1])' "$2"; }
make_command() {
  local side=$1
  hub_request "$side" /admin/api/engine/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/$side-enrollment.json"
}
run_install() {
  local side=$1; shift
  # Execute the exact Admin command, passing it through stdin instead of the
  # Docker command line. Its internal pipeline keeps job diagnostics redacted.
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["command"])' "$work/$side-enrollment.json" \
    | docker exec -i --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
      CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem HUB_ENGINE_HOST=spark "$@" \
      bash -o pipefail -s
}
reboot_device() {
  docker restart --time=20 "$device" >/dev/null
  retry 30 act_as_device systemctl --user show-environment >/dev/null
  retry 30 act_as_device systemctl --user is-active --quiet hub-engine-daemon-managed.service
}

docker network create --internal "$lab" >/dev/null
for side in a b; do
  hs="$work/hs-$side" hub="$work/hub-$side"
  sign "$hs" "DNS:hs-$side,DNS:compat-headscale-$side.test"
  sign "$hub" "DNS:compat-hub-$side.test"
  cat > "$hs/acl.json" <<'ACL'
{"tagOwners":{"tag:hub":[],"tag:compat":[]},"acls":[{"action":"accept","src":["tag:hub"],"dst":["tag:compat:8192"]}]}
ACL
  cat > "$hs/config.yaml" <<YAML
server_url: https://compat-headscale-$side.test:8443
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
  mode: file
  path: /lab/acl.json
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
  docker run -d --name "$lab-hs-$side" --network "$lab" --network-alias "hs-$side" --network-alias "compat-headscale-$side.test" \
    --tmpfs /tmp -v "$hs:/lab:ro" "$headscale_image" -c /lab/config.yaml serve >/dev/null
  if ! retry 24 headscale "$side" users list >/dev/null 2>&1; then docker logs "$lab-hs-$side"; exit 1; fi
  headscale "$side" users create lab >/dev/null
  headscale "$side" apikeys create --expiration 1h > "$hub/api-token"
  headscale "$side" preauthkeys create --user 1 --expiration 1h --tags tag:hub > "$hub/link-key"
  python3 -c 'import uuid; print(uuid.uuid4())' > "$hub/hub-id"

  docker run -d --name "$lab-hub-$side" --network "$lab" --network-alias "compat-hub-$side.test" --user 0 \
    -v "$hub:/lab-hub:ro" -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
    -v "$ROOT/server/dist:/app/server/dist:ro" -v "$ROOT/server/engine:/app/server/engine:ro" \
    -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e TRUSTED_LAN_MODE=1 -e HUB_ENGINE_LINK_PORT=9193 \
    -e HUB_ENGINE_INSTANCE_ID_FILE=/lab-hub/hub-id \
    -e "HUB_HEADSCALE_LOGIN_URL=https://compat-headscale-$side.test:8443" \
    -e "HUB_HEADSCALE_API_URL=https://hs-$side:8443" -e HUB_HEADSCALE_TOKEN_FILE=/lab-hub/api-token \
    -e HUB_HEADSCALE_USER_ID=1 -e HUB_HEADSCALE_TAG=tag:compat \
    -e "HUB_ENGINE_LINK_BOOTSTRAP_ORIGIN=https://compat-hub-$side.test:4443" -e "HUB_ENGINE_LINK_HEADSCALE_ORIGIN=https://compat-headscale-$side.test:8443" \
    -e HUB_ENGINE_LINK_HUB_ID_FILE=/lab-hub/hub-id -e HUB_ENGINE_LINK_JOIN_KEY_FILE=/lab-hub/link-key \
    -e HUB_ENGINE_LINK_STATE_DIR=/lab-state/link -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
    --entrypoint bash "$hub_image" -ec 'mkdir -p /lab-state/data/hub-engine-daemon; ln -sf /lab-public/hub-engine-daemon-linux-* /lab-state/data/hub-engine-daemon/;
      node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null
  spawn_link "$side"
done

docker run -d --name "$device" --hostname compat-device --network "$lab" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" "$device_image" >/dev/null
retry 30 docker exec "$device" systemctl is-active --quiet tensorfold-glm53.service
docker exec "$device" bash -ec 'cp /lab-public/ca.pem /usr/local/share/ca-certificates/compat-lab-ca.crt; update-ca-certificates' >/dev/null
docker exec "$device" loginctl enable-linger fixture
retry 20 act_as_device systemctl --user show-environment >/dev/null
for side in a b; do
  retry 25 hub_request "$side" /health >/dev/null
  retry 20 docker exec "$lab-hub-$side" bash -ec 'kill -0 "$(< /lab-state/link.pid)"'
done

for side in a b; do
  make_command "$side"
  if [[ $side == a ]]; then
    for boundary in binary host-ready; do
      if run_install a BASH_ENV=/lab-fixtures/installer-fault.sh "COMPAT_LAB_CUT=$boundary"; then
        echo "Expected a real installer kill at $boundary." >&2; exit 1
      fi
      node_count a 1
    done
    # The real Hub persists the grant and the lab ingress drops only the
    # reply. Whether the installer notices inside this run depends on when the
    # drop races its own retry; what spec 63 guarantees is that the join
    # completes through the continuation proof, so this run may fail but the
    # retry below must finish the enrollment without re-joining.
    docker exec "$lab-hub-$side" touch /lab-state/drop-after-key
    run_install "$side" || true
    # The join landed exactly once: one Headscale node exists, and the loop's
    # final run_install below must accept it through the continuation proof.
    node_count "$side" 1
  else
    # A real outage while B has joined but the Hub has not accepted it yet:
    # the outage is durable, so even the daemon's bounded finalize retries
    # exhaust, the install fails, and the rebooted retry must finish the
    # enrollment from the pairing checkpoint.
    docker exec "$lab-hub-$side" touch /lab-state/drop-before-enroll
    if run_install "$side"; then echo 'Expected enrollment to fail during the durable enroll outage.' >&2; exit 1; fi
    docker exec "$lab-hub-$side" rm -f /lab-state/drop-before-enroll
    node_count "$side" 2
    saved_b=$(act_as_device cat "/home/fixture/.hub-engine-daemon-managed/pairings/$(<"$work/hub-b/hub-id")/tailnet-joined")
    reboot_device
  fi
  if ! run_install "$side"; then
    docker exec "$device" journalctl --no-pager -n 30 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service
    probe_link "$side" "$side" || true
    headscale "$side" nodes list -o json | python3 -c 'import json,sys; print([(n.get("name"), n.get("ip_addresses")) for n in json.load(sys.stdin)])'
    docker logs "$lab-hs-$side" 2>&1 | grep -Ei 'invalid|unknown|denied|unauthorized|expired|closed|failed' | sed -E 's/(hskey-[A-Za-z0-9_-]+|nodekey:[a-z0-9]+|mkey:[a-z0-9]+)/[redacted]/g' | tail -12 || true
    act_as_device curl -fsS --max-time 3 -o /dev/null -w 'Headscale handshake HTTP %{http_code}\n' "https://compat-headscale-$side.test:8443/key?v=130" || true
    docker logs "$lab-hub-$side" 2>&1 | tail -20
    exit 1
  fi
  node_count "$side" 2
  if [[ $side == b ]]; then
    [[ $(act_as_device cat "/home/fixture/.hub-engine-daemon-managed/pairings/$(<"$work/hub-b/hub-id")/tailnet-joined") == "$saved_b" ]]
  fi
  # Mode control is a scope bit the admin grants; enabling it requires the
  # dialed frame connection to be up and announcing control (spec 63). Retry
  # until the daemon's dialer has connected and reported the control surface.
  enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/$side-enrollment.json")
  # The dialer retries with backoff up to 30 s, so the frame plane can take
  # over half a minute after a failed-then-retried install to appear.
  if ! retry 90 hub_request "$side" "/admin/api/engine/enrollments/$enroll_id/control-scope" \
    -X PUT -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null 2>&1; then
    echo "Control scope grant never became grantable on $side for enrollment $enroll_id" >&2
    hub_request "$side" /admin/api/engine/enrollments | python3 -m json.tool >&2 || true
    docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || true
    docker logs "$lab-hub-$side" 2>&1 | tail -20 >&2 || true
    exit 1
  fi
  hub_request "$side" /admin/api/hardware/topology > "$work/$side-topology.json"
  # The first frame-plane GetStatus can lose the 5 s race while the local
  # controller enumerates its services; poll until the dialed control probe
  # answers, then keep the payload for the later assertions.
  control_ready() {
    hub_request "$1" /admin/api/hardware/control | python3 -c 'import json,sys; c=json.load(sys.stdin); assert len(c["targets"]) == 1 and c["targets"][0]["observedMode"] == "glm" and not c["targets"][0]["errorCode"], c'
  }
  if ! retry 25 control_ready "$side"; then
    echo "Dialed control probe never answered on $side" >&2
    hub_request "$side" /admin/api/hardware/control | python3 -m json.tool >&2 || true
    docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || true
    exit 1
  fi
  hub_request "$side" /admin/api/hardware/control > "$work/$side-control.json"
  python3 - "$work/$side-topology.json" "$work/$side-control.json" <<'PY'
import json, sys
card = json.load(open(sys.argv[1]))
control = json.load(open(sys.argv[2]))
assert len(card['targets']) == len(card['endpoints']) == 1, card
assert card['endpoints'][0]['targetIds'] == [card['targets'][0]['id']], card
assert len(control['targets']) == 1 and control['targets'][0]['observedMode'] == 'glm', control
PY
done
for side in a b; do
  hubId=$(<"$work/hub-$side/hub-id")
  act_as_device cat "/home/fixture/.hub-engine-daemon-managed/pairings/$hubId/tailnet-address" > "$work/$side-ip"
done
[[ $(<"$work/a-ip") == $(<"$work/b-ip") ]]
printf 'Both actual Hubs enrolled the same engine device at identical device IPv4 %s\n' "$(<"$work/a-ip")"

for side in a b; do
  retry 8 probe_link "$side" "$side" 200
  other=a; if [[ $side == a ]]; then other=b; fi
  probe_link "$side" "$other" 401
  retry 35 hub_request "$side" /api/self-host/v1/models > "$work/$side-models.json"
  python3 - "$work/$side-models.json" <<'PY'
import json, sys
assert any(m['id'] == 'GLM-5.3-Flash-EXL3' for m in json.load(open(sys.argv[1]))['data'])
PY
done

control_is() {
  hub_request "$1" /admin/api/hardware/control | python3 -c 'import json,sys; item, = json.load(sys.stdin)["targets"]; assert item["observedMode"] == sys.argv[1] and item["ready"] and not item["errorCode"] and (item["operation"] or {}).get("state") != "pending"' "$2"
}
operation_matches() {
  local side=$1 owner=$2
  hub_request "$side" /admin/api/hardware/control | python3 -c 'import json,sys; item, = json.load(sys.stdin)["targets"]; assert item["operation"]["state"] == "complete" and item["operation"]["id"] == sys.argv[1]' "$(<"$work/$owner-last-operation")"
}
infer() {
  hub_request "$1" /api/self-host/v1/chat/completions -H 'Content-Type: application/json' \
    -d "{\"model\":\"$2\",\"messages\":[{\"role\":\"user\",\"content\":\"fixture\"}]}" \
    | python3 -c 'import json,sys; assert json.load(sys.stdin)["choices"][0]["message"]["content"] == "fixture"'
}
card_is_fresh() {
  hub_request "$1" /admin/api/hardware/status | python3 -c 'import json,sys; card, = json.load(sys.stdin)["targets"]; slot, = card["inferenceSlots"]; assert card["availability"] == "fresh" and slot["state"] == "fresh" and slot["backend"] == "tensorfold"'
}
switch() {
  local side=$1 mode=$2 expected=$3 id out status
  id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["targets"][0]["id"])' "$work/$side-topology.json")
  out=$(act_as_device curl -sS --max-time 15 -H 'X-CSRF-Token: trusted-lan' -H 'Content-Type: application/json' \
    -d "{\"mode\":\"$mode\"}" -w $'\n%{http_code}' "https://compat-hub-$side.test:4443/admin/api/hardware/control/$id")
  status=${out##*$'\n'}
  if [[ $status != "$expected" ]]; then printf 'Unexpected switch response: %s\n' "$out" >&2; return 1; fi
  if [[ $expected == 409 ]]; then
    python3 -c 'import json,sys; assert json.load(sys.stdin)["error"]["code"] == "operation_pending"' <<< "${out%$'\n'*}"
  else
    python3 -c 'import json,sys; print(json.load(sys.stdin)["operation"]["id"])' <<< "${out%$'\n'*}" > "$work/$side-last-operation"
  fi
}
for side in a b; do
  printf 'Checking Hub %s card and routed inference\n' "$side"
  if ! retry 30 card_is_fresh "$side" 2>/dev/null; then card_is_fresh "$side"; fi
  infer "$side" GLM-5.3-Flash-EXL3
done
printf 'Checking device-wide switch arbitration and Hub A link loss\n'
switch a dsv41 202
switch b glm 409
stop_link a
# The link relay carries device-bound inference only (spec 63). While it is
# down, Hub A must refuse inference without falling back to the direct
# address, yet the dialed frame plane must keep the control card answering —
# proof the data plane and the monitor/control plane are independent.
retry 25 control_is a dsv41 2>/dev/null
if hub_request a /api/self-host/v1/chat/completions -H 'Content-Type: application/json' \
  -d '{"model":"GLM-5.3-Flash-EXL3","messages":[{"role":"user","content":"fixture"}]}' >/dev/null 2>&1; then
  echo 'An offline paired transport must not fall back to a direct model request.' >&2; exit 1
fi
retry 25 control_is b dsv41 2>/dev/null
operation_matches b a
retry 8 probe_link b b 200
spawn_link a
retry 8 probe_link a a 200
retry 25 control_is a dsv41 2>/dev/null
operation_matches a a
switch b glm 202
switch a dsv41 409
retry 25 control_is a glm 2>/dev/null
retry 25 control_is b glm 2>/dev/null
operation_matches a b
operation_matches b b
printf 'Crossed credentials rejected; both Hubs switch, share one pending operation, and remain isolated during link loss\n'

reboot_device
for side in a b; do
  retry 30 control_is "$side" glm 2>/dev/null
  node_count "$side" 2
  pair_id=$(<"$work/hub-$side/hub-id")
  [[ $(act_as_device cat "/home/fixture/.hub-engine-daemon-managed/pairings/$pair_id/tailnet-joined") == $(<"$work/$side-ip") ]]
done

old_a=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/a-enrollment.json")
hub_request a "/admin/api/engine/enrollments/$old_a" -X DELETE >/dev/null
node_count a 1
node_count b 2
hub_a_id=$(<"$work/hub-a/hub-id")
hub_b_id=$(<"$work/hub-b/hub-id")
root=/home/fixture/.hub-engine-daemon-managed/pairings
retry 25 act_as_device test -f "$root/$hub_a_id/retirement-complete"
act_as_device test ! -e "$root/$hub_a_id/tailscale"
control_is b glm
retry 8 probe_link b b 200
printf 'Device restart preserved both nodes; revoking Hub A retired only its pairing\n'

# Spend A's new admission in a disposable node and discard its local store.
# This reproduces the remote-committed/local-uncommitted boundary without a
# timing race against tsnet's disk writes. No real device is involved.
act_as_device systemctl --user stop hub-engine-daemon-managed.service
make_command a
if run_install a BASH_ENV=/lab-fixtures/installer-fault.sh COMPAT_LAB_CUT=service-start; then
  echo 'Expected a real installer kill before service startup.' >&2; exit 1
fi
act_as_device test -s "$root/$hub_a_id/join-key"
docker exec -d --user fixture \
  -e "HUB_ENGINE_LINK_HUB_ID=$hub_a_id" -e HUB_ENGINE_LINK_BOOTSTRAP_ORIGIN=https://compat-hub-a.test:4443 \
  -e HUB_ENGINE_LINK_HEADSCALE_ORIGIN=https://compat-headscale-a.test:8443 -e "HUB_ENGINE_LINK_JOIN_KEY_FILE=$root/$hub_a_id/join-key" \
  -e HUB_ENGINE_LINK_STATE_DIR=/home/fixture/.orphan-tailnet -e HUB_ENGINE_LINK_BIND=127.0.0.1:9194 \
  -e SSL_CERT_FILE=/lab-public/ca.pem "$device" bash -ec 'echo $$ > "$HOME/.orphan.pid"; exec /lab-public/hub-engine-daemon-linux-* hub-link'
retry 25 node_count a 2 2>/dev/null
orphan=$(headscale a nodes list -o json | python3 -c 'import json,sys; print(max(int(n["id"]) for n in json.load(sys.stdin)))')
act_as_device bash -ec 'kill -TERM "$(< "$HOME/.orphan.pid")"; rm -rf -- "$HOME/.orphan-tailnet"'
# Lose the delivery of the final success reply, too: the device receipt can
# recover acceptance without submitting a second registration.
docker exec "$lab-hub-a" touch /lab-state/drop-after-enroll
run_install a
node_count a 2
node_count b 2
headscale a nodes list -o json | python3 -c 'import json,sys; assert int(sys.argv[1]) not in [int(n["id"]) for n in json.load(sys.stdin)]' "$orphan"
# The re-enrolled pairing is a fresh device row: its control scope needs the
# admin grant again, and granting needs the dialer connected (spec 63).
new_a=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/a-enrollment.json")
retry 90 hub_request a "/admin/api/engine/enrollments/$new_a/control-scope" \
  -X PUT -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null
retry 25 control_is a glm 2>/dev/null
retry 25 control_is b glm 2>/dev/null
retry 8 probe_link a a 200
printf 'Real installer interruption matrix passed, including orphan repair and the lost final reply\n'
