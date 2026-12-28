#!/usr/bin/env bash
# Engine-device tailnet suite (spec 63 mode matrix, engine-device group).
# Proves the transport on an open policy and the Hub-rendered policy's
# cross-tag denial (spec 63) against real Headscale instances: two
# independent Headscale controls, two device nodes deliberately landing on
# the same Tailnet IPv4, crossed pairing tokens, fail-closed dialing once a
# node goes offline, persistent-login recovery, and the exact reachability
# matrix of the Hub-rendered policy document for both v4 and v6. No Hub
# deployment, no host Tailscale, no published ports; the enrollment chain
# itself rides the engine auth-on/auth-off suites.
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# Colima only shares selected host paths; HOME is shared by the project profile.
work=$(mktemp -d "$HOME/.engine-daemon-tailnet.XXXXXXXX")
name="engine-tailnet-${work##*.}"
a="$name-a" b="$name-b"
cleanup() {
  # LAB_KEEP=1 leaves the containers and workdir up for post-mortem debugging.
  [[ ${LAB_KEEP:-} == 1 ]] && return
  docker rm -f "$a" "$b" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
# The suite's wall-clock budget is a first-class assertion (spec 63): slow
# is a failure. The Go test binary is compiled and both images verified
# before the clock starts, and nothing inside the window leaves the internal
# Docker network.
wall_clock_limit=300
arch=$(docker info --format '{{.Architecture}}')
case "$arch" in
  aarch64|arm64) arch=arm64 ;;
  x86_64|amd64) arch=amd64 ;;
  *) echo 'Unsupported Docker architecture.' >&2; exit 1 ;;
esac
headscale_image=headscale/headscale:0.29.7
runner_image=node:22-bookworm
for image in "$headscale_image" "$runner_image"; do docker image inspect "$image" >/dev/null; done
mkdir "$work/input"
# deploy-engine also verifies the Windows daemon release independently of Fleet.
(cd "$ROOT" && GOOS=windows GOARCH=amd64 sh internal/wintray/build.sh "$work/engine.exe" hub-engine-daemon)
python3 "$ROOT/e2e/devices/check-windows-tray.py" "$ROOT/server/engine/enroll.ps1" "$work/engine.exe"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go test -c -o "$work/input/tailnet.test" ./internal/enginetailnet)
start_seconds=$SECONDS
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Engine Tailnet Lab CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca.key" -out "$work/input/ca.pem" >/dev/null 2>&1
docker network create --internal "$name" >/dev/null
for side in a b; do
  dns="compat-headscale-$side.test"
  conf="$work/$side"
  mkdir "$conf"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$dns" -keyout "$conf/server.key" -out "$conf/request.csr" >/dev/null 2>&1
  printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$dns" > "$conf/extensions.txt"
  openssl x509 -req -days 2 -in "$conf/request.csr" -CA "$work/input/ca.pem" -CAkey "$work/ca.key" \
    -set_serial "0x$(openssl rand -hex 12)" -extfile "$conf/extensions.txt" -out "$conf/server.pem" >/dev/null 2>&1
  cat > "$conf/config.yaml" <<YAML
server_url: https://$dns:8443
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
  v6: fd7a:115c:a1e0::/64
  allocation: sequential
policy:
  mode: database
database:
  type: sqlite
  sqlite:
    path: /tmp/headscale.sqlite
disable_check_updates: true
log:
  level: error
logtail:
  enabled: false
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
  docker run -d --name "$name-$side" --network "$name" --network-alias "$dns" \
    -v "$conf:/lab:ro" --tmpfs /tmp "$headscale_image" -c /lab/config.yaml serve >/dev/null
  ready=0
  for _ in {1..30}; do
    if docker exec "$name-$side" /ko-app/headscale -c /lab/config.yaml users list >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  if [[ $ready != 1 ]]; then docker logs "$name-$side"; exit 1; fi
  docker exec "$name-$side" /ko-app/headscale -c /lab/config.yaml users create lab >/dev/null
  for role in device hub; do
    docker exec "$name-$side" /ko-app/headscale -c /lab/config.yaml preauthkeys create --user 1 --expiration 10m \
      > "$work/input/$role-$side.key"
  done
done
if ! docker run --rm --network "$name" -v "$work/input:/lab:ro" \
  -e SSL_CERT_FILE=/lab/ca.pem -e HEADSCALE_LAB_FIXTURE=/lab \
  "$runner_image" /lab/tailnet.test -test.run '^TestIndependentHeadscaleTransport$' -test.v; then
  docker logs "$a"
  docker logs "$b"
  exit 1
fi
# --- Rendered-policy cross-tag isolation (spec 63), on side a.
# The Hub renderer owns the document; the tags below are exactly what the
# renderer derived for these fixture owner keys, mirroring server-side
# aclTags on admission keys.
fleet_tag_a=$(node -e "console.log('tag:fleet-'+require('crypto').createHash('sha256').update('lab-owner-a').digest('hex').slice(0,16))")
(cd "$ROOT/server" && pnpm exec tsx scripts/render-tailnet-policy.ts tag:hub tag:engine lab-owner-a) > "$work/input/policy-a.json" 2>/dev/null
grep -q "$fleet_tag_a" "$work/input/policy-a.json" || { echo 'rendered policy lost the owner tag' >&2; exit 1; }
# Headscale stores the document in its database (policy.mode: db).
docker cp "$work/input/policy-a.json" "$a:/root/policy.json"
docker exec "$a" /ko-app/headscale -c /lab/config.yaml policy set --file /root/policy.json
for spec in "policy-engine-a tag:engine" "policy-engine-b tag:engine" "policy-fleet-a $fleet_tag_a" "policy-hub tag:hub"; do
  set -- $spec
  docker exec "$a" /ko-app/headscale -c /lab/config.yaml preauthkeys create --user 1 --expiration 10m \
    --tags "$2" > "$work/input/$1.key"
done
if ! docker run --rm --network "$name" -v "$work/input:/lab:ro" \
  -e SSL_CERT_FILE=/lab/ca.pem -e POLICY_FIXTURE=/lab -e POLICY_HEADSCALE_DNS="compat-headscale-a.test:8443" \
  "$runner_image" /lab/tailnet.test -test.run '^TestRenderedPolicyIsolation$' -test.v; then
  docker logs "$a"
  exit 1
fi

elapsed=$((SECONDS - start_seconds))
if (( elapsed > wall_clock_limit )); then
  printf 'Suite took %ss, over the %ss wall-clock budget — slow is a failure.\n' "$elapsed" "$wall_clock_limit" >&2
  exit 1
fi
printf 'engine-device tailnet suite passed in %ss\n' "$elapsed"
