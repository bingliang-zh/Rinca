#!/usr/bin/env bash
# Isolated transport smoke test. Does not use a Hub deployment, host Tailscale,
# or published ports. The full onboarding acceptance suite is separate.
set -euo pipefail
umask 077
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# Colima only shares selected host paths; HOME is shared by the project profile.
work=$(mktemp -d "$HOME/.compat-tailnet-lab.XXXXXXXX")
name="compat-tailnet-${work##*.}"
a="$name-a" b="$name-b"
cleanup() {
  docker rm -f "$a" "$b" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT
arch=$(docker info --format '{{.Architecture}}')
case "$arch" in
  aarch64|arm64) arch=arm64 ;;
  x86_64|amd64) arch=amd64 ;;
  *) echo 'Unsupported Docker architecture.' >&2; exit 1 ;;
esac
headscale_image=headscale/headscale:0.29.7
runner_image=node:22-bookworm
mkdir "$work/input"
(cd "$ROOT" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go test -c -o "$work/input/tailnet.test" ./internal/compattailnet)
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=Compat Tailnet Lab CA' \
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
  allocation: sequential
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
  -e SSL_CERT_FILE=/lab/ca.pem -e COMPAT_HEADSCALE_FIXTURE=/lab \
  "$runner_image" /lab/tailnet.test -test.run '^TestIndependentHeadscaleTransport$' -test.v; then
  docker logs "$a"
  docker logs "$b"
  exit 1
fi
