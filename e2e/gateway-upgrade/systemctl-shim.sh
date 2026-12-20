#!/usr/bin/env bash
# Minimal `systemctl --user` stand-in for containers without a PID 1 systemd.
#
# gateway/service-install.js writes a real unit file and drives it with the real
# systemctl verbs, and the updater decides whether an update succeeded by asking
# the service whether it is running. Rather than fake that interface, this shim
# obeys the unit file the Gateway itself produced: it reads Environment= and
# ExecStart= out of the unit and runs them, so the process the test observes is the
# process a real user session would have started.
#
# Supported: daemon-reload, enable, disable, start, restart, stop, is-active.
set -euo pipefail

if [[ "${1:-}" == --user ]]; then shift; fi
command="${1:-}"
unit=''
for argument in "${@:2}"; do
  [[ "$argument" == *.service ]] && unit="$argument"
done
# Only daemon-reload needs no unit; every verb that does must report a clear
# failure rather than silently doing nothing.
[[ -n "$unit" ]] || { [[ "$command" == daemon-reload ]] && exit 0; echo "systemctl-shim: no unit in: $*" >&2; exit 1; }
label="${unit%.service}"
state="${XDG_RUNTIME_DIR:-/tmp}/systemctl-shim/$label"

has_quiet() { local argument; for argument in "$@"; do [[ "$argument" == --quiet ]] && return 0; done; return 1; }

unit_file() { printf '%s' "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"; }

# Unit values are double-quoted by service-install.js and a literal percent is
# doubled, exactly as systemd requires. Quoting is shell quoting, so the shell
# takes it apart; a value with command substitution in it is not a Gateway unit.
parse_values() {
  local value="$1"
  [[ "$value" != *'`'* && "$value" != *'$'* ]] || { echo "systemctl-shim: unexpected unit value: $value" >&2; return 1; }
  value="${value//%%/%}"
  eval "PARG=($value)"
}

running_pid() {
  local pid
  [[ -f "$state/pid" ]] || return 1
  pid="$(cat "$state/pid" 2>/dev/null || true)"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  printf '%s' "$pid"
}

stop_service() {
  local pid
  if ! pid="$(running_pid)"; then rm -f "$state/pid"; return 0; fi
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$state/pid"
}

start_service() {
  local file line value pid log
  file="$(unit_file)"
  [[ -f "$file" ]] || { echo "systemctl-shim: $file is not installed" >&2; exit 5; }
  stop_service || true
  mkdir -p "$state"
  while IFS= read -r line; do
    parse_values "${line#Environment=}" || return 1
    value="${PARG[0]}"
    export "${value%%=*}=${value#*=}"
  done < <(grep '^Environment=' "$file" || true)
  parse_values "$(grep -m1 '^ExecStart=' "$file" | sed 's/^ExecStart=//')" || return 1
  [[ ${#PARG[@]} -ge 1 ]] || { echo "systemctl-shim: $unit has no ExecStart" >&2; exit 1; }
  log="$(grep -m1 '^StandardOutput=' "$file" | sed 's/^StandardOutput=//' || true)"
  log="${log#append:}"
  [[ "$log" == /* ]] || log="$state/output"
  setsid "${PARG[@]}" >>"$log" 2>&1 < /dev/null &
  pid=$!
  printf '%s' "$pid" > "$state/pid"
  # The Gateway writes its own service-status.json once it is connected; the shim
  # only guarantees the process it started is alive, which `is-active` re-checks.
  sleep 1
  running_pid >/dev/null
}

case "$command" in
  daemon-reload|enable|disable) exit 0 ;;
  start) running_pid >/dev/null || start_service ;;
  restart) start_service ;;
  stop) stop_service ;;
  is-active)
    running_pid >/dev/null && exit 0
    # systemctl reports "inactive" on stdout and a non-zero status, so a caller
    # that did not pass --quiet still sees the same shape of answer.
    if ! has_quiet "$@"; then echo inactive; fi
    exit 3
    ;;
  *) echo "systemctl-shim: unsupported command: $command" >&2; exit 1 ;;
esac
