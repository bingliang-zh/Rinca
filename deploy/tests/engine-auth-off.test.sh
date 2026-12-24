#!/usr/bin/env bash
# Engine-device suite on an AUTH-OFF (trusted-LAN) Hub (spec 63 mode matrix).
# Zero tailnet by construction: there is no Headscale container in this lab at
# all, the Hub boots with TRUSTED_LAN_MODE=1 and no HUB_HEADSCALE_* settings,
# and the device declares a LAN data plane. Proves: enroll with no admission
# step → LAN data plane declared and forwarded → inference round-trip → an
# agent-side check proves no tailnet node was created → unenroll self-clears
# the stored device token (spec 63).
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "$HOME/.engine-auth-off.XXXXXXXX")
lab="engine-auth-off-${work##*.}"
device="$lab-device"
hub="$lab-hub"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
device_image=${COMPAT_LAB_DEVICE_IMAGE:-compat-lab-device:ubuntu24}
start_seconds=$SECONDS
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
start_seconds=$SECONDS
# Keep the daemon link's parent runner-owned for cleanup after Docker exits.
mkdir -p "$work/public" "$work/dev" "$work/hub" "$work/hub-data/hub-engine-daemon"
chmod 0777 "$work/dev"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$work/public/hub-engine-daemon-linux-$arch" ./cmd/hub-engine-daemon)
chmod 0755 "$work/public/hub-engine-daemon-linux-$arch"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Engine Auth-Off Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
chmod 0755 "$work/public"
chmod 0644 "$work/public/ca.pem"
openssl req -newkey rsa:2048 -nodes -subj '/CN=compat-hub.test' -keyout "$work/hub/server.key" -out "$work/hub/request" >/dev/null 2>&1
printf 'subjectAltName=DNS:compat-hub.test\nextendedKeyUsage=serverAuth\n' > "$work/hub/extensions"
openssl x509 -req -days 2 -in "$work/hub/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
  -set_serial "0x$(openssl rand -hex 12)" -extfile "$work/hub/extensions" -out "$work/hub/server.pem" >/dev/null 2>&1
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
act_as_device() { docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
  CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem "$@"; }
# Trusted-LAN mode has no sessions: state changes carry the sentinel CSRF
# header instead, and the suite asserts that shape below.
hub_request() {
  local route=$1; shift
  act_as_device curl -fsS --max-time 20 -H 'X-CSRF-Token: trusted-lan' \
    "https://compat-hub.test:4443$route" "$@"
}

# The auth-off boundary asserts itself: TRUSTED_LAN_MODE=1 with leftover
# HUB_HEADSCALE_* settings is a startup configuration error (spec 63).
source "$fixtures/assert-invalid-network-mode.sh"
assert_invalid_network_mode "$hub_image" -e TRUSTED_LAN_MODE=1 -e HUB_HEADSCALE_LOGIN_URL=https://leftover.test:8443
# An auth-off Hub must not start the ingress/link supervisor either: it has
# no tailnet to serve. Absent HUB_DEVICE_LISTEN_PORT and HUB_ENGINE_LINK_PORT,
# the entrypoint falls straight through to the Hub process.

docker network create --internal "$lab" >/dev/null
docker run -d --name "$hub" --network "$lab" --network-alias compat-hub.test --user 0 \
  -v "$work/hub:/lab-hub:ro" -v "$work/public:/lab-public:ro" -v "$work/hub-data:/lab-state/data" \
  -v "$fixtures:/lab-fixtures:ro" \
  -v "$ROOT/server/dist:/app/server/dist:ro" -v "$ROOT/server/engine:/app/server/engine:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data -e TRUSTED_LAN_MODE=1 \
  -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  --entrypoint bash "$hub_image" -ec 'mkdir -p /lab-state/data/hub-engine-daemon; ln -sf /lab-public/hub-engine-daemon-linux-* /lab-state/data/hub-engine-daemon/;
    node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null

docker run -d --name "$device" --hostname compat-device --network "$lab" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock -v "$work/public:/lab-public:ro" -v "$fixtures:/lab-fixtures:ro" \
  -v "$work/dev:/lab-work" "$device_image" >/dev/null
retry 5 docker exec "$device" bash -ec 'cp /lab-public/ca.pem /usr/local/share/ca-certificates/compat-lab-ca.crt; update-ca-certificates' >/dev/null
docker exec "$device" loginctl enable-linger fixture
retry 30 docker exec "$device" systemctl is-active --quiet tensorfold-glm53.service
retry 20 act_as_device systemctl --user show-environment >/dev/null
retry 25 docker exec "$hub" node -e 'fetch("http://127.0.0.1:4000/health").then(r=>process.exit(r.ok?0:1))'

