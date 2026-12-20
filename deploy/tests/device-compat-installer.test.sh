#!/usr/bin/env bash
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/bin"
export PATH="$TMP/bin:$PATH"

cat >"$TMP/bin/fake" <<'SH'
#!/usr/bin/env bash
set -eu
case "${0##*/}" in
  uname) if [[ $1 == -s ]]; then echo Linux; else echo aarch64; fi ;;
  hostname) echo actual-hostname ;;
  systemctl)
    printf '%s\n' "$*" >> "$HOME/systemctl.log"
    if [[ ($1 == show || $1 == --user && $2 == show) && ${FAKE_CONTROL_READY:-0} != 0 ]]; then echo loaded; fi ;;
  docker) [[ $* == 'inspect --type container --format {{.State.Status}} comfyui' ]] ;;
  timeout) shift; "$@" ;;
  loginctl) echo no ;;
  journalctl|sleep) : ;;
  sudo)
    if [[ ${2:-} == tailscale && ${3:-} == up ]]; then
      [[ "$*" == *'--login-server=https://headscale.example.test'* ]]
      for arg; do
        if [[ $arg == --auth-key=file:* ]]; then [[ $(<"${arg#--auth-key=file:}") == fixture-short-tailnet-key ]]; fi
      done
      touch "$HOME/joined-tailnet"
    elif [[ ${2:-} == tailscale && ${3:-} == logout ]]; then
      rm -f "$HOME/joined-tailnet"
    elif [[ ${2:-} == loginctl ]]; then
      printf '%s\n' "$*" >> "$HOME/linger.log"
    elif [[ ${2:-} == -k && ${3:-} == -ll ]]; then
      printf 'Sudoers entry: fixture\n    RunAsUsers: root\n    Options: %s\n' "${FAKE_SUDO_OPTION:-!authenticate}"
    fi ;;
  tailscale)
    if [[ $1 == status ]]; then
      if [[ -f "$HOME/joined-tailnet" ]]; then echo '{"BackendState":"Running"}'
      else echo '{"BackendState":"NeedsLogin"}'; fi
    elif [[ $1 == debug && $2 == prefs ]]; then
      printf '{\n  "ControlURL": "%s",\n  "Other": false\n}\n' "${FAKE_CONTROL_URL:-https://headscale.example.test}"
    else
      [[ -z ${DEVICE_COMPAT_HEADSCALE_LOGIN_URL:-} || -f "$HOME/joined-tailnet" ]] || exit 1
      printf '%s\n' "${FAKE_TAILNET:-192.168.0.1}"
    fi ;;
  openssl)
    if [[ $1 == dgst ]]; then shasum -a 256; exit; fi
    sequence=0
    if [[ -f "$HOME/openssl-sequence" ]]; then sequence=$(<"$HOME/openssl-sequence"); fi
    printf '%d\n' "$((sequence+1))" > "$HOME/openssl-sequence"
    printf '%064d\n' "$sequence" ;;
  curl)
    if [[ "$*" == *'/device-compat/binary?arch=arm64&token='* ]]; then
      cp "$FAKE_AGENT" "${@: -1}"
    elif [[ "$*" == *'/device-compat/tailnet-key'* ]]; then
      IFS= read -r auth
      [[ "$auth" == 'header = "Authorization: Bearer fixture-enrollment"' ]]
      printf '%s\n' 'fixture-short-tailnet-key' > "${@: -1}"
    elif [[ "$*" == *'/models'* ]]; then
      [[ ${FAKE_READY:-0} == 1 ]] || exit 22
      token=$(<"$HOME/.device-compat/data-token")
      [[ "$*" == *"Authorization: Bearer $token"*"http://$FAKE_TAILNET:8192/models" ]]
      grep -q -- '--user enable --now device-compat.service' "$HOME/systemctl.log"
      touch "$HOME/profile.ready"
    elif [[ "$*" == *'/metrics'* ]]; then
      [[ -f "$HOME/profile.ready" ]]
      touch "$HOME/metrics.ready"
    else
      exit 1
    fi ;;
esac
SH
chmod +x "$TMP/bin/fake"
for cmd in uname hostname systemctl loginctl journalctl sleep sudo tailscale openssl curl docker timeout; do ln -s fake "$TMP/bin/$cmd"; done
export FAKE_AGENT="$TMP/agent"
cat >"$FAKE_AGENT" <<'SH'
#!/usr/bin/env bash
set -eu
if [[ $1 == discover ]]; then
  [[ $DEVICE_COMPAT_HOST == spark ]]
  echo tensorfold-glm
  exit 0
