#!/bin/sh
# Run from module root. Preserve the existing single verified archive member
# and console subsystem for CLI callers. Only the scheduled entry is a GUI.
set -eu
export CGO_ENABLED=0
out=$1
src=./cmd/${2:-hub-fleet-gateway}
if [ "$GOOS" != windows ]; then
  exec go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$out" "$src"
fi
work=$(mktemp -d ./cmd/tray-build.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
# Overlay the generated image without modifying sources or the package path.
printf '{"Replace":{"%s/tray.exe":"%s/tray.exe"}}' "$src" "$work" > "$work/overlay.json"
go build -trimpath -buildvcs=false -tags traygui -ldflags='-s -w -H windowsgui' -o "$work/tray.exe" "$src"
go build -trimpath -buildvcs=false -tags traybundle -overlay="$work/overlay.json" -ldflags='-s -w' -o "$out" "$src"
