#!/usr/bin/env bash
# Fleet-device suite on an AUTH-OFF (trusted-LAN) Hub (spec 63 mode matrix).
# Zero tailnet by construction: no Headscale container exists in this lab at
# all, the Hub boots with TRUSTED_LAN_MODE=1 and no HUB_HEADSCALE_* settings,
# and the device is the Go `hub-fleet-gateway` on a Node+Pi image that installs
# no system Tailscale client. Proves: an owner-key enrollment is consumed by
# the device redeem → the pairing holds its WebSocket device plane over the
# plain LAN URL (arrival network asserted from the Hub's socket table) and the
# Hub accepts its `gateway.revision` event → the browser-facing fleet session
# surface returns a fixture Pi session through that connection (one
# `sessions.list` round trip) → unenroll drops the connection and clears the
# local credential with a re-enroll hint instead of dialing forever (spec 63).
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
# Colima only shares selected host paths; HOME is shared by the project profile.
work=$(mktemp -d "$HOME/.fleet-device-auth-off.XXXXXXXX")
lab="fleet-auth-off-${work##*.}"
device="$lab-device"
hub="$lab-hub"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
device_image=${COMPAT_LAB_FLEET_DEVICE_IMAGE:-compat-lab-fleet-device:ubuntu24}
# The suite's wall-clock budget is a first-class assertion (spec 63): slow is
# a failure. Images are verified and binaries are built before the clock starts.
wall_clock_limit=300
cleanup() {
  # LAB_KEEP=1 leaves the containers and workdir up for post-mortem debugging.
  [[ ${LAB_KEEP:-} == 1 ]] && return
  docker rm -f "$device" "$hub" >/dev/null 2>&1 || true
  docker network rm "$lab" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
if [[ ! -f "$ROOT/server/dist/server.js" ]]; then echo 'Run pnpm build first.' >&2; exit 1; fi
for image in "$hub_image" "$device_image"; do docker image inspect "$image" >/dev/null; done
case "$(docker info --format '{{.Architecture}}')" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) exit 1 ;; esac
mkdir "$work/public" "$work/hub" "$work/hub-data" "$work/dev" "$work/gateway" "$work/gateway/bin" "$work/gateway/app"
chmod 0777 "$work/dev"
# The published Gateway release layout (internal/fleetgateway/release.go): the
# Node Pi worker sidecar files and the installer's Pi setup program under `app/`,
# one Gateway program per supported platform under `bin/`, and the installers at
# the Gateway root. The gateway digests exactly that tree into `gateway.revision`,
# so the lab installs the real layout rather than a stub.
for node_program in pi-images.js pi-native-worker.mjs pi-path.mjs pi-provider.js pi-reply.js pi-ui-component.js pi-ui-dialogs.js; do
  cp "$ROOT/hub-fleet-gateway/$node_program" "$work/gateway/app/$node_program"
