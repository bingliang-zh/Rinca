#!/usr/bin/env bash
set -euo pipefail

# macOS/Linux Hub Gateway connector.
#
# The Gateway program itself is not installed file by file: a Hub publishes one
# manifest and one archive (see hub-fleet-gateway/fleet-gateway-manifest.js) and the packaged
# updater (gateway/upgrade.js) verifies and applies that layout on every platform.
# This script keeps only what is genuinely local to a fresh terminal install:
# Node.js and Pi preparation, the interactive pairing questions, the launcher
# registration, uninstall, and the generated hooks the updater calls back into
# (stop/start the user service, install node_modules for the staged tree).
#
# HUB_FLEET_GATEWAY_ORIGIN_B64 is supplied by the Hub that serves this script.
# HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64 optionally embeds the one-time
# enrollment token (spec 63) so the terminal never has to echo it back.

gateway_dir="$HOME/.hub-fleet-gateway"
service_label='com.ai-proxy-hub.fleet-gateway'
hub_url=''

service_stop() {
  case "$(uname -s)" in
    Darwin) launchctl bootout "gui/$(id -u)/$service_label" 2>/dev/null || true ;;
    Linux) systemctl --user disable --now "$service_label.service" 2>/dev/null || true
           systemctl --user daemon-reload 2>/dev/null || true ;;
  esac
}

remove_service_definition() {
  rm -f "$HOME/Library/LaunchAgents/$service_label.plist" \
        "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$service_label.service"
}

