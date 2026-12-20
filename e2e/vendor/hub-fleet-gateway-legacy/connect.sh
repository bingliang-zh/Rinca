#!/usr/bin/env bash
set -euo pipefail

# macOS/Linux Hub Gateway connector for the Go gateway (spec 63).
#
# The Gateway program is not installed file by file. A Hub publishes one manifest
# plus one gzip tar of its whole release layout, and `internal/fleetgateway/release.go`
# is that layout's inventory: the `hub-fleet-gateway` program for every supported
# platform under `bin/`, the unchanged Node Pi program files under `app/`, and the
# installer copies at the Gateway root. This script downloads that pair, verifies
# the archive digest, every member digest and the `sha256-layout-v1` revision, and
# installs the verified tree; `hub-fleet-gateway upgrade` applies every later
# release the same way. The script never carries a file list of its own: the
# manifest names the members, their sizes, their digests and the revision.
#
# Node.js stays a prerequisite because Pi is a Node application and the Gateway
# launches the unchanged Pi worker sidecar through it; the Gateway program itself
# needs no Node runtime, and there is no `node_modules` to install for it.
#
# HUB_FLEET_GATEWAY_ORIGIN_B64 is supplied by the Hub that serves this script.
# HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64 optionally embeds the one-time
# enrollment token (spec 63) so the terminal never has to echo it back.

gateway_dir="$HOME/.hub-fleet-gateway"
launchd_label='com.ai-proxy-hub.fleet-gateway'
systemd_unit='hub-fleet-gateway.service'
hub_url=''
# Set once the release is verified and installed: this platform's Gateway program
# and the PATH the user service must run with to reach Node and Pi.
gateway_program=''
service_path="$PATH"

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

# systemd unit values are quoted strings; a literal % is a specifier and must be
# doubled, and a quote would end the value.
systemd_value() {
  local escaped
  escaped="$(printf '%s' "$1" | sed 's/%/%%/g')"
  printf '"%s"' "${escaped//\"/\\\"}"
}

launchd_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${launchd_label}</string><key>ProgramArguments</key><array><string>$(xml_escape "$program")</string><string>run</string></array><key>EnvironmentVariables</key><dict><key>PATH</key><string>$(xml_escape "$service_path")</string><key>HOME</key><string>$(xml_escape "$HOME")</string></dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>StandardOutPath</key><string>$(xml_escape "$gateway_log")</string><key>StandardErrorPath</key><string>$(xml_escape "$gateway_log")</string></dict></plist>
PLIST
}

systemd_unit_file() {
  cat <<UNIT
[Unit]
Description=Hub fleet gateway
After=network-online.target

[Service]
Type=simple
Environment=$(systemd_value "PATH=${service_path}")
Environment=$(systemd_value "HOME=${HOME}")
ExecStart=$(systemd_value "${program}") run
Restart=always
RestartSec=3
StandardOutput=append:${gateway_log}
StandardError=append:${gateway_log}

[Install]
WantedBy=default.target
UNIT
}

# The Gateway runs as the current user's service: a launchd agent on macOS, a
# systemd user unit on Linux. Both start `hub-fleet-gateway run`, which holds the
# connection to every configured Hub.
service_stop() {
  case "$(uname -s)" in
    Darwin) launchctl bootout "gui/$(id -u)/$launchd_label" 2>/dev/null || true ;;
    Linux) systemctl --user disable --now "$systemd_unit" 2>/dev/null || true
           systemctl --user daemon-reload 2>/dev/null || true ;;
  esac
}

remove_service_definition() {
  rm -f "$HOME/Library/LaunchAgents/$launchd_label.plist" \
        "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$systemd_unit"
}

register_service() {
  local program_file="$1"
  program="$program_file"
  gateway_log="$gateway_dir/gateway.log"
  case "$(uname -s)" in
    Darwin)
      local agent="$HOME/Library/LaunchAgents/$launchd_label.plist"
      mkdir -p "$(dirname "$agent")"
      launchd_plist >"$agent"
      service_stop
      launchctl bootstrap "gui/$(id -u)" "$agent" >/dev/null
      launchctl kickstart "gui/$(id -u)/$launchd_label" >/dev/null ;;
    Linux)
      local unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
      local unit="$unit_dir/$systemd_unit"
      mkdir -p "$unit_dir"
      systemd_unit_file >"$unit"
      systemctl --user daemon-reload
      systemctl --user enable --now "$systemd_unit" ;;
  esac
}

