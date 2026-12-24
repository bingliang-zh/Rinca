# Do not parse Linux-only commands on macOS.
export -n TOKEN
if [[ $(uname -s) == Darwin ]]; then
  set -euo pipefail
  umask 077
  mode=${1:-}
  if (($#)); then
    [[ $# == 1 && ( $mode == --check || $mode == --update ) ]] || { echo 'Expected --check or --update.' >&2; exit 1; }
    unset TOKEN
  else
    [[ ${TOKEN:-} =~ ^[a-zA-Z0-9_-]{22}$ ]] || { echo 'Copy a fresh command from Admin → Engine Enrollment.' >&2; exit 1; }
  fi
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
  url="$HUB_ENGINE_HUB_URL/engine/binary?os=darwin&arch=$arch"
  if [[ -n $mode ]]; then
    [[ -f $plist && -f $root/runtime.json && -d $root/pairings ]] || { echo 'Enroll Rinca Engine first.' >&2; exit 1; }
    previous=$(plutil -extract ProgramArguments.0 raw "$plist")
    installed=${previous#"$root/hub-engine-daemon-"}
    [[ $installed =~ ^[0-9a-f]{64}$ && -x $previous && ! -L $previous &&
       $(plutil -extract ProgramArguments.1 raw "$plist") == runtime-run &&
       $(plutil -extract Label raw "$plist") == "$label" ]] || { echo 'Unexpected Engine LaunchAgent.' >&2; exit 1; }
    headers=$(curl -fsSI --max-time 15 -w '%{http_code}' "$url")
    expected=$(awk '{sub(/\r$/, "")} /^HTTP\// {d=""} tolower($1)=="x-engine-artifact-sha256:" {d=$2} END {print d}' <<<"$headers")
    [[ ${headers##*$'\n'} == 200 && $expected =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid Hub artifact response.' >&2; exit 1; }
    if [[ $installed == "$expected" ]]; then echo 'Rinca Engine is up to date.'; exit 0; fi
    if [[ $mode == --check ]]; then echo 'Rinca Engine differs from this Hub.'; exit 0; fi
  else
    mkdir -p "$root" "${plist%/*}"
  fi
  [[ $(stat -f '%u:%Lp' "$root") == "$(id -u):700" ]] || { echo 'Expected private daemon directory.' >&2; exit 1; }
  tmp=$(mktemp -d "$root/.install.XXXXXX")
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsS --max-time 600 -D "$tmp/headers" -o "$tmp/download" \
    "$url"
  digest=$(awk 'tolower($1)=="x-engine-artifact-sha256:" {gsub(/\r/,"",$2);print $2}' "$tmp/headers")
  [[ $digest =~ ^[0-9a-f]{64}$ && $(shasum -a 256 "$tmp/download" | cut -d' ' -f1) == "$digest" ]] || { echo 'Invalid daemon digest.' >&2; exit 1; }
  [[ -z $mode || $digest == "${expected:-}" ]] || { echo 'Hub artifact changed; retry.' >&2; exit 1; }
  if [[ $(od -An -N2 -tx1 "$tmp/download" | tr -d '[:space:]') == 1f8b ]]; then
    gzip -dc "$tmp/download" > "$tmp/daemon"
  else
    mv "$tmp/download" "$tmp/daemon"
  fi
  chmod 700 "$tmp/daemon"
  binary="$root/hub-engine-daemon-$digest"
  [[ ! -L $binary && ! -d $binary ]] || exit 1
  mv -f "$tmp/daemon" "$binary"
  if [[ $mode == --update ]]; then
    cp -p "$plist" "$tmp/previous"
    # Rebuild the array: plutil may insert rather than replace an indexed element.
    plutil -replace ProgramArguments -array -o "$tmp/agent.plist" "$plist"
    plutil -insert ProgramArguments.0 -string "$binary" "$tmp/agent.plist"
    plutil -insert ProgramArguments.1 -string runtime-run "$tmp/agent.plist"
    loaded=0
    if launchctl print "$domain/$label" >/dev/null 2>&1; then
      launchctl bootout "$domain/$label"
      loaded=1
    fi
    restore_agent() {
      if ((loaded)); then launchctl bootout "$domain/$label" 2>/dev/null || true; fi
      mv -f "$tmp/previous" "$plist"
      if ((loaded)); then launchctl bootstrap "$domain" "$plist"; fi
      rm -rf -- "$tmp"
    }
    trap restore_agent EXIT
    mv -f "$tmp/agent.plist" "$plist"
    if ((loaded)); then
      launchctl bootstrap "$domain" "$plist"
      sleep 2
      launchctl print "$domain/$label" | grep -E '^[[:space:]]*state = running$' >/dev/null
    fi
    trap 'rm -rf -- "$tmp"' EXIT
    echo 'Rinca Engine updated.'
    exit 0
  fi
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