# The device's LAN address on this network — the only data-plane address an
# auth-off Hub accepts (RFC 1918 shape, spec 63).
device_ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$device")
[[ $device_ip == 172.* || $device_ip == 10.* || $device_ip == 192.168.* ]] \
  || { echo "device LAN address $device_ip is not RFC 1918" >&2; exit 1; }

# Mint: auth-off mints the zero-tailnet enrollment without any admission
# surface; the command must carry no Headscale or tailscale step at all.
hub_request /admin/api/engine/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/enrollment.json"
command=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["command"])' "$work/enrollment.json")
grep -qiE 'tailnet|headscale|tailscale' <<<"$command" \
  && { echo "auth-off enrollment command leaks a tailnet step: $command" >&2; exit 1; }
# The served installer is the LAN installer: it must not invoke the system
# Tailscale client anywhere (spec 63: installers no longer install, start,
# or query it).
act_as_device curl -fsS "$(python3 -c 'import json,re,sys; c=json.load(open(sys.argv[1]))["command"]; print(re.search(r"\x27([^\x27]*enroll\.sh[^\x27]*)\x27", c).group(1))' "$work/enrollment.json")" > "$work/installer.sh"
grep -q 'trusted-LAN (auth-off) engine installer' "$work/installer.sh" \
  || { echo 'auth-off Hub served a non-LAN installer' >&2; head -5 "$work/installer.sh" >&2; exit 1; }
grep -qE '(^|[^a-z])tailscale([^a-z]|$)' "$work/installer.sh" \
  && { echo 'the LAN installer still invokes tailscale' >&2; exit 1; }
# A state-changing request without the sentinel header is refused: the mode's
# CSRF shape is enforced, not decorative.
gate=$(act_as_device curl -sS -o /dev/null -w '%{http_code}' -X DELETE 'https://compat-hub.test:4443/admin/api/engine/enrollments/none')
[[ $gate == 403 ]] || { echo "auth-off mutation without the CSRF sentinel returned $gate, want 403" >&2; exit 1; }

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

# Install: the plain flow with no admission step — no join key, no node.
printf '%s\n' "$command" \
  | docker exec -i --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 \
    CURL_CA_BUNDLE=/lab-public/ca.pem SSL_CERT_FILE=/lab-public/ca.pem \
    HUB_ENGINE_HOST=spark HUB_ENGINE_MONITOR_ONLY=0 HUB_ENGINE_LAN_ADDRESS="$device_ip" \
    bash -o pipefail -s > "$work/install.log" 2>&1 \
  || { tail -30 "$work/install.log" >&2; echo 'auth-off install failed.' >&2; exit 1; }
grep -qiE 'tailscale|headscale' "$work/install.log" \
  && { echo 'the auth-off install talked to a tailnet' >&2; tail -30 "$work/install.log" >&2; exit 1; }
retry 30 act_as_device systemctl --user is-active --quiet hub-engine-daemon.service
retry 20 docker exec "$device" bash -ec 'test -s /home/fixture/.hub-engine-daemon/enrollment.json' \
  || { docker exec "$device" journalctl --no-pager -q -n 30 _SYSTEMD_USER_UNIT=hub-engine-daemon.service >&2; exit 1; }
# Agent-side proof (spec 63): the stored credential names no dial address —
# an auth-off pairing created no tailnet node — and the daemon runs with zero
# pairing state (the managed/paths live only in the tailnet flow).
state=$(docker exec "$device" cat /home/fixture/.hub-engine-daemon/enrollment.json)
python3 - "$state" <<'PY'
import json, sys
state = json.loads(sys.argv[1])
assert state.get("device_token"), state
assert not state.get("dial_url"), f"auth-off state carries a dial address: {state}"
PY
docker exec "$device" bash -ec '! test -d /home/fixture/.hub-engine-daemon-managed' \
  || { echo 'the plain flow wrote managed pairing state' >&2; exit 1; }
# The data plane is bearer-guarded with the per-device data token; a request
# without it must be refused, and with it the LAN endpoint must answer.
data_plane_status=$(docker exec "$device" bash -ec "curl -sS -o /dev/null -w '%{http_code}' --max-time 5 http://$device_ip:8192/v1/models")
[[ $data_plane_status == 401 ]] || { echo "unguarded data plane returned $data_plane_status, want 401" >&2; exit 1; }
retry 10 docker exec "$device" bash -ec 'curl -fsS --max-time 5 -H "Authorization: Bearer $(cat /home/fixture/.hub-engine-daemon/data-token)" "http://'"$device_ip"':8192/v1/models" >/dev/null' \
  || { echo "device data plane not serving on the LAN address $device_ip" >&2; exit 1; }

