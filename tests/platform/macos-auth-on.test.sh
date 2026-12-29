#!/usr/bin/env bash
# Native macOS auth-on E2E (Fleet + Engine over real Headscale tailnet, zero Docker).
set -euo pipefail
[[ $(uname -s) == Darwin && ${RUNNER_ENVIRONMENT:-} == github-hosted ]] \
  || { echo 'Native macOS auth-on lab requires a disposable GitHub-hosted macOS runner.' >&2; exit 1; }

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/rinca-macos-on.XXXXXXXX")
pids=()
ca_sha1=''
hosts_added=0

cleanup() {
  for pid in "${pids[@]:-}"; do kill "$pid" 2>/dev/null || true; done
  launchctl bootout "gui/$(id -u)/org.rinca.hub-engine-daemon" 2>/dev/null || true
  launchctl bootout "gui/$(id -u)/com.rinca.fleet-gateway" 2>/dev/null || true
  rm -rf "$HOME/.rinca/engine" "$HOME/.hub-fleet-gateway" \
    "$HOME/Library/LaunchAgents/org.rinca.hub-engine-daemon.plist" \
    "$HOME/Library/LaunchAgents/com.rinca.fleet-gateway.plist" 2>/dev/null || true
  if [[ -n $ca_sha1 ]]; then
    sudo security delete-certificate -Z "$ca_sha1" /Library/Keychains/System.keychain 2>/dev/null || true
  fi
  if (( hosts_added )); then
    sudo sed -i '' '/# rinca-macos-lab$/d' /etc/hosts 2>/dev/null || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT

retry() {
  local count=$1; shift
  for ((i=0; i<count; i++)); do if "$@"; then return 0; fi; sleep 1; done
  return 1
}

arch=$(uname -m)
case "$arch" in arm64) goarch=arm64 ;; x86_64) goarch=amd64 ;; *) echo "Unsupported arch: $arch" >&2; exit 1 ;; esac

mkdir -p "$work/public" "$work/hub" "$work/hub-data/hub-engine-daemon" "$work/hs" "$work/ingress" "$work/bin" "$work/cwd"
chmod 0700 "$work/ingress"

# 1. Fetch pinned Headscale v0.29.7 native macOS binary.
hs_bin="$work/bin/headscale"
curl -fsSL "https://github.com/juanfont/headscale/releases/download/v0.29.7/headscale_0.29.7_darwin_${goarch}" -o "$hs_bin"
if [[ $goarch == arm64 ]]; then
  echo "1c2e772f35a61142a1582fba5e8919adaeace9a9b2abddd039f9872141585df0  $hs_bin" | shasum -a 256 -c -
fi
chmod 0755 "$hs_bin"