fi
if [[ $1 == probe-rebecca-control ]]; then
  [[ $HARDWARE_CONTROL_ROLE == rebecca && -w $HARDWARE_CONTROL_STRATA_CONFIG && -n $HARDWARE_CONTROL_STATE_FILE ]]
  echo 1
  exit 0
fi
[[ $1 == enroll && -f "$HOME/profile.ready" ]]
[[ $DEVICE_COMPAT_PUBLIC_URL == "http://$FAKE_TAILNET:8192" ]]
[[ $(<"$DEVICE_COMPAT_TOKEN_FILE") != $(<"$HOME/.device-compat/control-token") ]]
[[ -n "$DEVICE_COMPAT_ENROLL_TOKEN" && "$DEVICE_COMPAT_HOST" == "${HOME##*/}" ]]
[[ "$DEVICE_COMPAT_DEVICE_NAME" == "$EXPECTED_DEVICE_NAME" ]]
if [[ -n ${DEVICE_COMPAT_HEADSCALE_LOGIN_URL:-} ]]; then
  [[ -f "$HOME/metrics.ready" && -f "$DEVICE_COMPAT_MONITOR_TOKEN_FILE" ]]
  [[ $(<"$DEVICE_COMPAT_TOKEN_FILE") != $(<"$DEVICE_COMPAT_MONITOR_TOKEN_FILE") ]]
  if [[ ${FAKE_CONTROL_READY:-0} == 1 ]]; then
    [[ -f "$DEVICE_COMPAT_CONTROL_TOKEN_FILE" && $(<"$DEVICE_COMPAT_CONTROL_TOKEN_FILE") != $(<"$DEVICE_COMPAT_MONITOR_TOKEN_FILE") ]]
  else
    [[ -z "$DEVICE_COMPAT_CONTROL_TOKEN_FILE" ]]
  fi
fi
if [[ ${FAKE_ENROLL_FAIL:-0} == 1 ]]; then exit 1; fi
printf '{"registration_token":"fixture-registration-token"}\n' > "$DEVICE_COMPAT_ENROLL_STATE_FILE"
touch "$HOME/registered"
SH
chmod +x "$FAKE_AGENT"
export DEVICE_COMPAT_HUB_URL=https://hub.example.test
export DEVICE_COMPAT_ENROLL_TOKEN=fixture-enrollment
export FAKE_TAILNET=100.64.0.9 FAKE_READY=1
run_without_terminal() {
  python3 -c 'import os, sys; os.setsid(); os.execvp("bash", ["bash", sys.argv[1]])' "$ROOT/server/compat/enroll.sh"
}
for profile in rebecca spark; do
  export HOME="$TMP/$profile" DEVICE_COMPAT_HOST="$profile"
  mkdir -p "$HOME/Services/strata"
  touch "$HOME/Services/strata/strata-nvfp4-coexist.json"
  if [[ $profile == rebecca ]]; then
    DEVICE_COMPAT_DEVICE_NAME= EXPECTED_DEVICE_NAME=actual-hostname run_without_terminal
  else
    DEVICE_COMPAT_DEVICE_NAME='Rack Spark' EXPECTED_DEVICE_NAME='Rack Spark' bash "$ROOT/server/compat/enroll.sh"
  fi
  grep -qx "DEVICE_COMPAT_HOST=$profile" "$HOME/.device-compat/device-compat.env"
  grep -qx 'DEVICE_COMPAT_BIND=100.64.0.9' "$HOME/.device-compat/device-compat.env"
  if [[ $profile == spark ]]; then
    grep -qx 'HARDWARE_CONTROL_ROLE=spark-head' "$HOME/.device-compat/device-compat.env"
  fi
  grep -q fixture-registration-token "$HOME/.device-compat/enrollment.json"
  test -f "$HOME/registered"
  if bash "$ROOT/server/compat/enroll.sh" >/dev/null 2>&1; then exit 1; fi
  grep -q fixture-registration-token "$HOME/.device-compat/enrollment.json"
done

# With the installer supplied on stdin, the prompt must read the controlling terminal.
for entered in '' 'Lab rack'; do
  export HOME="$TMP/interactive-${entered:+custom}/spark"
  mkdir -p "$HOME"
  log=$(printf '%s\n' spark "$entered" | DEVICE_COMPAT_HOST= DEVICE_COMPAT_DEVICE_NAME= \
    EXPECTED_DEVICE_NAME="${entered:-actual-hostname}" \
    python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
    bash -c 'bash -s < "$1"' _ "$ROOT/server/compat/enroll.sh")
  [[ "$log" == *'Device profile (rebecca or spark):'*'Device name [actual-hostname]:'* && -f "$HOME/registered" ]]