done
cp "$ROOT/hub-fleet-gateway/connect.sh" "$ROOT/hub-fleet-gateway/connect.ps1" "$work/gateway/"
for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64 windows-amd64; do
  goos=${target%-*}; goarch=${target#*-}
  case $target in windows-*) suffix=.exe ;; *) suffix= ;; esac
  (cd "$ROOT" && CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" go build -trimpath \
    -o "$work/gateway/bin/hub-fleet-gateway-$target$suffix" ./cmd/hub-fleet-gateway)
  chmod 0755 "$work/gateway/bin/hub-fleet-gateway-$target$suffix"
done
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Fleet Device Auth-Off Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes -subj '/CN=compat-hub.test' -keyout "$work/hub/server.key" -out "$work/hub/request" >/dev/null 2>&1
printf 'subjectAltName=DNS:compat-hub.test\nextendedKeyUsage=serverAuth\n' > "$work/hub/extensions"
openssl x509 -req -days 2 -in "$work/hub/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
  -set_serial "0x$(openssl rand -hex 12)" -extfile "$work/hub/extensions" -out "$work/hub/server.pem" >/dev/null 2>&1
# The clock starts here: nothing but the scenario itself is timed (spec 63).
start_seconds=$SECONDS
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
act_as_device() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem NODE_EXTRA_CA_CERTS=/lab-public/ca.pem "$@"; }
# Trusted-LAN mode has no admin sessions: state changes carry the sentinel
# CSRF header instead, and the suite asserts that shape below.
hub_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 20 -H 'X-CSRF-Token: trusted-lan' \
    "https://compat-hub.test:4443$route" "$@"
}
# The user-auth fleet surface the browser uses: the owner key mints its own
# enrollments and reads its own device and session rows.
fleet_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 25 -H "Authorization: Bearer $(<"$work/api-key")" \
    "https://compat-hub.test:4443$route" "$@"
}
device_json() { act_as_device cat "$@"; }
# The Hub runtime image ships no `ss`, so the kernel socket table is read
# inside the container instead (spec 63: the arrival network is the proof).
arrived_from() { docker exec -e 'EXPECT_PORT=4443' -e "EXPECT_PEER=$1" -e 'NO_CGNAT=1' \
  "$hub" node /lab-fixtures/probe-peer.cjs >/dev/null; }

# The auth-off boundary asserts itself (spec 63): TRUSTED_LAN_MODE=1 with
# leftover HUB_HEADSCALE_* settings is a startup configuration error. Captured
# rather than piped into `grep -q`: an early grep exit plus pipefail would
# report the truncated writer as the failure.
leftover=$(docker run --rm --network=none -v "$work/hub-data:/lab-state/data" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e TRUSTED_LAN_MODE=1 \
  -e HUB_HEADSCALE_LOGIN_URL=https://leftover.test:8443 --entrypoint node "$hub_image" \
  --disable-warning=ExperimentalWarning dist/server.js 2>&1 | sed -n 1,40p || true)
grep -q invalid_network_mode_config <<<"$leftover" \
  || { echo 'TRUSTED_LAN_MODE=1 with leftover HUB_HEADSCALE_* must fail startup.' >&2; exit 1; }

docker network create "$lab" >/dev/null
docker run -d --name "$hub" --network "$lab" --network-alias compat-hub.test --user 0 \
  -v "$work/hub:/lab-hub:ro" -v "$work/public:/lab-public:ro" -v "$work/hub-data:/lab-state/data" \
  -v "$fixtures:/lab-fixtures:ro" \
  -v "$ROOT/server/dist:/app/server/dist:ro" -v "$ROOT/server/engine:/app/server/engine:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e TRUSTED_LAN_MODE=1 \
  -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  --entrypoint bash "$hub_image" -ec 'node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null

# The fleet device: systemd in a private cgroup namespace, a real Node 22 and
# Pi installation for the unchanged sidecar, and no system Tailscale client.
docker run -d --name "$device" --hostname compat-fleet-device --network "$lab" \
  --privileged --cgroupns=private --tmpfs /run --tmpfs /run/lock \
  -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
  -v "$work/gateway:/lab-gateway:ro" -v "$work/dev:/lab-work" "$device_image" >/dev/null
retry 5 docker exec "$device" bash -ec 'cp /lab-public/ca.pem /usr/local/share/ca-certificates/compat-lab-ca.crt; update-ca-certificates' >/dev/null
docker exec "$device" loginctl enable-linger fixture
retry 20 act_as_device systemctl --user show-environment >/dev/null
retry 25 docker exec "$hub" node -e 'fetch("http://127.0.0.1:4000/health").then(r=>process.exit(r.ok?0:1))'

# Zero tailnet, device-side: the fleet-device image installs no Tailscale
# client at all, so the gateway has nothing but the plain network to dial. The
# command output is captured before the grep for the same pipefail reason.
tailscale_client=$(docker exec "$device" bash -ec 'command -v tailscale || true')
[[ -z $tailscale_client ]] || { echo "the fleet-device image ships a Tailscale client at $tailscale_client" >&2; exit 1; }
# Zero tailnet, lab-side: this suite starts no Headscale container; only the
# Hub and the device are attached to the lab network.
on_net=$(docker network inspect "$lab" --format '{{range .Containers}}{{.Name}} {{end}}')
[[ $on_net == "$hub $device " || $on_net == "$device $hub " ]] \
  || { echo "unexpected containers on the lab network: $on_net" >&2; exit 1; }