# The Hub forwarded the declared LAN origin: inference round-trips through
# it (trusted-LAN requests need no API key — the LAN is the trust).
infer() {
  act_as_device curl -fsS --max-time 20 -H 'Content-Type: application/json' \
    -d '{"model":"GLM-5.3-Flash-EXL3","messages":[{"role":"user","content":"fixture"}]}' \
    https://compat-hub.test:4443/api/self-host/v1/chat/completions \
    | python3 -c 'import json,sys; assert json.load(sys.stdin)["choices"][0]["message"]["content"] == "fixture"'
}
retry 35 infer || { echo 'LAN-forwarded inference never worked.' >&2; docker logs "$hub" 2>&1 | tail -20 >&2; exit 1; }
printf 'LAN data plane served inference end to end with zero tailnet\n'

# The dialed frame plane answers on the LAN too: control needs the frame
# connection up before the admin grants the scope.
enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/enrollment.json")
retry 90 hub_request "/admin/api/engine/enrollments/$enroll_id/control-scope" \
  -X PUT -H 'Content-Type: application/json' -d '{"enabled":true}' >/dev/null
panel_ready() {
  hub_request /admin/api/hardware/control | python3 -c 'import json,sys; c=json.load(sys.stdin); assert len(c["targets"]) == 1 and not c["targets"][0]["errorCode"] and \
    [r["id"] for r in c["targets"][0]["panel"]["rows"]] == ["glm", "dsv41"] and c["targets"][0]["panel"]["rows"][0]["state"] == "running", c'
}
if ! retry 25 panel_ready; then
  echo 'Dialed service panel never answered' >&2
  hub_request /admin/api/hardware/control | python3 -m json.tool >&2 || true
  exit 1
fi
dump_engine_units() {
  docker exec "$device" systemctl is-active tensorfold-glm53.service tensorfold-dsv41.service >&2 || true
  docker exec "$device" systemctl status --no-pager -n 5 tensorfold-glm53.service tensorfold-dsv41.service >&2 || true
  docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon-managed.service >&2 || \
    docker exec "$device" journalctl --no-pager -n 40 _SYSTEMD_USER_UNIT=hub-engine-daemon.service >&2 || true
}

service() {
  act_as_device curl -sS --max-time 15 -H 'Content-Type: application/json' -H 'X-CSRF-Token: trusted-lan' \
    -d "{\"service\":{\"id\":\"$1\",\"action\":\"$2\"}}" -w $'\n%{http_code}' \
    "https://compat-hub.test:4443/admin/api/hardware/control/$(hub_request /admin/api/hardware/topology | python3 -c 'import json,sys; print(json.load(sys.stdin)["targets"][0]["id"])')"
}
rows_state() {
  hub_request /admin/api/hardware/control | python3 -c 'import json,sys; rows={r["id"]: r["state"] for r in json.load(sys.stdin)["targets"][0]["panel"]["rows"]}; assert rows == {"glm": sys.argv[1], "dsv41": sys.argv[2]}, rows' "$1" "$2"
}
# The fixture engines conflict on one GPU: starting dsv41 must stop glm, and
# the declared child route starts serving the second model.
out=$(service dsv41 start); [[ ${out##*$'\n'} == 202 ]] || { echo "service start refused: $out" >&2; exit 1; }
if ! retry 30 rows_state stopped running; then
  echo 'dsv41 start never stopped glm' >&2; hub_request /admin/api/hardware/control | python3 -m json.tool >&2 || true; exit 1
fi
dsv41_infer() {
  local out status
  out=$(act_as_device curl -sS --max-time 20 -H 'Content-Type: application/json' \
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
if infer >/dev/null 2>&1; then echo 'glm inference must stop with the glm service.' >&2; exit 1; fi
out=$(service glm start); [[ ${out##*$'\n'} == 202 ]] || { echo "glm start refused: $out" >&2; exit 1; }
if ! retry 60 rows_state running stopped; then
  echo 'glm never came back' >&2; dump_engine_units; exit 1
fi
retry 20 infer || { echo 'glm inference never returned' >&2; exit 1; }
printf 'Dialed service controls started and stopped fixture engines on the LAN\n'

# Unenroll self-clears (spec 63): the daemon authenticates its stored token
# against the retired row and deletes it locally instead of dialing forever.
hub_request "/admin/api/engine/enrollments/$enroll_id" -X DELETE >/dev/null
if ! retry 60 docker exec "$device" bash -ec '! test -e /home/fixture/.hub-engine-daemon/enrollment.json'; then
  echo 'the daemon kept presenting a retired device token' >&2
  docker exec --user fixture "$device" env XDG_RUNTIME_DIR=/run/user/1000 journalctl --no-pager -q -n 20 _SYSTEMD_USER_UNIT=hub-engine-daemon.service >&2 || true
  exit 1
fi
printf 'Unenroll self-cleared the stored device token on the agent\n'

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'engine auth-off suite passed in %ss\n' "$elapsed"
