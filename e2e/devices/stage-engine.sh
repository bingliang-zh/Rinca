#!/usr/bin/env bash
# A direct invocation of a single scenario has its own private output directory.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
arch=${1:?Linux architecture required}
out=${2:?fixture directory required}
name=hub-engine-daemon-linux-$arch
bin=${COMPAT_LAB_ENGINE_DIR:-$out}/$name
if [[ ! -x $bin ]]; then
  echo "Building shared test daemon: linux/$arch"
  (cd "$root" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -o "$bin.next" ./cmd/hub-engine-daemon)
  mv "$bin.next" "$bin"
fi
if [[ $bin != "$out/$name" ]]; then cp "$bin" "$out/$name"; fi
chmod 0755 "$out/$name"
