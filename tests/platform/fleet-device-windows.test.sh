#!/usr/bin/env bash
# Windows fleet-device suite (spec 63, plan B): a real Windows host onboards
# against a real auth-on Hub. The Hub, Headscale and the tailnet ingress run
# as Linux containers; the device IS the host — PowerShell 5.1 runs the
# served connect.ps1, the Go gateway joins its embedded tailnet node over
# NTFS, and the gateway lives in a real scheduled task. Every Windows-only
# regression (simulated Go perm bits, NTFS directory fsync, ScheduledTasks
# phantom exit codes, irm|iex console probes, NTFS ACL privacy) fails here.
set -Eeuo pipefail
umask 077
begin_stage() { stage=$1; printf 'Windows lab: %s (+%ss)\n' "$stage" "$SECONDS"; }
begin_stage setup
# Report only fixed labels and numbers: command lines can contain enrollment data.
report_failure() {
  local detail="Windows lab: $stage failed at line $1 (exit $2)"
  printf '%s\n' "$detail" >&2
  if [[ -n ${GITHUB_WORKSPACE:-} ]]; then printf '%s\n' "$detail" >> "$ROOT/windows-lab-status.log"; fi
}
trap 'failure_line=$LINENO' ERR
# Bind sources are already Windows paths; all other Docker paths are Linux paths.
docker() { MSYS2_ARG_CONV_EXCL='*' command docker "$@"; }
openssl() { MSYS2_ARG_CONV_EXCL='/CN=' command openssl "$@"; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# Git-Bash on the Windows runner has python.exe but not necessarily python3.
# Native Python writes CRLF even into redirected files. Keep shell values LF-only.
python3() { command python -X utf8 "$@" | tr -d '\r'; }
fixtures="$ROOT/deploy/tests/fixtures/compat-lab"
work=$(mktemp -d "${TMPDIR:-$HOME}/fleet-win.XXXXXXXX")
win_work=$(cygpath -w "$work")
hub=win-fleet-hub
hs=win-fleet-headscale
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
headscale_image=headscale/headscale:0.29.7
wall_clock_limit=600
cleanup() {
  # LAB_KEEP=1 leaves the containers, hosts entries and gateway up for a
  # post-mortem on the runner itself.
  [[ ${LAB_KEEP:-} == 1 ]] && return
  if [[ ${ca_thumbprint:-} =~ ^[A-Fa-f0-9]{40}$ ]]; then
    powershell -NoProfile -NonInteractive -Command "Remove-Item -LiteralPath '$ca_store\\$ca_thumbprint' -ErrorAction Stop" || echo 'Lab CA removal failed' >&2
  fi
  if [[ -e $work/engine-lab ]]; then
    powershell -NoProfile -Command '
      $name = "Rinca-Engine-" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
      Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
      Remove-Item -Recurse -Force (Join-Path $HOME ".rinca\engine") -ErrorAction SilentlyContinue
    ' || true
  fi
  powershell -NoProfile -Command "
    \$task = Get-ScheduledTask -TaskName 'HubFleetGateway-*' -ErrorAction SilentlyContinue
    if (\$task) {
      Unregister-ScheduledTask -TaskName \$task.TaskName -Confirm:\$false -ErrorAction SilentlyContinue
      Remove-Item -Recurse -Force (Join-Path \$env:USERPROFILE '.hub-fleet-gateway') -ErrorAction SilentlyContinue
    }
    (Get-Content C:\Windows\System32\drivers\etc\hosts) |
      Where-Object { \$_ -notmatch 'compat-(hub|headscale)\.test' } |
      Set-Content C:\Windows\System32\drivers\etc\hosts
  " >/dev/null 2>&1 || true
  docker rm -f "$hub" "$hs" >/dev/null 2>&1 || true
  docker network rm win-fleet >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap 'status=$?; if (( status )); then report_failure "${failure_line:-$LINENO}" "$status"; fi; cleanup' EXIT
docker image inspect "$hub_image" >/dev/null
docker image inspect "$headscale_image" >/dev/null
curl --version >/dev/null
mkdir -p "$work/public" "$work/dev" "$work/hub" "$work/hub-data" "$work/hs"
chmod 0777 "$work/dev" 2>/dev/null || true
# The ingress node runs the same linux engine daemon the device suites build;
# cross-compile it for the container from this Windows host.
begin_stage ingress-build
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath \
  -o "$work/public/hub-engine-daemon-linux-amd64" ./cmd/hub-engine-daemon)

(cd "$ROOT" && GOOS=windows GOARCH=amd64 sh internal/wintray/build.sh "$work/public/hub-engine-daemon-windows-amd64.exe" hub-engine-daemon)

begin_stage lab-certificates
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Fleet Windows Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
# Schannel requires revocation information for both the health probe and
# the served connector's curl.exe download. Publish a signed, empty CRL.
crl_url=http://127.0.0.1:18087/lab.crl
(
  cd "$work"
  : > issued.txt
  printf '[ca]\ndefault_ca=lab\n[lab]\ndatabase=issued.txt\ndefault_md=sha256\n' > ca.cnf
  openssl ca -batch -gencrl -config ca.cnf -cert public/ca.pem -keyfile ca.key -crldays 2 -out lab.pem
  openssl crl -in lab.pem -outform DER -out public/lab.crl
)
sign() {
  local dir=$1 names=$2
  mkdir -p "$dir"
  openssl req -newkey rsa:2048 -nodes -subj '/CN=lab fixture service' -keyout "$dir/server.key" -out "$dir/request" >/dev/null 2>&1
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\ncrlDistributionPoints=URI:%s\n' "$names" "$crl_url" > "$dir/extensions"
  openssl x509 -req -days 2 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/extensions" -out "$dir/server.pem" >/dev/null 2>&1
}
sign "$work/hs" 'DNS:hs,DNS:compat-headscale.test'
sign "$work/hub" 'DNS:compat-hub.test'
# The host trust store carries the lab CA so curl.exe, Invoke-WebRequest and
# the Go gateway's system-pool check all agree on the fixture certificates.
win_ca=$(cygpath -w "$work/public/ca.pem")
begin_stage lab-trust
ca_store='Cert:\CurrentUser\Root'
# CurrentUser\Root may show a modal trust dialog even with -NonInteractive.
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then ca_store='Cert:\LocalMachine\Root'; fi
ca_thumbprint=$(powershell -NoProfile -NonInteractive -Command "
  (Import-Certificate -FilePath '$win_ca' -CertStoreLocation '$ca_store' -ErrorAction Stop).Thumbprint
" | tr -d '\r')
[[ $ca_thumbprint =~ ^[A-Fa-f0-9]{40}$ ]]

export CURL_CA_BUNDLE="$win_ca"
start_seconds=$SECONDS
retry() {
  local count=$1; shift
  local i
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}
headscale() { docker exec "$hs" /ko-app/headscale -c /lab/config.yaml "$@"; }
hub_request() {
  local route=$1; shift
  curl -fsS --max-time 20 -b "$work/jar" -H "X-CSRF-Token: $(<"$work/csrf")" \
    "https://compat-hub.test:4443$route" "$@"
}
fleet_request() {
  local route=$1; shift
  curl -fsS --max-time 25 -H "Authorization: Bearer $(<"$work/api-key")" \
    "https://compat-hub.test:4443$route" "$@"
}
fleet_node_count() {
  local json
  json=$(headscale nodes list -o json) || return 1
  printf '%s' "$json" | python3 -c 'import json,sys,re
try:
    nodes = json.load(sys.stdin)
except Exception:
    raise SystemExit(1)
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

begin_stage headscale
docker network create win-fleet >/dev/null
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
  path_prefix: ''
  auto_update_enabled: false
  update_frequency: 100h
  # The lab region advertised to nodes: the Windows host reaches the embedded
  # DERP through the published loopback ports (HTTPS is the reliable path;
  # Docker Desktop's UDP proxy loses WireGuard bursts).
  regions:
    999:
      region_id: 999
      region_code: lab
      region_name: Lab DERP
      nodes:
        - name: lab-derp
          region_id: 999
          hostname: compat-headscale.test
          stun-port: 3478
          stun-port4: 3478
          https-port: 443
          ipv4: 127.0.0.1
  server:
    enabled: true
    region_id: 999
    region_code: lab
    region_name: Lab DERP
    stun_listen_addr: 0.0.0.0:3478
    private_key_path: /tmp/derp.key
    automatically_add_embedded_derp_region: true
    verify_clients: false
YAML
# Published on loopback only: the Windows host reaches the fixtures through
# the hosts-file entries installed below, exactly like a real device on the
# public network.
docker run -d --name "$hs" --network win-fleet --network-alias hs --network-alias compat-headscale.test \
  -p 127.0.0.1:8443:8443 -p 127.0.0.1:443:8443 -p 127.0.0.1:3478:3478/udp \
  --tmpfs /tmp -v "$win_work\\hs:/lab:ro" "$headscale_image" -c /lab/config.yaml serve >/dev/null
if ! retry 30 headscale users list >/dev/null 2>&1; then docker logs "$hs"; exit 1; fi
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
begin_stage host-resolution
# -Command does not populate $input with the piped hosts lines on Windows
# PowerShell. Write explicit records, even if the old file lacks a final LF.
powershell -NoProfile -NonInteractive -Command '
  $ErrorActionPreference = "Stop"
  $names = @("compat-hub.test", "compat-headscale.test")
  $records = $names | ForEach-Object { "127.0.0.1 $_" }
  Add-Content -LiteralPath "$env:SystemRoot\System32\drivers\etc\hosts" -Encoding ASCII -Value (@("") + $records)
  Clear-DnsClientCache
  foreach ($name in $names) {
    if ([Net.Dns]::GetHostAddresses($name).IPAddressToString -notcontains "127.0.0.1") {
      throw "$name did not resolve to the Windows loopback address"
    }
  }
'

begin_stage hub-ingress
# Use the Hub and Gateway binaries from the same Linux runtime image, not
# Windows-built host files. The connector digest-checks the served release.
docker run -d --name "$hub" --network win-fleet --network-alias compat-hub.test --user 0 \
  -p 127.0.0.1:4443:4443 -p 127.0.0.1:18087:18087 \
  -v "$win_work\\hub:/lab-hub:ro" -v "$win_work\\public:/lab-public:ro" -v "$win_work\\hub-data:/lab-state/data" \
  -v "$win_work\\dev:/lab-work" \
  -v "$(cygpath -w "$fixtures"):/lab-fixtures:ro" \
  -e AI_PROXY_HUB_DATA_DIR=/lab-state/data \
  -e HUB_DEVICE_LISTEN_PORT=4100 -e HUB_ENGINE_INSTANCE_ID_FILE=/tmp/hub-id \
  -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  -e HUB_HEADSCALE_API_URL=https://hs:8443 -e HUB_HEADSCALE_TOKEN_FILE=/lab-hub/api-token \
  -e HUB_HEADSCALE_USER_ID=1 -e HUB_HEADSCALE_TAG=tag:engine \
  -e NODE_EXTRA_CA_CERTS=/lab-public/ca.pem -e SSL_CERT_FILE=/lab-public/ca.pem \
  --entrypoint bash "$hub_image" -ec 'install -m 0600 /lab-hub/hub-id /tmp/hub-id; mkdir -p /lab-state/data/hub-engine-daemon; ln -sf /lab-public/hub-engine-daemon-* /lab-state/data/hub-engine-daemon/; node /lab-fixtures/tls-proxy.cjs & exec node --disable-warning=ExperimentalWarning dist/server.js' >/dev/null
docker exec -d "$hub" node -e '
  const crl = require("fs").readFileSync("/lab-public/lab.crl");
  require("http").createServer((req, res) => {
    res.writeHead(200, {"Content-Type": "application/pkix-crl"});
    res.end(crl);
  }).listen(18087, "0.0.0.0");'
retry 10 curl -fsS --max-time 3 "$crl_url" -o "$work/fetched.crl"
cmp "$work/public/lab.crl" "$work/fetched.crl"
docker exec -d -e HUB_ENGINE_INSTANCE_ID_FILE=/tmp/hub-id \
  -e HUB_INGRESS_STATE_DIR=/lab-state/ingress -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  -e HUB_INGRESS_JOIN_KEY_FILE=/lab-hub/ingress-key -e HUB_INGRESS_UPSTREAM=127.0.0.1:4100 \
  "$hub" bash -ec 'exec /lab-public/hub-engine-daemon-linux-amd64 hub-ingress'
retry 40 hub_node_ready 2>/dev/null || { docker logs "$hub" | tail -30; docker logs "$hs" | tail -20; exit 1; }
retry 30 curl -fsS --max-time 5 https://compat-hub.test:4443/health >/dev/null || { docker logs "$hub" | tail -40; exit 1; }

begin_stage fixture-enrollment
# Admin session, owner key, and the one-time enrollment — from the Windows
# host, over the lab TLS, with nothing preinstalled in the gateway home.
curl -sS --max-time 20 -c "$work/jar" -o "$work/login.html" https://compat-hub.test:4443/admin/login
form_csrf=$(python3 -c 'import re,sys; m=re.search(r"name=.csrfToken. value=.([0-9a-f]+).", open(sys.argv[1]).read()); print(m.group(1))' "$work/login.html")
curl -sS --max-time 20 -b "$work/jar" -c "$work/jar" -o /dev/null \
  --data-urlencode 'username=lab-admin' --data-urlencode 'password=lab-suite-password' \
  --data-urlencode "csrfToken=$form_csrf" https://compat-hub.test:4443/admin/login
curl -fsS --max-time 20 -b "$work/jar" -c "$work/jar" https://compat-hub.test:4443/admin/api/csrf > "$work/csrf.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["csrfToken"])' "$work/csrf.json" > "$work/csrf"
hub_request /admin/api/keys -H 'Content-Type: application/json' -d '{"name":"fleet-windows-lab"}' > "$work/key.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["key"])' "$work/key.json" > "$work/api-key"
fleet_request /api/fleet/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/enrollment.json"
enroll_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/enrollment.json")
enroll_token=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$work/enrollment.json")

# THE device under test: this host runs the served connector exactly like a
# user does — the script arrives over HTTPS, TOKEN supplies the token, and
# a console answers the two remaining prompts (default working directory,
# skip local Pi setup). The tty probe is satisfied by the documented
# automation hook; everything else (downloads, digests, ACLs, the embedded
# tailnet node, the scheduled task) runs for real.
begin_stage connector
connect_out="$work/connect.log"; connect_in="$work/connect.stdin"
printf '\nN\n' > "$connect_in"
curl --fail --silent --show-error --max-time 60 \
  "https://compat-hub.test:4443/fleet/enroll.ps1" --output "$work/connect-served.ps1"
TOKEN="$enroll_token" HUB_FLEET_GATEWAY_ASSUME_CONSOLE=1 powershell -NoProfile -ExecutionPolicy Bypass \
  -File "$(cygpath -w "$work/connect-served.ps1")" < "$connect_in" > "$connect_out" 2>&1 \
  || { echo 'connect.ps1 failed on the Windows host:' >&2; tail -40 "$connect_out" >&2; cat "$HOME/.hub-fleet-gateway/enrollment.log" >&2 2>/dev/null || true; docker logs "$hub" 2>&1 | tail -30 >&2 || true; exit 1; }
grep -q 'Gateway task started' "$connect_out" \
  || { echo 'connect.ps1 exited without starting the Gateway task:' >&2; tail -40 "$connect_out" >&2; exit 1; }

fleet_request /api/fleet/enrollments | python3 -c 'import json,re,sys
rows = json.load(sys.stdin)["enrollments"]
row, = [row for row in rows if row["id"] == sys.argv[1]]
assert row["usedAt"] and row["deviceId"], row
assert re.fullmatch(r"tag:fleet-[a-f0-9]{16}", row["tag"]), row' "$enroll_id"

begin_stage scheduled-task
task_running() {
  powershell -NoProfile -Command "
    \$task = Get-ScheduledTask -TaskName 'HubFleetGateway-*' -ErrorAction Stop
    if (\$task.State -ne 'Running') { exit 1 }
    \$tray = Join-Path \$env:USERPROFILE '.hub-fleet-gateway\bin\hub-fleet-gateway-tray.exe'
    if (\$task.Actions.Execute -ne \$tray -or !\$task.Triggers.UserId) { exit 1 }
    if (!(Get-Process -Name 'hub-fleet-gateway-tray' | Where-Object Path -eq \$tray)) { exit 1 }
    \$info = \$task | Get-ScheduledTaskInfo
    # SCHED_S_TASK_RUNNING (0x41301) is valid only while the task is running.
    if (\$info.LastTaskResult -ne 0 -and !(\$task.State -eq 'Running' -and \$info.LastTaskResult -eq 0x41301)) { exit 1 }
    if (-not (Get-Process hub-fleet-gateway* -ErrorAction SilentlyContinue)) { exit 1 }
  " >/dev/null 2>&1
}
retry 40 task_running || { echo 'the Gateway scheduled task is not running on the host' >&2; tail -20 "$connect_out" >&2; exit 1; }
[[ -d "$HOME/.hub-fleet-gateway/pairings" ]] || { echo 'the connector wrote no pairing state' >&2; exit 1; }
begin_stage device-online
device_online() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
devices = json.load(sys.stdin)["devices"]
assert len(devices) == 1, devices
device, = devices
assert device["online"] and device["platform"] == "Windows", device'
}
if ! retry 90 device_online; then
  echo 'the Windows device never came online over the tailnet' >&2
  docker logs "$hub" 2>&1 | tail -20 >&2 || true
  exit 1
fi
if ! retry 30 fleet_node_count 1; then
  headscale nodes list -o json | python3 -m json.tool >&2 || true
  exit 1
fi
# The device plane arrives through the tailnet ingress, not the published
# loopback ports: the device-surface splice is live inside the Hub.
device_surface_live() {
  docker exec -e 'EXPECT_PORT=4100' -e 'EXPECT_LOCAL=127.0.0.1' "$hub" \
    node /lab-fixtures/probe-peer.cjs >/dev/null
}
retry 20 device_surface_live || { echo 'no live device-surface session through the tailnet ingress' >&2; exit 1; }

# Exercise Engine enrollment against the same real Hub while Fleet stays up.
begin_stage engine-daemon-tray
powershell -NoProfile -Command '
  $name = "Rinca-Engine-" + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ((Test-Path (Join-Path $HOME ".rinca\engine")) -or (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue)) { throw "Expected a fresh Engine lab" }
  exit 0'
touch "$work/engine-lab"
hub_request /admin/api/engine/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/engine.json"
engine_token=$(python3 -c 'import json,re,sys; print(re.search(r"TOKEN=([A-Za-z0-9_-]{22}) ",json.load(open(sys.argv[1]))["command"])[1])' "$work/engine.json")
curl -fsS --max-time 60 'https://compat-hub.test:4443/engine/enroll.ps1' -o "$work/engine.ps1"
TOKEN="$engine_token" HUB_ENGINE_MONITOR_ONLY=1 powershell -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$work/engine.ps1")"
engine_online() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
engine = [n for n in nodes if "tag:engine" in (n.get("tags") or [])]
assert len(engine) == 1 and engine[0].get("online"), [(n.get("name"), n.get("tags"), n.get("online")) for n in nodes]' 2>/dev/null
}
retry 60 engine_online || { echo 'Windows Engine device never came online on the tailnet' >&2; exit 1; }
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$ROOT/tests/platform/fleet-device-tray.ps1")" -Engine
begin_stage tray-controls
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -w "$ROOT/tests/platform/fleet-device-tray.ps1")"
retry 40 task_running && retry 90 device_online || { echo 'Gateway did not recover after tray Exit and task start' >&2; exit 1; }

