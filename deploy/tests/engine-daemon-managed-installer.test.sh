#!/usr/bin/env bash
# Both admission modes use the same unit. Never stop an unknown legacy unit.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp" PATH="$tmp/bin:$PATH" HUB_ENGINE_HUB_URL=https://hub.example.test TOKEN=AbCdEfGhIjKlMnOpQrStUw
mkdir -p "$HOME/.config/systemd/user" "$tmp/bin"
cat > "$tmp/bin/mock" <<'SH'
#!/usr/bin/env bash
case ${0##*/} in
  uname) if [[ $1 == -s ]];then echo Linux;else echo x86_64;fi ;;
  systemctl) echo "$*" >> "$HOME/units" ;;
  loginctl) echo yes ;;
  curl)
    if [[ $* == *--head* ]];then
      digest=$(sha256sum < "$HOME/agent")
      printf 'HTTP/2 200\r\nX-Engine-Artifact-SHA256: %s\r\n\r\n200' "${digest%% *}"
    else cp "$HOME/agent" "${@: -1}";fi ;;
esac
SH
chmod +x "$tmp/bin/mock"
if [[ $OSTYPE == darwin* ]]; then
  printf '%s\n' '#!/bin/bash' 'exec /usr/bin/stat -f "%u:%Lp" "$3"' > "$tmp/bin/stat"
  chmod +x "$tmp/bin/stat"
fi
for tool in uname flock loginctl systemctl curl;do ln -s mock "$tmp/bin/$tool";done
printf '#!/bin/bash\nexit 0\n' | gzip -c > "$HOME/agent"
unit="$HOME/.config/systemd/user/hub-engine-daemon-managed.service"
echo 'ExecStart=/unrecognized' > "$unit"
if bash "$ROOT/server/engine/enroll.sh";then exit 1;fi
if grep -q 'stop ' "$HOME/units";then exit 1;fi
echo 'ExecStart=%h/.hub-engine-daemon-managed/hub-engine-daemon' > "$unit"
bash "$ROOT/server/engine/enroll.sh"
test ! -f "$unit"
grep -Fxq -- '--user stop hub-engine-daemon-managed.service' "$HOME/units"
grep -Fxq -- '--user disable hub-engine-daemon-managed.service' "$HOME/units"
test -x "$HOME/.rinca/engine/hub-engine-daemon"
