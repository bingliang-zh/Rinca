# Do not parse Linux-only commands on macOS.
export -n TOKEN
if [[ $(uname -s) == Darwin ]]; then
  set -euo pipefail
  umask 077
  [[ ${TOKEN:-} =~ ^[a-zA-Z0-9_-]{22}$ ]] || { echo 'Copy a fresh command from Admin → Engine Enrollment.' >&2; exit 1; }
  case $(uname -m) in
    arm64) arch=arm64 ;;
    x86_64) arch=amd64; if [[ $(sysctl -n hw.optional.arm64 2>/dev/null || true) == 1 ]]; then arch=arm64; fi ;;
    *) echo 'Unsupported Mac architecture' >&2; exit 1 ;;
  esac
  label=org.rinca.hub-engine-daemon
  domain="gui/$(id -u)"
  launchctl print "$domain" >/dev/null || { echo 'Run from a logged-in macOS desktop session.' >&2; exit 1; }
  root="$HOME/.rinca/engine"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  [[ ! -L $HOME/.rinca && ! -L $root && ! -L $plist ]] || exit 1
  mkdir -p "$root" "${plist%/*}"
  [[ $(stat -f '%u:%Lp' "$root") == "$(id -u):700" ]] || { echo 'Expected private daemon directory.' >&2; exit 1; }
  tmp=$(mktemp -d "$root/.install.XXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsS --max-time 600 -D "$tmp/headers" -o "$tmp/download" \
    "$HUB_ENGINE_HUB_URL/engine/binary?os=darwin&arch=$arch"
  digest=$(awk 'tolower($1)=="x-engine-artifact-sha256:" {gsub(/\r/,"",$2);print $2}' "$tmp/headers")
  [[ $digest =~ ^[0-9a-f]{64}$ && $(shasum -a 256 "$tmp/download" | cut -d' ' -f1) == "$digest" ]] || { echo 'Invalid daemon digest.' >&2; exit 1; }
  if [[ $(od -An -N2 -tx1 "$tmp/download" | tr -d '[:space:]') == 1f8b ]]; then
    gzip -dc "$tmp/download" > "$tmp/daemon"
  else
    mv "$tmp/download" "$tmp/daemon"
  fi
  chmod 700 "$tmp/daemon"
  binary="$root/hub-engine-daemon-$digest"
  mv -f "$tmp/daemon" "$binary"
  export HUB_ENGINE_HUB_URL
  TOKEN="$TOKEN" "$binary" runtime-check
  plutil -create xml1 "$tmp/agent.plist"
  plutil -insert Label -string "$label" "$tmp/agent.plist"
  plutil -insert ProgramArguments -array "$tmp/agent.plist"
  plutil -insert ProgramArguments.0 -string "$binary" "$tmp/agent.plist"
  plutil -insert ProgramArguments.1 -string runtime-run "$tmp/agent.plist"
  plutil -insert KeepAlive -bool YES "$tmp/agent.plist"
  plutil -insert StandardErrorPath -string "$root/daemon.log" "$tmp/agent.plist"
  if launchctl print "$domain/$label" >/dev/null 2>&1; then launchctl bootout "$domain/$label"; fi
  if ! TOKEN="$TOKEN" "$binary" runtime-stage; then
    if [[ -f $plist ]]; then launchctl bootstrap "$domain" "$plist"; fi
    exit 1
  fi
  mv -f "$tmp/agent.plist" "$plist"
  launchctl bootstrap "$domain" "$plist"
  TOKEN="$TOKEN" "$binary" runtime-enroll
  unset TOKEN
  exit 0
fi