# 2. Build Engine binary and stage Fleet binaries (reuse bundled dir if provided).
engine_bin="$work/hub-data/hub-engine-daemon/hub-engine-daemon-darwin-${goarch}"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=darwin GOARCH="$goarch" go build -trimpath -ldflags='-s -w' -o "$engine_bin" ./cmd/hub-engine-daemon)
if [[ -z ${HUB_NATIVE_GATEWAY_BIN_DIR:-} ]]; then
  HUB_NATIVE_GATEWAY_BIN_DIR="$work/gateway-bin"
  mkdir -p "$HUB_NATIVE_GATEWAY_BIN_DIR"
  for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64 windows-amd64; do
    os=${target%-*}; a=${target#*-}; ext=; [[ $os == windows ]] && ext=.exe
    (cd "$ROOT" && GOOS="$os" GOARCH="$a" sh internal/wintray/build.sh "$HUB_NATIVE_GATEWAY_BIN_DIR/hub-fleet-gateway-${target}${ext}")
  done
fi

# 3. Generate lab CA and server certificates, trust CA in System keychain.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Rinca macOS Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/public/ca.pem" >/dev/null 2>&1
sign() {
  local dir=$1 names=$2
  openssl req -newkey rsa:2048 -nodes -subj '/CN=lab fixture service' -keyout "$dir/server.key" -out "$dir/request" >/dev/null 2>&1
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth\n' "$names" > "$dir/extensions"
  openssl x509 -req -days 2 -in "$dir/request" -CA "$work/public/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$dir/extensions" -out "$dir/server.pem" >/dev/null 2>&1
}
sign "$work/hs" 'DNS:compat-headscale.test,IP:127.0.0.1'
sign "$work/hub" 'DNS:compat-hub.test,IP:127.0.0.1'
ca_sha1=$(openssl x509 -in "$work/public/ca.pem" -noout -fingerprint -sha1 | sed 's/.*=//;s/://g')
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$work/public/ca.pem"
printf '127.0.0.1 compat-hub.test compat-headscale.test # rinca-macos-lab\n' | sudo tee -a /etc/hosts >/dev/null
hosts_added=1
export CURL_CA_BUNDLE="$work/public/ca.pem" SSL_CERT_FILE="$work/public/ca.pem" NODE_EXTRA_CA_CERTS="$work/public/ca.pem"

# 4. Start native Headscale on 127.0.0.1:8443 with embedded DERP.
cat > "$work/hs/config.yaml" <<YAML
server_url: https://compat-headscale.test:8443
listen_addr: 127.0.0.1:8443
metrics_listen_addr: ''
grpc_listen_addr: 127.0.0.1:50443
unix_socket: $work/hs/headscale.sock
tls_cert_path: $work/hs/server.pem
tls_key_path: $work/hs/server.key
noise:
  private_key_path: $work/hs/noise.key
prefixes:
  v4: 100.64.0.0/24
  allocation: sequential
database:
  type: sqlite
  sqlite:
    path: $work/hs/headscale.sqlite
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
  server:
    enabled: true
    region_id: 999
    region_code: lab
    region_name: Lab DERP
    stun_listen_addr: 127.0.0.1:3478
    private_key_path: $work/hs/derp.key
    automatically_add_embedded_derp_region: true
    verify_clients: false
YAML
headscale() { "$hs_bin" -c "$work/hs/config.yaml" "$@"; }
headscale serve >"$work/hs.log" 2>&1 &
pids+=($!)
retry 30 headscale users list >/dev/null 2>&1 || { cat "$work/hs.log" >&2; exit 1; }
headscale users create lab >/dev/null
headscale apikeys create --expiration 1h > "$work/hub/api-token"
headscale preauthkeys create --user 1 --expiration 1h --tags tag:hub > "$work/hub/ingress-key"
python3 -c 'import uuid; print(uuid.uuid4())' > "$work/hub/hub-id"
chmod 0600 "$work/hub/hub-id" "$work/hub/api-token" "$work/hub/ingress-key"
python3 - "$work/hub-data/credentials.json" <<'PY'
import hashlib, json, sys
json.dump({'adminUsername': 'lab-admin',
           'adminPasswordHash': hashlib.sha256(b'lab-suite-password').hexdigest(),
           'sessionEpoch': 1, 'githubToken': '', 'copilotPlan': '', 'setupAt': 'lab'},
          open(sys.argv[1], 'w'))
PY
chmod 0600 "$work/hub-data/credentials.json"

# 5. Start native Hub + TLS proxy (4443 -> 4000) + native hub-ingress.
node - "$work/hub/server.key" "$work/hub/server.pem" <<'JS' >"$work/proxy.log" 2>&1 &
const fs = require('node:fs'), http = require('node:http'), https = require('node:https'), net = require('node:net');
const server = https.createServer({ key: fs.readFileSync(process.argv[2]), cert: fs.readFileSync(process.argv[3]) }, (req, res) => {
  const up = http.request({ hostname: '127.0.0.1', port: 4000, path: req.url, method: req.method,
    headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on('error', () => res.writeHead(502).end());
  req.pipe(up);
});
server.on('upgrade', (req, sock, head) => {
  const up = net.connect(4000, '127.0.0.1', () => {
    const hdrs = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    up.write(`${req.method} ${req.url} HTTP/1.1\r\n${hdrs}\r\n\r\n`);
    if (head.length) up.write(head);
    sock.pipe(up).pipe(sock);
  });
  up.on('error', () => sock.destroy());
});
server.listen(4443, '127.0.0.1');
JS
pids+=($!)

(cd "$ROOT/server" && AI_PROXY_HUB_DATA_DIR="$work/hub-data" HUB_FLEET_GATEWAY_BUNDLED_DIR="$HUB_NATIVE_GATEWAY_BIN_DIR" \
  HUB_DEVICE_LISTEN_PORT=4100 HUB_ENGINE_INSTANCE_ID_FILE="$work/hub/hub-id" \
  HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  HUB_HEADSCALE_API_URL=https://127.0.0.1:8443 HUB_HEADSCALE_TOKEN_FILE="$work/hub/api-token" \
  HUB_HEADSCALE_USER_ID=1 HUB_HEADSCALE_TAG=tag:engine \
  exec node --disable-warning=ExperimentalWarning dist/server.js) >"$work/hub.log" 2>&1 &
pids+=($!)

HUB_ENGINE_INSTANCE_ID_FILE="$work/hub/hub-id" HUB_INGRESS_STATE_DIR="$work/ingress" \
  HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 \
  HUB_INGRESS_JOIN_KEY_FILE="$work/hub/ingress-key" HUB_INGRESS_UPSTREAM=127.0.0.1:4100 \
  "$engine_bin" hub-ingress >"$work/ingress.log" 2>&1 &
pids+=($!)

hub_node_ready() {
  headscale nodes list -o json | python3 -c 'import json,sys
nodes = json.load(sys.stdin)
assert any("tag:hub" in (n.get("tags") or []) and any(str(a).startswith("100.64.") for a in (n.get("ip_addresses") or [])) for n in nodes)' 2>/dev/null
}
retry 40 hub_node_ready || { cat "$work/ingress.log" "$work/hs.log" >&2; exit 1; }
retry 30 curl -fsS --max-time 5 https://compat-hub.test:4443/health >/dev/null || { cat "$work/hub.log" >&2; exit 1; }

# 6. Admin login + owner API key.
hub_request() {
  local route=$1; shift
  curl -fsS --max-time 20 -b "$work/jar" -H "X-CSRF-Token: $(<"$work/csrf")" "https://compat-hub.test:4443$route" "$@"
}
fleet_request() {
  local route=$1; shift
  curl -fsS --max-time 25 -H "Authorization: Bearer $(<"$work/api-key")" "https://compat-hub.test:4443$route" "$@"
}
curl -sS --max-time 20 -c "$work/jar" -o "$work/login.html" https://compat-hub.test:4443/admin/login
form_csrf=$(python3 -c 'import re,sys; print(re.search(r"name=.csrfToken. value=.([0-9a-f]+).", open(sys.argv[1]).read()).group(1))' "$work/login.html")
curl -sS --max-time 20 -b "$work/jar" -c "$work/jar" -o /dev/null \
  --data-urlencode 'username=lab-admin' --data-urlencode 'password=lab-suite-password' \
  --data-urlencode "csrfToken=$form_csrf" https://compat-hub.test:4443/admin/login
curl -fsS --max-time 20 -b "$work/jar" -c "$work/jar" https://compat-hub.test:4443/admin/api/csrf > "$work/csrf.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["csrfToken"])' "$work/csrf.json" > "$work/csrf"
hub_request /admin/api/keys -H 'Content-Type: application/json' -d '{"name":"macos-auth-on-lab"}' > "$work/key.json"
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["key"])' "$work/key.json" > "$work/api-key"

# 7. Fleet Gateway auth-on enrollment via served /fleet/enroll.sh.
fleet_request /api/fleet/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/fleet-enroll.json"
fleet_token=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["token"])' "$work/fleet-enroll.json")
curl -fsS --max-time 60 https://compat-hub.test:4443/fleet/enroll.sh -o "$work/fleet-enroll.sh"
TOKEN="$fleet_token" python3 "$ROOT/deploy/tests/fixtures/compat-lab/run-native-connector.py" "$work/fleet-enroll.sh" "$work/cwd" >"$work/fleet-connect.log" 2>&1 \
  || { tail -40 "$work/fleet-connect.log" >&2; exit 1; }
launchctl print "gui/$(id -u)/com.rinca.fleet-gateway" | grep -q 'state = running'
fleet_online() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys
d, = json.load(sys.stdin)["devices"]
assert d["online"] and d["platform"] == "macOS", d' 2>/dev/null
}
retry 60 fleet_online || { tail -30 "$HOME/.hub-fleet-gateway/gateway.log" >&2; exit 1; }
echo 'macOS Fleet auth-on online over Headscale.'

