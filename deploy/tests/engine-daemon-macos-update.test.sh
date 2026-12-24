#!/bin/bash
# Exercise the actual macOS plist edits without loading a real login agent.
set -euo pipefail
[[ $(uname -s) == Darwin ]] || exit 0
repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
umask 077
export HOME=$tmp PATH="$tmp:$PATH" HUB_ENGINE_HUB_URL=https://hub.example.test
unset TOKEN
root=$HOME/.rinca/engine
label=org.rinca.hub-engine-daemon
plist=$HOME/Library/LaunchAgents/$label.plist
mkdir -p "$root/pairings" "${plist%/*}"
echo '{}' > "$root/runtime.json"
old=$root/hub-engine-daemon-$(printf '%064d' 0)
touch "$old"; chmod 700 "$old"
plutil -create xml1 "$plist"
plutil -insert Label -string "$label" "$plist"
plutil -insert ProgramArguments -array "$plist"
plutil -insert ProgramArguments.0 -string "$old" "$plist"
plutil -insert ProgramArguments.1 -string runtime-run "$plist"
printf 'new daemon' | gzip > "$tmp/download"
export DIGEST=$(shasum -a 256 "$tmp/download" | cut -d' ' -f1)
cat > "$tmp/curl" <<'SH'
#!/bin/bash
if [[ $1 == -fsSI ]]; then
  printf 'HTTP/2 200\r\nX-Engine-Artifact-SHA256: %s\r\n\r\n200' "$DIGEST"
else
  printf 'X-Engine-Artifact-SHA256: %s\r\n' "$DIGEST" > "$5"
  cp "$HOME/download" "$7"
fi
SH
cat > "$tmp/launchctl" <<'SH'
#!/bin/bash
if [[ $1 == print ]]; then echo 'state = running'; exit 0; fi
echo "$1" >> "$HOME/changes"
if [[ $1 == bootstrap && ${FAIL:-} == yes ]]; then grep -q "$DIGEST" "$3" && exit 1; fi
exit 0
SH
chmod +x "$tmp/curl" "$tmp/launchctl"
run() { bash -s -- "$1" < "$repo/server/engine/enroll-macos.sh"; }
run --check | grep -F differs
[[ ! -e $tmp/changes ]]
if FAIL=yes run --update; then exit 1; fi
[[ $(plutil -extract ProgramArguments.0 raw "$plist") == "$old" ]]
run --update
[[ $(plutil -extract ProgramArguments.0 raw "$plist") == "$root/hub-engine-daemon-$DIGEST" ]]
run --update | grep -F 'up to date'