begin_stage uninstall
engine_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/engine.json")
hub_request "/admin/api/engine/enrollments/$engine_id" -X DELETE >/dev/null
engine_retired() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
assert not [n for n in nodes if "tag:engine" in (n.get("tags") or [])]' 2>/dev/null
}
retry 30 engine_retired || { echo 'the retired Windows Engine node still holds a tailnet registration' >&2; exit 1; }
# Uninstall: the task is gone, the Hub retires the device row, and the
# Headscale node logs out — the same lifecycle the POSIX suites assert.
curl --fail --silent --show-error --max-time 60 \
  "https://compat-hub.test:4443/fleet/enroll.ps1" --output "$work/connect-uninstall.ps1"
powershell -NoProfile -ExecutionPolicy Bypass \
  -File "$(cygpath -w "$work/connect-uninstall.ps1")" --uninstall > "$work/uninstall.log" 2>&1 \
  || { echo 'connect.ps1 --uninstall failed:' >&2; tail -20 "$work/uninstall.log" >&2; exit 1; }
grep -q 'Gateway directory removed' "$work/uninstall.log" || { tail -20 "$work/uninstall.log" >&2; exit 1; }
powershell -NoProfile -Command "if (Get-ScheduledTask -TaskName 'HubFleetGateway-*' -ErrorAction SilentlyContinue) { exit 1 }"
[[ ! -e "$HOME/.hub-fleet-gateway" ]]
device_removed() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
assert json.load(sys.stdin)["devices"] == []'
}
if ! retry 30 device_removed; then
  echo 'the unenrolled Windows device still appears on the Hub' >&2
  exit 1
fi
if ! retry 30 fleet_node_count 0; then
  echo 'the retired Windows node still holds a tailnet registration' >&2
  exit 1
fi

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'Windows fleet-device auth-on suite passed in %ss\n' "$elapsed"