# 8. Engine Daemon auth-on enrollment via served /engine/enroll.sh (coexisting with Fleet).
hub_request /admin/api/engine/enrollments -H 'Content-Type: application/json' -d '{}' > "$work/engine-enroll.json"
engine_id=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' "$work/engine-enroll.json")
engine_token=$(python3 -c 'import json,re,sys; print(re.search(r"TOKEN=([A-Za-z0-9_-]{22})\b", json.load(open(sys.argv[1]))["command"]).group(1))' "$work/engine-enroll.json")
curl -fsS --max-time 60 https://compat-hub.test:4443/engine/enroll.sh -o "$work/engine-enroll.sh"
TOKEN="$engine_token" HUB_ENGINE_MONITOR_ONLY=1 bash "$work/engine-enroll.sh" >"$work/engine-connect.log" 2>&1 \
  || { tail -40 "$work/engine-connect.log" >&2; exit 1; }
launchctl print "gui/$(id -u)/org.rinca.hub-engine-daemon" | grep -q 'state = running'
engine_online() {
  headscale nodes list -o json | python3 -c 'import json,sys
eng = [n for n in json.load(sys.stdin) if "tag:engine" in (n.get("tags") or [])]
assert len(eng) == 1 and eng[0].get("online")' 2>/dev/null \
  && hub_request '/admin/api/hardware/status?scope=fleet' | python3 -c 'import json,sys
assert any(t.get("availability") == "fresh" for t in json.load(sys.stdin).get("targets", []))' 2>/dev/null
}
retry 60 engine_online || { headscale nodes list -o json >&2; exit 1; }
echo 'macOS Engine auth-on online and reporting telemetry over Headscale.'

