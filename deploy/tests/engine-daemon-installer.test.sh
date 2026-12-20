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
      [[ -z ${HUB_HEADSCALE_LOGIN_URL:-} || -f "$HOME/joined-tailnet" ]] || exit 1
      printf '%s\n' "${FAKE_TAILNET:-192.168.0.1}"
    fi ;;
  openssl)
    if [[ $1 == dgst ]]; then shasum -a 256; exit; fi
    sequence=0
    if [[ -f "$HOME/openssl-sequence" ]]; then sequence=$(<"$HOME/openssl-sequence"); fi
    printf '%d\n' "$((sequence+1))" > "$HOME/openssl-sequence"
    printf '%064d\n' "$sequence" ;;
  curl)
    if [[ "$*" == *'/engine/binary?arch=arm64&token='* ]]; then
      cp "$FAKE_AGENT" "${@: -1}"
    elif [[ "$*" == *'/engine/tailnet-key'* ]]; then
      IFS= read -r auth
      [[ "$auth" == 'header = "Authorization: Bearer fixture-enrollment"' ]]
      printf '%s\n' 'fixture-short-tailnet-key' > "${@: -1}"
    elif [[ "$*" == *'/models'* ]]; then
      [[ ${FAKE_READY:-0} == 1 ]] || exit 22
      token=$(<"$HOME/.hub-engine-daemon/data-token")
      [[ "$*" == *"Authorization: Bearer $token"*"http://$FAKE_TAILNET:8192/models" ]]
      grep -q -- '--user enable --now hub-engine-daemon.service' "$HOME/systemctl.log"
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
  [[ $HUB_ENGINE_HOST == spark ]]
  echo tensorfold-glm
  exit 0
fi
if [[ $1 == probe-rebecca-control ]]; then
  [[ $HARDWARE_CONTROL_ROLE == rebecca && -w $HARDWARE_CONTROL_STRATA_CONFIG && -n $HARDWARE_CONTROL_STATE_FILE ]]
  echo 1
  exit 0
fi
[[ $1 == enroll && -f "$HOME/profile.ready" ]]
[[ $HUB_ENGINE_PUBLIC_URL == "http://$FAKE_TAILNET:8192" ]]
[[ $(<"$HUB_ENGINE_TOKEN_FILE") != $(<"$HOME/.hub-engine-daemon/control-token") ]]
[[ -n "$HUB_ENGINE_ENROLL_TOKEN" && "$HUB_ENGINE_HOST" == "${HOME##*/}" ]]
[[ "$HUB_ENGINE_DEVICE_NAME" == "$EXPECTED_DEVICE_NAME" ]]
if [[ -n ${HUB_HEADSCALE_LOGIN_URL:-} ]]; then
  [[ -f "$HOME/metrics.ready" && -f "$HUB_ENGINE_MONITOR_TOKEN_FILE" ]]
  [[ $(<"$HUB_ENGINE_TOKEN_FILE") != $(<"$HUB_ENGINE_MONITOR_TOKEN_FILE") ]]
  if [[ ${FAKE_CONTROL_READY:-0} == 1 ]]; then
    [[ -f "$HUB_ENGINE_CONTROL_TOKEN_FILE" && $(<"$HUB_ENGINE_CONTROL_TOKEN_FILE") != $(<"$HUB_ENGINE_MONITOR_TOKEN_FILE") ]]
  else
    [[ -z "$HUB_ENGINE_CONTROL_TOKEN_FILE" ]]
  fi
fi
if [[ ${FAKE_ENROLL_FAIL:-0} == 1 ]]; then exit 1; fi
printf '{"registration_token":"fixture-registration-token"}\n' > "$HUB_ENGINE_ENROLL_STATE_FILE"
touch "$HOME/registered"
SH
chmod +x "$FAKE_AGENT"
export HUB_ENGINE_HUB_URL=https://hub.example.test
export HUB_ENGINE_ENROLL_TOKEN=fixture-enrollment
export FAKE_TAILNET=100.64.0.9 FAKE_READY=1
run_without_terminal() {
  python3 -c 'import os, sys; os.setsid(); os.execvp("bash", ["bash", sys.argv[1]])' "$ROOT/server/engine/enroll.sh"
}
for profile in rebecca spark; do
  export HOME="$TMP/$profile" HUB_ENGINE_HOST="$profile"
  mkdir -p "$HOME/Services/strata"
  touch "$HOME/Services/strata/strata-nvfp4-coexist.json"
  if [[ $profile == rebecca ]]; then
    HUB_ENGINE_DEVICE_NAME= EXPECTED_DEVICE_NAME=actual-hostname run_without_terminal
  else
    HUB_ENGINE_DEVICE_NAME='Rack Spark' EXPECTED_DEVICE_NAME='Rack Spark' bash "$ROOT/server/engine/enroll.sh"
  fi
  grep -qx "HUB_ENGINE_HOST=$profile" "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  grep -qx 'HUB_ENGINE_BIND=100.64.0.9' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  if [[ $profile == spark ]]; then
    grep -qx 'HARDWARE_CONTROL_ROLE=spark-head' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  fi
  grep -q fixture-registration-token "$HOME/.hub-engine-daemon/enrollment.json"
  test -f "$HOME/registered"
  if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
  grep -q fixture-registration-token "$HOME/.hub-engine-daemon/enrollment.json"