restart_service() {
  case "$(uname -s)" in
    Darwin) launchctl kickstart -k "gui/$(id -u)/$launchd_label" >/dev/null 2>&1 || true ;;
    Linux) systemctl --user restart "$systemd_unit" 2>/dev/null || true ;;
  esac
}

service_running() {
  case "$(uname -s)" in
    Darwin) launchctl print "gui/$(id -u)/$launchd_label" 2>/dev/null | grep -qE '^[[:space:]]*state = running' ;;
    Linux) systemctl --user is-active --quiet "$systemd_unit" ;;
    *) return 1 ;;
  esac
}

remove_global_command() {
  [[ -f "$gateway_dir/global-bin-path" ]] || return 0
  local global_command
  IFS= read -r global_command < "$gateway_dir/global-bin-path" || true
  if [[ "$global_command" == /*/hub-fleet-gateway && -L "$global_command" ]]; then
    if [[ -w "$(dirname "$global_command")" ]]; then rm -f "$global_command"; else sudo rm -f "$global_command" < /dev/tty; fi
  fi
}

# `--uninstall` stops the Gateway, unregisters it from every Hub its credentials
# name, and deletes the Gateway directory; Pi, Pi extensions and Pi sessions stay.
if [[ "${1:-}" == '--uninstall' ]]; then
  service_stop
  remove_service_definition
  remove_global_command
  if [[ -f "$gateway_dir/credentials.json" ]] && command -v node >/dev/null; then
    node --input-type=module - "$gateway_dir/credentials.json" <<'NODE' || true
import { readFileSync } from 'node:fs';
const file = process.argv[2];
let hubs = {};
try { hubs = JSON.parse(readFileSync(file, 'utf8')).hubs ?? {}; }
catch { console.error('Could not read Gateway credentials; remote unregistration was skipped.'); process.exit(0); }
for (const [raw, pairing] of Object.entries(hubs)) {
  const token = typeof pairing?.deviceToken === 'string' ? pairing.deviceToken : '';
  try {
    if (!/^https?:\/\/[^/?#@]+$/.test(raw) || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('invalid credential');
    const response = await fetch(`${raw}/api/fleet/device/unenroll`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    console.log(`Unregistered from ${raw}.`);
  } catch { console.error(`Could not unenroll from ${raw}; continuing.`); }
}
NODE
  else
    echo 'Node.js or the Gateway credential file is unavailable; remote unregistration could not be attempted.' >&2
  fi
  if [[ ! -e "$gateway_dir" ]]; then echo 'Gateway is not installed.'; exit 0; fi
  rm -rf -- "$gateway_dir"
  echo 'Gateway directory removed; Pi and its packages were preserved.'
  exit 0
fi

# `--upgrade-fleet-gateway` is the non-interactive path: Gateway program files
# only, no Pi checks and no pairing questions. It exists for bootstrapping an
# installation onto a release it cannot apply by itself; an installed Gateway
# upgrades through `hub-fleet-gateway upgrade`.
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
command -v curl >/dev/null || { echo 'curl is required; install curl and retry.' >&2; exit 1; }
command -v tar >/dev/null || { echo 'tar is required; install tar and retry.' >&2; exit 1; }

original_path="$PATH"
npm_global_bin="$(npm prefix -g)/bin"
user_prefix="$HOME/.local"
user_bin="$user_prefix/bin"
# Keep Pi discoverable on Gateway-only updates, without shadowing an existing Pi.
case ":$PATH:" in *":$user_bin:"*) ;; *) export PATH="$PATH:$user_bin" ;; esac
# The user service has no login shell to inherit PATH from, so it gets the
# directories Node and Pi live in.
case ":$npm_global_bin:" in *":$user_bin:"*) ;; *) service_path="$PATH:$user_bin" ;; esac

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

work_dir="$(mktemp -d "$gateway_dir/.connect.XXXXXXXX")"
trap 'rm -rf -- "$work_dir"' EXIT

# One release pair: the manifest that describes the layout and the archive that
# carries it. Nothing else is fetched, so nothing outside the published layout can
# reach this device.
curl -fsSL --max-time 60 -o "$work_dir/manifest.json" "$hub_url/downloads/fleet-gateway/manifest.json" \
  || { echo "Download failed: $hub_url/downloads/fleet-gateway/manifest.json" >&2; exit 1; }
if node -e 'process.exit(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).unavailable ? 0 : 1)' "$work_dir/manifest.json"; then
  echo "This Hub publishes no Gateway release; nothing was installed." >&2
  exit 1
fi
archive_name="$(node --input-type=module - "$work_dir/manifest.json" <<'NODE'
import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (manifest.version !== 1 || manifest.algorithm !== 'sha256-layout-v1') {
  console.error(`Unsupported Gateway manifest (${manifest.algorithm} version ${manifest.version}).`);
  process.exit(1);
}
process.stdout.write(manifest.archive?.name ?? '');
NODE
)"
[[ "$archive_name" == hub-fleet-gateway.tar.gz ]] || { echo "Unexpected Gateway archive name: $archive_name" >&2; exit 1; }
archive_file="$work_dir/$archive_name"
curl -fsSL --max-time 600 -o "$archive_file" "$hub_url/downloads/fleet-gateway/$archive_name" \
  || { echo "Download failed: $hub_url/downloads/fleet-gateway/$archive_name" >&2; exit 1; }

# Verify before anything on disk changes: the archive digest and size the manifest
# publishes, then every member's digest inside it, then the whole layout digest
# against the published revision. A Hub that shipped half a layout, or a download
# that was tampered with, stops here with the previous installation untouched.
expected_archive_sha256="$(node --input-type=module - "$work_dir/manifest.json" <<'NODE'
import { readFileSync } from 'node:fs';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
process.stdout.write(manifest.archive?.sha256 ?? '');
NODE
)"
actual_archive_sha256="$(node --input-type=module - "$archive_file" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
process.stdout.write(createHash('sha256').update(readFileSync(process.argv[2])).digest('hex'));
NODE
)"
[[ -n "$expected_archive_sha256" && "$actual_archive_sha256" == "$expected_archive_sha256" ]] \
  || { echo "The Gateway archive digest does not match the manifest ($actual_archive_sha256)." >&2; exit 1; }

staged="$work_dir/staged"
mkdir -p "$staged"
tar -xzf "$archive_file" -C "$staged"
install_plan="$work_dir/install-plan"
gateway_program="$(node --input-type=module - "$work_dir/manifest.json" "$staged" "$install_plan" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [manifestFile, stagedDir, planFile] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
if (!Array.isArray(manifest.members) || manifest.members.length === 0) throw new Error('the Hub published no Gateway layout members');
const sha256 = body => createHash('sha256').update(body).digest('hex');
const rawSha256 = body => createHash('sha256').update(body).digest();
// `sha256-layout-v1`: each member feeds `tar name || ':' || raw SHA-256(content)`
// into one SHA-256, in the order the manifest publishes.
const revisionDigest = createHash('sha256');
for (const member of manifest.members) {
  let body;
  try { body = readFileSync(join(stagedDir, member.name)); }
  catch { throw new Error(`the Gateway archive is missing ${member.name}`); }
  if (body.length !== member.size) throw new Error(`${member.name} is ${body.length} bytes; the manifest says ${member.size}`);
  if (sha256(body) !== member.sha256) throw new Error(`${member.name} does not match the published digest`);
  revisionDigest.update(member.name).update(':').update(rawSha256(body));
}
const revision = revisionDigest.digest('hex');
if (manifest.revision !== revision) {
  throw new Error(`the Gateway release digests to ${revision}, not the published revision ${manifest.revision}`);
}
// Installed modes mirror `FileMode` in internal/fleetgateway/release.go: Gateway
// programs and the POSIX installer are executable, everything else is plain data.
const executable = name => name === 'hub-fleet-gateway' || name.startsWith('hub-fleet-gateway-') || name === 'connect.sh';
const targets = manifest.members.map(member => {
  const name = basename(member.name);
  return `${member.name}\t${executable(name) ? '755' : '644'}\t${join(stagedDir, member.name)}`;
}).sort();
writeFileSync(planFile, `${targets.join('\n')}\n`);
const goos = { darwin: 'darwin', linux: 'linux' }[process.platform] ?? process.platform;
const goarch = { x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch;
const program = `hub-fleet-gateway-${goos}-${goarch}`;
if (!manifest.members.some(member => basename(member.name) === program)) {
  throw new Error(`the Hub publishes no ${goos}/${goarch} Gateway program`);
}
process.stdout.write(join(stagedDir, 'bin', program));
NODE
)"
[[ -n "$gateway_program" && -x "$gateway_program" ]] || { echo 'The Gateway release does not carry a usable program for this platform.' >&2; exit 1; }
echo "Verified the Gateway release $(node --input-type=module -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).revision)' "$work_dir/manifest.json")."

# Install the verified members under the paths the manifest names: `app/` Node
# programs, `bin/` Gateway programs under their published names, installer copies at
# the root. The published member names are not cosmetic — the installed layout must
# digest to the revision the Hub published, which is what makes the Hub's
# "upgrade available" state agree with what an upgrade installs. Each member is
# written beside its destination and renamed into place, the way
# `hub-fleet-gateway upgrade` installs a release: a file being read by the running
# installer keeps its own bytes instead of being truncated under it.
while IFS=$'\t' read -r member mode source; do
  [[ -n "$member" ]] || continue
  target="$gateway_dir/$member"
  mkdir -p "$(dirname "$target")"
  cat "$source" >"$target.connect.tmp"
  chmod "$mode" "$target.connect.tmp"
  mv -f "$target.connect.tmp" "$target"
done <"$install_plan"

installed_program="$gateway_dir/bin/$(basename "$gateway_program")"
chmod 755 "$installed_program"

# The operator configuration: the working directory new Pi sessions start in.
# Enrollment owns `hubs`; this only fills in the directory, preserving everything
# the Gateway already configured (cmd/hub-fleet-gateway/config.go schema).
configure_working_directory() {
  node --input-type=module - "$gateway_dir/config.json" "$1" <<'NODE'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const [file, workingDirectory] = process.argv.slice(2);
let config = {};
try { config = JSON.parse(readFileSync(file, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`); }
if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Expected a JSON object in ${file}`);
if (config.version !== undefined && config.version !== 1) throw new Error(`Unsupported Gateway configuration version ${config.version}`);
config.version = 1;
config.defaultWorkingDirectory = workingDirectory;
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const temporary = `${file}.${process.pid}.tmp`;
try {
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
} catch (error) {
  rmSync(temporary, { force: true });
  throw error;
}
NODE
}

# `hub-fleet-gateway enroll` reads the one-time token on stdin, never as an
# argument, and stores only the device credential it redeems (spec 63). Empty
# stdin reuses a valid device credential or joins an auth-off Hub.
enroll_hub() {
  printf '%s' "$1" | "$installed_program" enroll "$hub_url"
}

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

  # Pairing happens before the service starts: a Hub this Gateway cannot enroll
  # with leaves the freshly installed files in place but never registers a service
  # that would retry a credential the Hub already refused.
  configure_working_directory "$working_directory"
  enroll_hub "$enrollment_token"
  register_service "$installed_program"
  case "$configure_pi" in
    [yY]*)
      if [[ -n "$pi_key" ]]; then
        # Local Pi provider setup is the installer's Node step: it imports the
        # models this key may use into the user's Pi configuration. A failure is
        # reported and does not undo enrollment or Gateway startup.
        printf '%s' "$pi_key" | node "$gateway_dir/app/pi-provider.js" "$hub_url" \
          || echo 'Local Pi setup failed; continuing with Gateway startup.' >&2
      fi ;;
  esac
else
  if service_running; then
    restart_service
  else
    register_service "$installed_program"
  fi
  echo "Gateway release installed; restart it with '$installed_program upgrade' next time."
fi

is_gateway_link() {
  [[ -L "$1" && "$(readlink "$1")" == "$installed_program" ]]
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
  ln -s "$installed_program" "$global_command"
fi
printf '%s\n' "$global_command" > "$gateway_dir/global-bin-path"
case ":$original_path:" in *":$global_bin:"*) ;; *) echo "Add $global_bin to PATH to run hub-fleet-gateway from a new terminal." >&2 ;; esac

# The Gateway logs the moment a Hub connection is accepted; that is the connection
# confirmation this installer reports, from the log the service itself writes.
if [[ "$upgrading_only" == 0 ]]; then
  connected=0
  for _ in $(seq 1 60); do
    if grep -q 'hub connected' "$gateway_dir/gateway.log" 2>/dev/null; then connected=1; break; fi
    service_running || { echo 'The Gateway service is not running; inspect the service log.' >&2; break; }
    sleep 1
  done
  if [[ "$connected" == 1 ]]; then
    echo "Gateway service is running and connected to ${hub_url}."
  else
    echo 'Gateway service is running; it will keep trying to connect. Inspect its log with: tail -f '"$gateway_dir"'/gateway.log' >&2
  fi
else
  echo "Gateway service is running; it will keep trying to connect to configured Hubs."
fi
service_commands() {
  case "$(uname -s)" in
    Darwin) echo "  Status:   launchctl print gui/$(id -u)/$launchd_label" ;;
    Linux) echo "  Status:   systemctl --user status $systemd_unit" ;;
  esac
  echo "  Logs:     tail -f $gateway_dir/gateway.log"
  echo "  Upgrade:  $global_command upgrade"
  echo "  Uninstall: curl -fsSL '$hub_url/connect.sh' | bash -s -- --uninstall"
}
printf '\nGateway commands:\n'
service_commands
