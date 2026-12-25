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
  uname) if [[ $1 == -s ]];then echo Linux;else echo "${TEST_ARCH:-aarch64}";fi ;;
  flock) : ;;
  loginctl) echo yes ;;
  systemctl)
    printf '%s\n' "$*" >> "$HOME/units"
    if [[ $2 == is-active && $3 != --quiet ]]; then echo "${STATE:-active}"; fi
    if [[ ${CUT:-} == restart && $2 == restart ]]; then exit 1; fi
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
echo "$1" >> "$HOME/steps"
case $1 in
  runtime-check) [[ ${CUT:-} != expired ]] ;;
  runtime-stage) touch "$HOME/staged"; if [[ ${CUT:-} == stage ]];then kill -KILL "$PPID";fi ;;
  runtime-enroll) test -e "$HOME/staged"; if [[ ${CUT:-} == join ]];then kill -KILL "$PPID";fi; touch "$HOME/registered" ;;
  *) exit 1 ;;
esac
SH
run() { bash "$ROOT/server/engine/enroll.sh" "$@" </dev/null; }
if TOKEN=bad run > "$tmp/output" 2>&1; then exit 1; fi
grep -Fq 'Missing or invalid TOKEN' "$tmp/output"
if TEST_ARCH=s390x run > "$tmp/output" 2>&1; then exit 1; fi
grep -Fq 'Expected Linux amd64 or arm64' "$tmp/output"
if HARDWARE_MEMORY_ARCHITECTURE=invalid run > "$tmp/output" 2>&1; then exit 1; fi
grep -Fq 'Invalid HARDWARE_MEMORY_ARCHITECTURE' "$tmp/output"
test ! -e "$HOME/downloads"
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
run > "$tmp/output"
grep -q 'Downloading Rinca Engine for Linux arm64' "$tmp/output"
grep -q 'Hardware monitoring is enabled' "$tmp/output"
if grep -Fq "$TOKEN" "$tmp/output"; then exit 1; fi
[[ $(<"$HOME/steps") == $'runtime-check\nruntime-stage\nruntime-enroll' ]]
root=$HOME/.rinca/engine
mkdir -p "$root/pairings/test"
echo original > "$root/pairings/test/state"
echo config > "$root/engine-services.json"
cp "$root/hub-engine-daemon" "$tmp/original"
run
test "$(wc -l < "$HOME/downloads")" -eq 1
printf '\n# upgrade\n' >> "$ARTIFACT"
if CUT=digest run; then exit 1;fi
! cmp -s "$ARTIFACT" "$HOME/.rinca/engine/hub-engine-daemon" || exit 1
stages=$(grep -c '^runtime-stage$' "$HOME/steps")
if CUT=restart run; then exit 1; fi
# A runtime without replacement support must not stage the new enrollment.
[[ $(grep -c '^runtime-stage$' "$HOME/steps") == "$stages" ]]
cmp "$tmp/original" "$root/hub-engine-daemon"
run
cmp "$ARTIFACT" "$root/hub-engine-daemon"
test "$(grep -c '^--user restart ' "$HOME/units")" -eq 2
[[ $(<"$root/pairings/test/state") == original && $(<"$root/engine-services.json") == config ]]
unset TOKEN
if run --update; then exit 1; fi # no runtime.json
printf '{}\n' > "$root/runtime.json"
cp "$HOME/steps" "$tmp/steps"
cp "$HOME/downloads" "$tmp/downloads"
run --update | grep -F 'up to date'
cp "$root/daemon-artifact-sha256" "$tmp/marker"
cp "$ARTIFACT" "$tmp/previous"
printf '\n# update\n' >> "$ARTIFACT"
gzip -c "$ARTIFACT" > "$tmp/new.gz"
export ARTIFACT="$tmp/new.gz"
run --check | grep -F 'differs'
cmp "$tmp/downloads" "$HOME/downloads"
if CUT=digest run --update; then exit 1; fi
if CUT=restart run --update; then exit 1; fi
cmp "$tmp/previous" "$root/hub-engine-daemon"
cmp "$tmp/marker" "$root/daemon-artifact-sha256"
run --update
cmp "$tmp/agent" "$root/hub-engine-daemon"
run --check | grep -F 'up to date'
export ARTIFACT="$tmp/previous"
STATE=inactive run --update
cmp "$tmp/previous" "$root/hub-engine-daemon"
test "$(grep -c '^--user restart ' "$HOME/units")" -eq 4
cmp "$tmp/steps" "$HOME/steps"
[[ $(<"$root/pairings/test/state") == original && $(<"$root/engine-services.json") == config ]]
printf 'Unified Linux installer checks passed\n'