done

export HOME="$TMP/managed/spark"
mkdir -p "$HOME"
FAKE_CONTROL_READY=1 DEVICE_COMPAT_HOST=spark DEVICE_COMPAT_DEVICE_NAME='Managed Spark' EXPECTED_DEVICE_NAME='Managed Spark' \
  DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/compat/enroll.sh"
test -f "$HOME/joined-tailnet" && test -f "$HOME/registered"
grep -q -- 'loginctl enable-linger' "$HOME/linger.log"
[[ -z $(find "$HOME/.device-compat" -name '.tailnet-key.*' -print) ]]

export HOME="$TMP/managed-monitor-only/spark"
mkdir -p "$HOME"
FAKE_CONTROL_READY=password FAKE_SUDO_OPTION=authenticate DEVICE_COMPAT_HOST=spark \
  DEVICE_COMPAT_DEVICE_NAME='Monitor Spark' EXPECTED_DEVICE_NAME='Monitor Spark' \
  DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/compat/enroll.sh"
test -f "$HOME/registered"
grep -qx 'DEVICE_COMPAT_STATIC_PROFILE=tensorfold-glm' "$HOME/.device-compat/device-compat.env"

export HOME="$TMP/managed/rebecca"
mkdir -p "$HOME/Services/strata"
touch "$HOME/Services/strata/strata-nvfp4-coexist.json"
FAKE_CONTROL_READY=1 DEVICE_COMPAT_HOST=rebecca DEVICE_COMPAT_DEVICE_NAME='Managed Rebecca' EXPECTED_DEVICE_NAME='Managed Rebecca' \
  DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/compat/enroll.sh"
grep -qx 'DEVICE_COMPAT_STATIC_PROFILE=' "$HOME/.device-compat/device-compat.env"
grep -qx 'DEVICE_COMPAT_SKIP_BREEZE_RECONCILE=1' "$HOME/.device-compat/device-compat.env"

export HOME="$TMP/resume/spark"
mkdir -p "$HOME"
export DEVICE_COMPAT_HOST=spark DEVICE_COMPAT_DEVICE_NAME='Retained Spark' EXPECTED_DEVICE_NAME='Retained Spark'
export DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test
if FAKE_ENROLL_FAIL=1 bash "$ROOT/server/compat/enroll.sh"; then exit 1; fi
[[ -f "$HOME/.device-compat/.onboarding-pending" && -f "$HOME/joined-tailnet" && ! -f "$HOME/registered" ]]
if DEVICE_COMPAT_ENROLL_TOKEN=wrong bash "$ROOT/server/compat/enroll.sh"; then exit 1; fi
if FAKE_CONTROL_URL=https://other-headscale.example.test bash "$ROOT/server/compat/enroll.sh"; then exit 1; fi
bash "$ROOT/server/compat/enroll.sh"
[[ ! -f "$HOME/.device-compat/.onboarding-pending" && -f "$HOME/registered" ]]
[[ $(grep -c -- '--user enable --now device-compat.service' "$HOME/systemctl.log") == 1 ]]
unset DEVICE_COMPAT_HEADSCALE_LOGIN_URL

export HOME="$TMP/already-joined/spark"
mkdir -p "$HOME"
touch "$HOME/joined-tailnet"
if DEVICE_COMPAT_HOST=spark DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test \
  bash "$ROOT/server/compat/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ -f "$HOME/joined-tailnet" && ! -e "$HOME/.device-compat" ]]

export HOME="$TMP/no-profile"
mkdir "$HOME"
if DEVICE_COMPAT_HOST= run_without_terminal >/dev/null 2>&1; then exit 1; fi
if DEVICE_COMPAT_HOST=unknown run_without_terminal >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.device-compat" && ! -e "$HOME/systemctl.log" ]]

export HOME="$TMP/failure" FAKE_READY=0 DEVICE_COMPAT_HOST=spark
mkdir "$HOME"
if bash "$ROOT/server/compat/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.device-compat" ]]
grep -q -- '--user disable --now device-compat.service' "$HOME/systemctl.log"

export HOME="$TMP/no-tailnet" FAKE_TAILNET=192.168.0.2
mkdir "$HOME"
if bash "$ROOT/server/compat/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.device-compat" && ! -e "$HOME/systemctl.log" ]]
printf 'device-compat installer regressions passed\n'