# 9. Uninstall both and verify tailnet retirement.
hub_request "/admin/api/engine/enrollments/$engine_id" -X DELETE >/dev/null
engine_retired() {
  headscale nodes list -o json | python3 -c 'import json,sys; assert not [n for n in json.load(sys.stdin) if "tag:engine" in (n.get("tags") or [])]' 2>/dev/null
}
retry 60 engine_retired || { headscale nodes list -o json >&2; echo 'macOS Engine node survived retirement' >&2; exit 1; }

bash "$work/fleet-enroll.sh" --uninstall >"$work/fleet-uninstall.log" 2>&1 || { tail -30 "$work/fleet-uninstall.log" >&2; exit 1; }
[[ ! -e "$HOME/.hub-fleet-gateway" ]]
fleet_retired() {
  fleet_request /api/fleet/devices | python3 -c 'import json,sys; assert json.load(sys.stdin)["devices"] == []' 2>/dev/null \
  && headscale nodes list -o json | python3 -c 'import json,sys,re; assert not [n for n in json.load(sys.stdin) if any(re.fullmatch(r"tag:fleet-[a-f0-9]{16}", t) for t in (n.get("tags") or []))]' 2>/dev/null
}
retry 30 fleet_retired || { echo 'macOS Fleet device or node survived uninstall' >&2; exit 1; }

echo 'Native macOS auth-on suite (Fleet + Engine) passed.'