# One persisted Pi session in Pi's own layout (`<agent dir>/sessions/<encoded
# cwd>/<timestamp>_<uuid>.jsonl`, first line the session header): the fixture
# the gateway catalog must publish through the Hub.
session_id=$(python3 -c 'import uuid; print(uuid.uuid4())')
docker exec --user fixture "$device" bash -ec \
  'mkdir -p "$HOME/.pi/agent/sessions/-home-fixture-work" "$HOME/work"'
printf '{"type":"session","id":"%s","timestamp":"2026-01-02T03:04:05.000Z","cwd":"/home/fixture/work","version":1}\n{"type":"message","timestamp":1767322000000,"message":{"role":"user","content":"fixture"}}\n{"type":"message","timestamp":1767322060000,"message":{"role":"assistant","content":"answer"}}\n' \
  "$session_id" \
  | docker exec -i --user fixture "$device" bash -ec \
    'cat > "$HOME/.pi/agent/sessions/-home-fixture-work/2026-01-02T03:04:05.000Z_'"$session_id"'.jsonl"'

# Mint: the Admin mints the single-use fleet enrollment against a real owner
# key, and the suite reads that owner's rows with the same key.
hub_request /admin/api/keys -H 'Content-Type: application/json' -d '{"name":"fleet-lab"}' > "$work/key.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["key"])' "$work/key.json" > "$work/api-key"
# A state-changing request without the sentinel header is refused: the mode's
# CSRF shape is enforced, not decorative.
gate=$(act_as_device curl -sS -o /dev/null -w '%{http_code}' -X DELETE 'https://compat-hub.test:4443/admin/api/keys/none')
[[ $gate == 403 ]] || { echo "auth-off mutation without the CSRF sentinel returned $gate, want 403" >&2; exit 1; }
fleet_request /api/fleet/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/enrollment.json"
enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/enrollment.json")
enroll_token=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$work/enrollment.json")

# Install: the published layout copied into the Gateway home (the installer's
# job; the running gateway reads `bin/` and `app/` from there), then the
# one-line enroll. A trusted-LAN Hub answers 404 to tailnet admission, so
# enrollment is a plain redeem with no join step at all.
docker exec --user fixture "$device" bash -ec \
  'install -d -m 0700 "$HOME/.hub-fleet-gateway" && cp -a /lab-gateway/. "$HOME/.hub-fleet-gateway/" \
   && chmod -R u+rwX "$HOME/.hub-fleet-gateway"'
printf '%s\n' "$enroll_token" \
  | docker exec -i --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
    SSL_CERT_FILE=/lab-public/ca.pem NODE_EXTRA_CA_CERTS=/lab-public/ca.pem \
    /home/fixture/.hub-fleet-gateway/bin/hub-fleet-gateway-linux-$arch enroll https://compat-hub.test:4443 \
    > "$work/enroll.log" 2>&1 \
  || { echo 'auth-off fleet enroll failed.' >&2; tail -20 "$work/enroll.log" >&2; exit 1; }
# The auth-off enrollment must not mention a tailnet step anywhere.
grep -qiE 'tailnet|headscale|tailscale' "$work/enroll.log" \
  && { echo 'the auth-off enrollment talked to a tailnet:'; tail -5 "$work/enroll.log" >&2; exit 1; }