done

# With the installer supplied on stdin, the prompt must read the controlling terminal.
for entered in '' 'Lab rack'; do
  export HOME="$TMP/interactive-${entered:+custom}/spark"
  mkdir -p "$HOME"
  log=$(printf '%s\n' spark "$entered" | HUB_ENGINE_HOST= HUB_ENGINE_DEVICE_NAME= \
    EXPECTED_DEVICE_NAME="${entered:-actual-hostname}" \
    python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
    bash -c 'bash -s < "$1"' _ "$ROOT/server/engine/enroll.sh")
  [[ "$log" == *'Device profile (rebecca or spark):'*'Device name [actual-hostname]:'* && -f "$HOME/registered" ]]
done

export HOME="$TMP/managed/spark"
mkdir -p "$HOME"
FAKE_CONTROL_READY=1 HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Managed Spark' EXPECTED_DEVICE_NAME='Managed Spark' \
  HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/engine/enroll.sh"
test -f "$HOME/joined-tailnet" && test -f "$HOME/registered"
grep -q -- 'loginctl enable-linger' "$HOME/linger.log"
[[ -z $(find "$HOME/.hub-engine-daemon" -name '.tailnet-key.*' -print) ]]

export HOME="$TMP/managed-monitor-only/spark"
mkdir -p "$HOME"
FAKE_CONTROL_READY=password FAKE_SUDO_OPTION=authenticate HUB_ENGINE_HOST=spark \
  HUB_ENGINE_DEVICE_NAME='Monitor Spark' EXPECTED_DEVICE_NAME='Monitor Spark' \
  HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/engine/enroll.sh"
test -f "$HOME/registered"
grep -qx 'HUB_ENGINE_STATIC_PROFILE=tensorfold-glm' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"

export HOME="$TMP/managed/rebecca"
mkdir -p "$HOME/Services/strata"
touch "$HOME/Services/strata/strata-nvfp4-coexist.json"
FAKE_CONTROL_READY=1 HUB_ENGINE_HOST=rebecca HUB_ENGINE_DEVICE_NAME='Managed Rebecca' EXPECTED_DEVICE_NAME='Managed Rebecca' \
  HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test bash "$ROOT/server/engine/enroll.sh"
grep -qx 'HUB_ENGINE_STATIC_PROFILE=' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
grep -qx 'HUB_ENGINE_SKIP_BREEZE_RECONCILE=1' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"

export HOME="$TMP/resume/spark"
mkdir -p "$HOME"
export HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Retained Spark' EXPECTED_DEVICE_NAME='Retained Spark'
export HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test
if FAKE_ENROLL_FAIL=1 bash "$ROOT/server/engine/enroll.sh"; then exit 1; fi
[[ -f "$HOME/.hub-engine-daemon/.onboarding-pending" && -f "$HOME/joined-tailnet" && ! -f "$HOME/registered" ]]
if HUB_ENGINE_ENROLL_TOKEN=wrong bash "$ROOT/server/engine/enroll.sh"; then exit 1; fi
if FAKE_CONTROL_URL=https://other-headscale.example.test bash "$ROOT/server/engine/enroll.sh"; then exit 1; fi
bash "$ROOT/server/engine/enroll.sh"
[[ ! -f "$HOME/.hub-engine-daemon/.onboarding-pending" && -f "$HOME/registered" ]]
[[ $(grep -c -- '--user enable --now hub-engine-daemon.service' "$HOME/systemctl.log") == 1 ]]
unset HUB_HEADSCALE_LOGIN_URL

export HOME="$TMP/already-joined/spark"
mkdir -p "$HOME"
touch "$HOME/joined-tailnet"
if HUB_ENGINE_HOST=spark HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test \
  bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ -f "$HOME/joined-tailnet" && ! -e "$HOME/.hub-engine-daemon" ]]

export HOME="$TMP/no-profile"
mkdir "$HOME"
if HUB_ENGINE_HOST= run_without_terminal >/dev/null 2>&1; then exit 1; fi
if HUB_ENGINE_HOST=unknown run_without_terminal >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/systemctl.log" ]]

export HOME="$TMP/failure" FAKE_READY=0 HUB_ENGINE_HOST=spark
mkdir "$HOME"
if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" ]]
grep -q -- '--user disable --now hub-engine-daemon.service' "$HOME/systemctl.log"

export HOME="$TMP/no-tailnet" FAKE_TAILNET=192.168.0.2
mkdir "$HOME"
if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/systemctl.log" ]]
printf 'engine-daemon installer regressions passed\n'
