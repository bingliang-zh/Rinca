#!/usr/bin/env bash
# Shared Linux installer: fake only external OS operations and the artifact.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp/user" PATH="$tmp/bin:$PATH" ARTIFACT="$tmp/agent"
export HUB_ENGINE_HUB_URL=https://hub.example.test TOKEN=AbCdEfGhIjKlMnOpQrStUw
mkdir -p "$HOME" "$tmp/bin"
cat > "$tmp/bin/mock" <<'SH'
#!/usr/bin/env bash
set -eu
[[ -z ${TOKEN:-} ]] || exit 41
case ${0##*/} in
  uname) if [[ $1 == -s ]];then echo Linux;else echo aarch64;fi ;;
  flock) : ;;
  loginctl) echo yes ;;
  systemctl)
    printf '%s\n' "$*" >> "$HOME/units"
    if [[ ${CUT:-} == service && $* == '--user enable --now hub-engine-daemon.service' ]]; then kill -KILL "$PPID"; fi ;;
  curl)
    [[ $* == *'/engine/binary?arch=arm64'* && $* != *token=* ]] || exit 42
    if [[ $* == *--head* ]]; then
      case ${CUT:-} in transport) exit 7;; busy) printf 503; exit;; esac
      digest=$(sha256sum < "$ARTIFACT")
      printf 'HTTP/2 200\r\nX-Engine-Artifact-SHA256: %s\r\n\r\n200' "${digest%% *}"
    else
      echo download >> "$HOME/downloads"
      if [[ ${CUT:-} == binary ]];then kill -KILL "$PPID";exit 1;fi
      if [[ ${CUT:-} == digest ]];then echo broken > "${@: -1}";else cp "$ARTIFACT" "${@: -1}";fi
    fi ;;
esac
SH
chmod +x "$tmp/bin/mock"
if [[ $OSTYPE == darwin* ]]; then
  printf '%s\n' '#!/bin/bash' 'exec /usr/bin/stat -f "%u:%Lp" "$3"' > "$tmp/bin/stat"
  chmod +x "$tmp/bin/stat"
fi
for tool in uname flock loginctl systemctl curl; do ln -s mock "$tmp/bin/$tool"; done
cat > "$ARTIFACT" <<'SH'
#!/usr/bin/env bash
set -eu
[[ ${#TOKEN} == 22 ]]
case $1 in
  runtime-check) [[ ${CUT:-} != expired ]] ;;
  runtime-stage) touch "$HOME/staged"; if [[ ${CUT:-} == stage ]];then kill -KILL "$PPID";fi ;;
  runtime-enroll) test -e "$HOME/staged"; if [[ ${CUT:-} == join ]];then kill -KILL "$PPID";fi; touch "$HOME/registered" ;;
  *) exit 1 ;;
esac
SH
run() { bash "$ROOT/server/engine/enroll.sh" </dev/null; }
for cut in binary stage service join; do
  export HOME="$tmp/$cut"; mkdir "$HOME"
  if CUT=$cut run;then exit 1;fi
  run
  test -f "$HOME/registered"
  unit="$HOME/.config/systemd/user/hub-engine-daemon.service"
  grep -Fxq 'ExecStart=%h/.rinca/engine/hub-engine-daemon runtime-run' "$unit"
  if grep -qE 'TOKEN|https?://' "$unit";then exit 1;fi
done
for cut in busy transport expired;do
  export HOME="$tmp/$cut"; mkdir "$HOME"
  if CUT=$cut run;then exit 1;fi
  [[ ! -e $HOME/registered ]]
  if grep -Eq ' (stop|restart|enable) ' "$HOME/units"; then exit 1; fi
done
export HOME="$tmp/upgrade";mkdir "$HOME"
run; run
test "$(wc -l < "$HOME/downloads")" -eq 1
printf '\n# upgrade\n' >> "$ARTIFACT"
if CUT=digest run; then exit 1;fi
! cmp -s "$ARTIFACT" "$HOME/.rinca/engine/hub-engine-daemon" || exit 1
run
cmp "$ARTIFACT" "$HOME/.rinca/engine/hub-engine-daemon"
test "$(grep -c '^--user restart ' "$HOME/units")" -eq 1
printf 'Unified Linux installer checks passed\n'