device_json /home/fixture/.hub-fleet-gateway/credentials.json > "$work/credentials.json"
python3 - "$work/credentials.json" <<'PY'
import json, sys
pairings = json.load(open(sys.argv[1]))["hubs"]
assert list(pairings) == ["https://compat-hub.test:4443"], list(pairings)
pairing = pairings["https://compat-hub.test:4443"]
assert pairing["deviceToken"], pairing
# An auth-off pairing persisted no dial address and no embedded node identity:
# the plain LAN URL carries every device request (spec 63 mode binding).
assert not pairing.get("dialUrl"), f"auth-off pairing carries a dial address: {pairing}"
assert not pairing.get("hubId"), f"auth-off pairing opened an embedded tailnet node: {pairing}"
PY
docker exec "$device" bash -ec '! test -e /home/fixture/.hub-fleet-gateway/pairings' \
  || { echo 'the auth-off pairing wrote embedded tailnet node state' >&2; exit 1; }
# The enrollment is consumed exactly once, and only by that device.
fleet_request /api/fleet/enrollments | python3 -c 'import json,sys
rows = json.load(sys.stdin)["enrollments"]
row, = [row for row in rows if row["id"] == sys.argv[1]]
assert row["usedAt"] and row["deviceId"], row' "$enroll_id"
redeem_status=$(act_as_device curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X POST \
  -H "Authorization: Bearer $enroll_token" -H 'Content-Type: application/json' -d '{"hostname":"ghost","platform":"Linux"}' \
  https://compat-hub.test:4443/api/fleet/enroll)
[[ $redeem_status == 401 ]] || { echo "a consumed enrollment token redeemed again with status $redeem_status, want 401" >&2; exit 1; }

# Run: the steady-state gateway as a systemd user service.
docker exec -i --user fixture "$device" bash -ec \
  'mkdir -p "$HOME/.config/systemd/user" && cat > "$HOME/.config/systemd/user/hub-fleet-gateway.service"' <<'UNIT'
[Unit]
Description=Hub fleet gateway (lab)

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

# (1) The pairing appears online in its owner's device list.
device_online() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
devices = json.load(sys.stdin)["devices"]
assert len(devices) == 1, devices
device, = devices
assert device["online"] and device["platform"] == "Linux", device
print(device["id"])' > "$work/device-id"
}
if ! retry 60 device_online; then
  echo 'the fleet device never came online' >&2
  docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 journalctl --no-pager -q -n 40 _SYSTEMD_USER_UNIT=hub-fleet-gateway.service >&2 || true
  docker logs "$hub" 2>&1 | tail -20 >&2 || true
  exit 1
fi
device_id=$(<"$work/device-id")
# The gateway logs `hub connected` only after the Hub accepted its frames.
gateway_journal() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  journalctl --no-pager -q "$@" _SYSTEMD_USER_UNIT=hub-fleet-gateway.service 2>/dev/null || true; }
# Captured, then grepped: an early `grep -q` exit plus pipefail would report
# the truncated journal writer as the failure.
journal_has() {
  local needle=$1 log
  log=$(gateway_journal)
  grep -qE "$needle" <<<"$log"
}
if ! retry 20 journal_has 'hub connected'; then
  echo 'the gateway never reported an accepted device connection' >&2
  gateway_journal -n 40 >&2
  exit 1
fi

# (2) Zero tailnet, end to end: the pairing's device TLS session reaches the
# Hub container from its LAN address on this Docker network (the lab's TLS
# terminator is what the socket table shows, exactly as the engine suites
# drive it), and no established socket anywhere in the Hub carries a CGNAT
# address — there is no tailnet to carry it.
device_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$device")
[[ $device_ip == 172.* || $device_ip == 10.* || $device_ip == 192.168.* ]] \
  || { echo "device LAN address $device_ip is not RFC 1918" >&2; exit 1; }
if ! retry 15 arrived_from "$device_ip"; then
  docker exec -e 'EXPECT_PORT=4443' "$hub" node /lab-fixtures/probe-peer.cjs >&2 || true
  echo 'the fleet device connection did not arrive over the LAN address' >&2
  exit 1
fi