if [[ "${1:-}" == '--uninstall' ]]; then
  if [[ -f "$gateway_dir/app/service-install.js" ]] && command -v node >/dev/null; then
    node "$gateway_dir/app/service-install.js" remove || true
  else
    service_stop
    remove_service_definition
  fi
  if [[ -f "$gateway_dir/global-bin-path" ]]; then
    IFS= read -r global_command < "$gateway_dir/global-bin-path" || true
    if [[ "$global_command" == /*/hub-fleet-gateway && -L "$global_command" && "$(readlink "$global_command")" == "$gateway_dir/hub-fleet-gateway" ]]; then
      if [[ -w "$(dirname "$global_command")" ]]; then rm "$global_command"; else sudo rm "$global_command" < /dev/tty; fi
    fi
  fi
  if [[ ! -e "$gateway_dir" ]]; then echo 'Gateway is not installed.'; exit 0; fi
  if command -v node >/dev/null && [[ -f "$gateway_dir/app/setup.js" ]]; then
    exec node "$gateway_dir/app/setup.js" uninstall
  fi
  echo 'Node.js or the Gateway setup program is unavailable; remote unregistration could not be attempted.' >&2
  rm -rf -- "$gateway_dir"
  echo 'Gateway directory removed; Pi and its packages were preserved.'
  exit 0
fi

# `--upgrade-fleet-gateway` is the non-interactive path: Gateway program files only, no
# Pi checks, no pairing questions. Older installations use it to bootstrap onto
# the packaged updater, so it must not require one to be present already.
upgrading_only=0
if [[ "${1:-}" == '--upgrade-fleet-gateway' ]]; then upgrading_only=1; fi
[[ ( $# -eq 0 || ( $# -eq 1 && "${1:-}" == '--upgrade-fleet-gateway' ) ) && -n "${HUB_FLEET_GATEWAY_ORIGIN_B64:-}" ]] || { echo 'Use the connect.sh command supplied by the Hub.' >&2; exit 1; }
if [[ "$upgrading_only" == 0 ]]; then
  [[ -r /dev/tty && -w /dev/tty ]] || { echo 'An interactive terminal is required.' >&2; exit 1; }
fi
case "$(uname -s)" in Darwin|Linux) ;; *) echo 'macOS or Linux is required.' >&2; exit 1 ;; esac
hub_url="$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "base64").toString())' "$HUB_FLEET_GATEWAY_ORIGIN_B64")" 2>/dev/null || {
  echo 'Node.js is required; install Node.js 22 or newer and retry.' >&2; exit 1; }

if command -v node >/dev/null; then
  if command -v brew >/dev/null && [[ "$(uname -s)" == Darwin ]]; then node_upgrade='brew upgrade node'
  elif command -v apt-get >/dev/null; then node_upgrade='sudo apt-get install --only-upgrade nodejs'
  else node_upgrade='use your system package manager to upgrade nodejs'; fi
  echo "Node.js $(node --version) is installed; to upgrade run: $node_upgrade"
else
  echo 'Node.js is required; install Node.js 22 or newer and retry.' >&2
  exit 1
fi
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)' || { echo 'Node.js 22 or newer is required; upgrade using your system package manager and retry.' >&2; exit 1; }
command -v npm >/dev/null || { echo 'npm is required; install npm and retry.' >&2; exit 1; }

original_path="$PATH"
npm_global_bin="$(npm prefix -g)/bin"
user_prefix="$HOME/.local"
user_bin="$user_prefix/bin"
# Keep Pi discoverable on Gateway-only updates, without shadowing an existing Pi.
case ":$PATH:" in *":$user_bin:"*) ;; *) export PATH="$PATH:$user_bin" ;; esac

version_status() {
  local label="$1" package="$2" installed_version="$3" upgrade_command="$4" latest relation
  if [[ -z "$installed_version" ]] || ! latest="$(npm view "$package" version --fetch-retries=0 --fetch-timeout=5000 2>/dev/null)" || [[ -z "$latest" ]]; then
    echo "$label is installed; version check unavailable."
    return
  fi
  relation="$(node - "$installed_version" "$latest" <<'NODE'
const parse = s => { const m = /^(?:v)?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s.trim()); return m && { n: m.slice(1, 4).map(Number), pre: m[4] }; };
const a = parse(process.argv[2]), b = parse(process.argv[3]);
if (!a || !b) { console.log('unknown'); process.exit(); }
let diff = 0;
for (let i = 0; i < 3 && !diff; i++) diff = a.n[i] - b.n[i];
if (!diff && a.pre !== b.pre) {
  if (!a.pre) diff = 1; else if (!b.pre) diff = -1;
  else {
    const x = a.pre.split('.'), y = b.pre.split('.');
    for (let i = 0; i < Math.max(x.length, y.length) && !diff; i++) {
      if (x[i] === undefined) diff = -1; else if (y[i] === undefined) diff = 1;
      else if (x[i] !== y[i]) { const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]); diff = xn && yn ? Number(x[i]) - Number(y[i]) : xn !== yn ? (xn ? -1 : 1) : (x[i] < y[i] ? -1 : 1); }
    }
  }
}
console.log(diff < 0 ? 'older' : diff > 0 ? 'newer' : 'current');
NODE
)"
  case "$relation" in
    current) echo "$label $installed_version: OK (latest)." ;;
    newer) echo "$label $installed_version: OK (newer than registry latest $latest)." ;;
    older) echo "$label $installed_version: $latest is available; to upgrade run: $upgrade_command" ;;
    *) echo "$label $installed_version is installed; version check unavailable." ;;
  esac
}

if [[ "$upgrading_only" == 0 ]]; then
  pi_install=(npm install -g @earendil-works/pi-coding-agent)
  if pi_command="$(command -v pi)"; then
    if [[ "$pi_command" == "$user_bin/pi" ]]; then pi_install+=(--prefix "$user_prefix"); fi
    printf -v pi_upgrade '%q ' "${pi_install[@]}"
    version_status 'Pi' '@earendil-works/pi-coding-agent' "$(pi --version 2>/dev/null || true)" "${pi_upgrade% }"
  else
    npm_global_root="$(npm root -g)"
    npm_scope="$npm_global_root/@earendil-works"
    if [[ ! -w "$npm_global_bin" || ! -w "$npm_global_root" || ( -e "$npm_scope" && ! -w "$npm_scope" ) ]]; then
      echo "Installing Pi in $user_prefix (npm global directories are not writable)."
      pi_install+=(--prefix "$user_prefix")
    fi
    "${pi_install[@]}"
    command -v pi >/dev/null || { echo 'Pi was installed but is not on PATH; add the npm global bin directory and retry.' >&2; exit 1; }
  fi
  installed="$(pi list 2>&1)" || { echo 'Could not inspect installed Pi packages.' >&2; exit 1; }
  for package in pi-goal-x pi-subagents pi-web-access pi-presence; do
    package_path="$(printf '%s\n' "$installed" | awk -v pkg="$package" '$1 == "npm:" pkg || index($1, "npm:" pkg "@") == 1 { if (getline > 0) { sub(/^[[:space:]]+/, ""); print; exit } }')"
    if [[ -n "$package_path" ]]; then
      installed_version="$(node - "$package_path" "$package" <<'NODE'
try { const p = require('node:path'); const meta = require(p.join(process.argv[2], 'package.json')); if (meta.name === process.argv[3] && typeof meta.version === 'string') process.stdout.write(meta.version); } catch {}
NODE
)"
      version_status "$package" "$package" "$installed_version" "pi update npm:$package"
    elif printf '%s\n' "$installed" | grep -Fq "npm:$package"; then
      echo "$package is installed; version check unavailable."
    else
      pi install "npm:$package"
    fi
  done
fi

mkdir -p "$gateway_dir"
chmod 700 "$gateway_dir"

# The updater that applies the Hub's published layout: the installed copy when
# there is one. A fresh or half-installed Gateway fetches just this one published
# tool file; `fetch` then downloads the manifest, archive and matching tool set
# it names, and `update` re-runs itself from those copies — so the code that
# applies a layout always matches the layout it applies, and this script never
# carries its own file list.
if [[ -f "$gateway_dir/app/upgrade.js" ]]; then
  updater=(node "$gateway_dir/app/upgrade.js")
else
  bootstrap_dir="$gateway_dir/.bootstrap"
  rm -rf -- "$bootstrap_dir"
  mkdir -p "$bootstrap_dir"
  curl -fsSL --max-time 120 -o "$bootstrap_dir/upgrade.js" "$hub_url/downloads/fleet-gateway/upgrade.js" \
    || { echo "Download failed: $hub_url/downloads/fleet-gateway/upgrade.js" >&2; rm -rf -- "$bootstrap_dir"; exit 1; }
  updater=(node "$bootstrap_dir/upgrade.js")
fi

# Hooks the updater calls back into. The service hook keeps the platform service
# management here in plain shell; the prepare hook installs the staged tree's
# dependencies and checks that the installed Pi is usable before anything is
# swapped, so an unusable installation never replaces a working one.
hooks_dir="$(mktemp -d "$gateway_dir/.hooks.XXXXXXXX")"
trap 'rm -rf -- "$hooks_dir" "${bootstrap_dir:-}"' EXIT
cat > "$hooks_dir/service" <<HOOK
#!/bin/sh
set -eu
tool='$gateway_dir/app/service-install.js'
case "\$1" in
  stop)
    if [ -f "\$tool" ]; then '$(command -v node)' "\$tool" stop '$gateway_dir' || true; fi
    case "\$(uname -s)" in
      Darwin) launchctl bootout "gui/\$(id -u)/$service_label" 2>/dev/null || true ;;
      Linux) systemctl --user stop "$service_label.service" 2>/dev/null || true ;;
    esac ;;
  start) '$(command -v node)' '$gateway_dir/app/service-install.js' install '$gateway_dir' >/dev/null
         '$(command -v node)' '$gateway_dir/app/service-install.js' start '$gateway_dir' ;;
  remove) '$(command -v node)' '$gateway_dir/app/service-install.js' remove '$gateway_dir' || true ;;
esac
HOOK
cat > "$hooks_dir/prepare" <<'HOOK'
#!/bin/sh
set -eu
staged_app="$1/app"
[ -f "$staged_app/package.json" ] || { echo "Staged Gateway tree is missing package.json." >&2; exit 1; }
cd "$staged_app"
npm install --omit=dev --ignore-scripts --no-package-lock --cache "$GATEWAY_NPM_CACHE"
[ "${GATEWAY_SKIP_PI_CHECK:-0}" = 1 ] && exit 0
node --input-type=module - "$staged_app/pi-path.mjs" <<'NODE'
import { pathToFileURL } from 'node:url';
try { await (await import(pathToFileURL(process.argv[2]).href)).installedPi(); }
catch (error) { console.error(`Cannot use the installed Pi: ${error.message}`); process.exit(1); }
NODE
HOOK
chmod 700 "$hooks_dir/service" "$hooks_dir/prepare"

if [[ "$upgrading_only" == 0 ]]; then
  printf 'Configure pi-web-access to use Exa for web search? [Y/n] ' > /dev/tty
  IFS= read -r configure_exa < /dev/tty
  if [[ ! "$configure_exa" =~ ^[Nn]$ ]]; then
    if ! node - <<'NODE'
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const dir = path.join(process.env.HOME, '.pi', 'agent');
  const file = path.join(dir, 'web-search.json');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let config = {};
  try {
    config = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('expected a JSON object');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`);
  }
  if (config.webSearch !== undefined && (!config.webSearch || typeof config.webSearch !== 'object' || Array.isArray(config.webSearch))) {
    throw new Error(`Cannot configure ${file}: webSearch must be an object`);
  }
  const updated = { ...config, searchProvider: 'exa',
    webSearch: { ...(config.webSearch || {}), allowedProviders: ['exa'] } };
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
    await fs.chmod(file, 0o600);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  console.log(`Configured Exa as the only pi-web-access search provider in ${file}.`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
NODE
    then
      echo 'Could not configure Exa; continuing without changing Gateway installation.' >&2
    fi
  else
    echo 'Keeping the existing pi-web-access search configuration.'
  fi
  printf 'Pi working directory [%s]: ' "$HOME" > /dev/tty
  IFS= read -r working_directory < /dev/tty
  working_directory="${working_directory:-$HOME}"
  [[ "$working_directory" == /* ]] || { echo 'Working directory must be an absolute path.' >&2; exit 1; }
  # The enrollment token is one-time and password-class (spec 63). The Hub
  # embeds it in the served script when it can; otherwise it is prompted
  # without echo. Empty reuses a saved device credential or joins auth-off.
  enrollment_token=''
  if [[ -n "${HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64:-}" ]]; then
    enrollment_token="$(node -e 'process.stdout.write(Buffer.from(process.argv[1], "base64").toString())' "$HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64")"
    [[ "$enrollment_token" =~ ^[A-Za-z0-9_-]{43}$ ]] || enrollment_token=''
    [[ -n "$enrollment_token" ]] && printf 'Using the enrollment token supplied by the Hub.\n'
  fi
  if [[ -z "$enrollment_token" ]]; then
    printf 'Enrollment token for %s (empty reuses a valid device credential or joins an auth-off Hub): ' "$hub_url" > /dev/tty
    IFS= read -r -s enrollment_token < /dev/tty
    printf '\n' > /dev/tty
  fi
  printf 'Configure this Hub for local Pi? [y/N] ' > /dev/tty
  IFS= read -r configure_pi < /dev/tty || configure_pi=''
  pi_key=''
  case "$configure_pi" in
    [yY]*)
      printf 'Hub API key for %s (Pi model access only, not the enrollment token): ' "$hub_url" > /dev/tty
      IFS= read -r -s pi_key < /dev/tty
      printf '\n' > /dev/tty ;;
  esac
  export GATEWAY_ENROLLMENT_TOKEN="$enrollment_token" GATEWAY_PI_KEY="$pi_key"
  export GATEWAY_HUB_URL="$hub_url" GATEWAY_WORKING_DIRECTORY="$working_directory"
  export GATEWAY_CONFIGURE_PI="$configure_pi"
  # Pairing happens inside the prepare hook, against the staged tree, so a failed
  # pairing leaves the previous Gateway exactly as it was.
  pairing_hook="$hooks_dir/pair"
  cat > "$pairing_hook" <<'PAIR'
#!/bin/sh
set -eu
app="$1/app"
if [ ! -f "$app/index.js" ] || ! node -e 'process.exit(typeof require(process.argv[1]).ensureDeviceCredential === "function" ? 0 : 1)' "$app/index.js"; then
  echo 'The published Gateway does not support safe re-pairing.' >&2; exit 1
fi
printf '%s' "$GATEWAY_ENROLLMENT_TOKEN" | node "$app/setup.js" setup "$GATEWAY_HUB_URL" "$GATEWAY_WORKING_DIRECTORY"
case "$GATEWAY_CONFIGURE_PI" in
  [yY]|[yY][eE][sS])
    if [ -n "$GATEWAY_PI_KEY" ] && [ -f "$app/pi-provider.js" ]; then
      printf '%s' "$GATEWAY_PI_KEY" | node "$app/pi-provider.js" "$GATEWAY_HUB_URL" \
        || echo 'Local Pi setup failed; continuing with Gateway startup.' >&2
    fi ;;
esac
PAIR
  chmod 700 "$pairing_hook"
  pair_flag=(--pair-hook "$pairing_hook")
else
  pair_flag=()
fi

GATEWAY_NPM_CACHE="$gateway_dir/npm-cache" "${updater[@]}" fetch --hub "$hub_url" "$gateway_dir"
GATEWAY_NPM_CACHE="$gateway_dir/npm-cache" "${updater[@]}" update \
  --service-hook "$hooks_dir/service" --prepare "$hooks_dir/prepare" ${pair_flag[@]+"${pair_flag[@]}"} --expect-connected --hub "$hub_url" "$gateway_dir"

is_gateway_link() {
  [[ -L "$1" && "$(readlink "$1")" == "$gateway_dir/hub-fleet-gateway" ]]
}
global_bin="$npm_global_bin"
if is_gateway_link "$user_bin/hub-fleet-gateway" ||
   [[ ! -w "$npm_global_bin" && ! -e "$npm_global_bin/hub-fleet-gateway" && ! -L "$npm_global_bin/hub-fleet-gateway" ]]; then
  global_bin="$user_bin"
  mkdir -p "$global_bin"
fi
global_command="$global_bin/hub-fleet-gateway"
if [[ -e "$global_command" || -L "$global_command" ]]; then
  if ! is_gateway_link "$global_command"; then
    echo "Cannot install hub-fleet-gateway: $global_command already exists." >&2
    exit 1
  fi
else
  ln -s "$gateway_dir/hub-fleet-gateway" "$global_command"
fi
printf '%s\n' "$global_command" > "$gateway_dir/global-bin-path"
case ":$original_path:" in *":$global_bin:"*) ;; *) echo "Add $global_bin to PATH to run hub-fleet-gateway from a new terminal." >&2 ;; esac

node - "$gateway_dir/service-status.json" "$hub_url" "$upgrading_only" <<'NODE'
const status = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const hubs = status.connected || [];
if (process.argv[4] === '1') {
  console.log(hubs.length ? `Gateway service is running. Connected Hubs: ${hubs.join(', ')}.`
    : 'Gateway service is running; it will keep trying to connect to configured Hubs.');
} else {
  console.log(`Gateway service is running and connected to ${process.argv[3]}.`);
}
NODE
printf '\nGateway commands:\n  Help:     hub-fleet-gateway -h\n  Status:   hub-fleet-gateway status\n  Restart:  hub-fleet-gateway restart\n  Upgrade:  hub-fleet-gateway upgrade\n  Logs:     hub-fleet-gateway logs\n  Uninstall: hub-fleet-gateway uninstall\n'
