#!/usr/bin/env bash
# Stage the release layout digested by internal/fleetgateway/release.go.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
dest=${1:?missing device release directory}
bundle=${COMPAT_LAB_GATEWAY_BIN_DIR:-}
mkdir -p "$dest/bin" "$dest/app"
for program in pi-images.js pi-native-worker.mjs pi-path.mjs pi-provider.js pi-reply.js pi-transcript-sync.js pi-ui-component.js pi-ui-dialogs.js; do
  cp "$root/hub-fleet-gateway/$program" "$dest/app/"
done
for ext in sh ps1; do cp "$root/hub-fleet-gateway/enroll.$ext" "$dest/connect.$ext"; done
# Keep the device upgradable even when its binaries match the Hub byte for byte.
printf '\n# Fleet lab device revision\n' >> "$dest/connect.sh"

for target in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64 windows-amd64; do
  name=hub-fleet-gateway-$target
  case $target in windows-*) name+=.exe ;; esac
  if [[ -n $bundle ]]; then
    [[ -f $bundle/$name && -s $bundle/$name ]] || { echo "Missing or empty: $bundle/$name" >&2; exit 1; }
    cp "$bundle/$name" "$dest/bin/$name"
  else
    (cd "$root" && CGO_ENABLED=0 GOOS="${target%-*}" GOARCH="${target#*-}" go build -trimpath \
      -o "$dest/bin/$name" ./cmd/hub-fleet-gateway)
  fi
  chmod 0755 "$dest/bin/$name"
done
# Only the public release payload is readable across host/container UIDs.
chmod -R a+rX "$dest"
echo "Fleet Gateway staged from ${bundle:-source} in ${SECONDS}s"