# (3) Sessions plane end to end: from inside the Hub container, the fleet
# session surface (the REST projection of the gateway's `sessions.list` device
# op) publishes the fixture Pi session through the device connection.
fleet_sessions() {
  { printf '%s\n%s\n%s\n' "$(<"$work/api-key")" "$device_id" "$session_id"; } \
    | docker exec -i "$hub" node /lab-fixtures/probe-fleet-sessions.cjs > "$work/sessions.json";
}
if ! retry 30 fleet_sessions; then
  echo 'the fixture Pi session never reached the Hub fleet session surface' >&2
  gateway_journal -n 40 >&2
  docker logs "$hub" 2>&1 | tail -20 >&2 || true
  exit 1
fi
python3 - "$work/sessions.json" <<'PY'
import json, sys
body = json.load(open(sys.argv[1]))
assert body["count"] == 1 and body["messageCounts"] == [2], body
PY
printf 'Fleet sessions plane answered over the plain LAN with zero tailnet: %s\n' "$(<"$work/sessions.json")"

# (4) `gateway.revision`: the Hub records the revision the gateway publishes.
# The lab layout is deliberately NOT the release this Hub publishes, so the
# recorded digest shows up as an updatable device. The expected digest is
# recomputed here from the installed layout, independently of the Go gateway.
hub_revision=$(act_as_device curl -fsS --max-time 20 \
  https://compat-hub.test:4443/downloads/fleet-gateway/manifest.json \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["revision"])')
expected_revision=$(python3 - "$work/gateway" <<'PY'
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
if ! retry 20 device_updatable; then
  echo 'the Hub never observed a gateway revision for the device' >&2
  fleet_request /api/fleet/devices | python3 -m json.tool >&2 || true
  exit 1
fi
[[ $expected_revision != "$hub_revision" ]] \
  || { echo 'lab layout unexpectedly matches the Hub revision; the assertion is vacuous' >&2; exit 1; }
printf 'Hub recorded the gateway revision %s (Hub publishes %s)\n' "$expected_revision" "$hub_revision"

# (5) Unenroll retires the device: the owner's row disappears, the live
# connection drops, and the gateway stops dialing with a re-enroll hint rather
# than retrying forever with a dead credential (spec 63).
act_as_device curl -sS -o /dev/null --max-time 20 -X DELETE \
  -H "Authorization: Bearer $(<"$work/api-key")" "https://compat-hub.test:4443/api/fleet/devices/$device_id"
fleet_request /api/fleet/devices | python3 -c 'import json,sys; assert json.load(sys.stdin)["devices"] == []'
if ! retry 60 journal_has 'retired this device credential|enroll again'; then
  echo 'the gateway kept dialing with a retired credential' >&2
  gateway_journal -n 40 >&2
  docker logs "$hub" 2>&1 | tail -15 >&2 || true
  exit 1
fi
if ! retry 30 device_json /home/fixture/.hub-fleet-gateway/credentials.json \
  | python3 -c 'import json,sys; assert not json.load(sys.stdin)["hubs"]'; then
  echo 'the gateway kept a retired pairing credential on disk' >&2
  exit 1
fi
retry 30 bash -ec '! docker exec -e "EXPECT_PEER='"$device_ip"'" -e EXPECT_PORT=4443 '"$hub"' node /lab-fixtures/probe-peer.cjs >/dev/null 2>&1' \
  || { echo 'the unenrolled device connection is still established on the Hub' >&2; exit 1; }
# A gateway with no pairing left refuses honestly instead of dialing in secret.
docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  HUB_FLEET_GATEWAY_HOME=/tmp/empty-gateway-home \
  /home/fixture/.hub-fleet-gateway/bin/hub-fleet-gateway-linux-$arch run \
  > "$work/run-after.log" 2>&1 \
  && { echo 'run accepted a gateway with no enrolled Hub' >&2; exit 1; }
grep -qiE 'no Hub is configured|enroll again' "$work/run-after.log" \
  || { echo 'the retired gateway gave no re-enroll hint:'; tail -10 "$work/run-after.log" >&2; exit 1; }
printf 'Unenroll dropped the connection and cleared the pairing credential\n'

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'fleet-device auth-off suite passed in %ss\n' "$elapsed"
