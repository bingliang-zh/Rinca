# Prepended to both Linux installers. Do not parse any Linux-only commands on macOS.
if [[ $(uname -s) == Darwin ]]; then
  set -euo pipefail
  umask 077
  case $(uname -m) in
    arm64) arch=arm64 ;;
    x86_64) arch=amd64; if [[ $(sysctl -n hw.optional.arm64 2>/dev/null || true) == 1 ]]; then arch=arm64; fi ;;
    *) echo 'Unsupported Mac architecture' >&2; exit 1 ;;
  esac
  label=org.rinca.hub-engine-daemon
  domain="gui/$(id -u)"
  launchctl print "$domain" >/dev/null || { echo 'Run from a logged-in macOS desktop session.' >&2; exit 1; }
  root="$HOME/.hub-engine-daemon-desktop"
  plist="$HOME/Library/LaunchAgents/$label.plist"
  [[ ! -L $root && ! -L $plist ]] || exit 1
  mkdir -p "$root" "${plist%/*}"
  [[ $(stat -f '%u:%Lp' "$root") == "$(id -u):700" ]] || { echo 'Expected private daemon directory.' >&2; exit 1; }
  tmp=$(mktemp -d "$root/.install.XXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsS --max-time 600 -D "$tmp/headers" -o "$tmp/download" \
    "$HUB_ENGINE_HUB_URL/engine/binary?os=darwin&arch=$arch&token=$HUB_ENGINE_ENROLL_TOKEN"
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
  export HUB_ENGINE_HUB_URL HUB_ENGINE_ENROLL_TOKEN HUB_ENGINE_HUB_INSTANCE_ID HUB_ENGINE_ENROLLMENT_ID HUB_HEADSCALE_LOGIN_URL
  "$binary" desktop-stage
  plutil -create xml1 "$tmp/agent.plist"
  plutil -insert Label -string "$label" "$tmp/agent.plist"
  plutil -insert ProgramArguments -array "$tmp/agent.plist"
  plutil -insert ProgramArguments.0 -string "$binary" "$tmp/agent.plist"
  plutil -insert ProgramArguments.1 -string desktop-run "$tmp/agent.plist"
  plutil -insert KeepAlive -bool YES "$tmp/agent.plist"
  plutil -insert StandardErrorPath -string "$root/daemon.log" "$tmp/agent.plist"
  launchctl bootout "$domain/$label" 2>/dev/null || true
  mv -f "$tmp/agent.plist" "$plist"
  launchctl bootstrap "$domain" "$plist"
  "$binary" desktop-enroll
  exit 0
fi
