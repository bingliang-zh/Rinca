#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Golden image policy: goldens exist for x86-64 Linux only. The suite itself
# enforces the platform in mock/workspace/vitest.config.js; the linux Docker
# engine gate below (and its pinned --platform linux/amd64 images) is what
# produces the approved environment. Record/update goldens only through this
# script, never host-side.
platform=linux/amd64
visual=mock/workspace/__visual__/linux
case "${1:-}" in
  '') command=(node scripts/storybook-ai-test.mjs --native-only); export_dirs=() ;;
  --update-goldens)
    shift
    command=(node scripts/storybook-ai-test.mjs --native-only --update-goldens)
    export_dirs=(storybook-ai-goldens)
    if [[ ${1:-} == --create-missing-vis ]]; then
      shift
      command=(env VITE_VIS_CREATE=1 "${command[@]}")
      export_dirs+=(__baselines__)
    fi ;;
  --vis|--create-missing-vis|--update-vis)
    mode=$1; shift
    command=(pnpm exec vitest run --project storybook)
    export_dirs=()
    case "$mode" in
      --update-vis) command+=(--update); export_dirs=(__baselines__) ;;
      --create-missing-vis) command=(env VITE_VIS_CREATE=1 "${command[@]}"); export_dirs=(__baselines__) ;;
    esac
    command+=("$@")
    set -- ;;
  *) echo 'Usage: test:sb:ui [--update-goldens [--create-missing-vis] | {--vis|--create-missing-vis|--update-vis} [story filter]]' >&2; exit 2 ;;
esac
[[ $# == 0 ]] || { echo 'Unexpected arguments to test:sb:ui' >&2; exit 2; }

# Engine gate. Linux hosts run amd64 natively and go straight to Docker.
# On Apple Silicon the pinned image is linux/amd64, so the engine must
# actually *execute* amd64 binaries. Docker Desktop provides this through
# the Virtualization.framework Rosetta setting (Settings > General > "Use
# Rosetta for x86/amd64 emulation"), but a running VM can lose the binfmt
# registration (colima#1389 class of bugs; seen on Docker Desktop 4.103
# after its idle sleep/VM restart cycle), so the gate verifies by running
# an amd64 container instead of trusting the engine's configuration.
# A failed probe on macOS restarts the Docker Desktop engine once and
# re-probes: cold boot is what re-registers binfmt, so a dead registration
# is mechanically recoverable and the queue should not die on it.
amd64_ok() {
  docker run --rm --platform linux/amd64 alpine uname -m 2>/dev/null | grep -qx x86_64
}
if ! docker info --format '{{.OSType}}' 2>/dev/null | grep -qx linux; then
  echo 'Pixel tests require a running Linux Docker engine (start Docker Desktop).' >&2
  exit 1
fi
if [[ "$(uname -s)" == Darwin ]] && ! amd64_ok; then
  if [[ ! -d /Applications/Docker.app ]]; then
    echo 'Docker engine cannot execute linux/amd64 containers (QEMU fallback is not enough: Chromium crashes). In Docker Desktop use the Apple Virtualization Framework engine (Settings > General > Virtual Machine Type: Apple) with "Use Rosetta for x86/amd64 emulation" enabled, then restart the engine.' >&2
    exit 1
  fi
  echo '[test:sb:ui] amd64 execution probe failed; restarting the Docker Desktop engine to re-register binfmt (one attempt)...' >&2
  osascript -e 'quit app "Docker Desktop"' 2>/dev/null || true
  # pgrep right after quit can race the app tearing itself down; only
  # re-launch when nothing is left holding the VM.
  for _ in 1 2 3 4 5 6; do pgrep -x 'Docker Desktop' >/dev/null || break; sleep 2; done
  open -a Docker
  engine_up=
  for _ in $(seq 1 36); do
    if docker info >/dev/null 2>&1; then engine_up=1; break; fi
    sleep 5
  done
  [[ -n "$engine_up" ]] || {
    echo 'Docker Desktop did not come back within 180s after the gate restarted it.' >&2
    exit 1
  }
  # binfmt registration happens on engine cold boot; give it a moment.
  ok=
  for _ in 1 2 3 4 5 6; do amd64_ok && { ok=1; break; }; sleep 5; done
  [[ -n "$ok" ]] || {
    echo 'Docker engine still cannot execute linux/amd64 containers after an engine restart. Check Docker Desktop Settings > General (Virtual Machine Type: Apple, "Use Rosetta for x86/amd64 emulation") and Resource Saver (a sleeping VM loses its binfmt registration).' >&2
    exit 1
  }
  echo '[test:sb:ui] engine restarted; amd64 execution restored.' >&2
fi

mkdir -p .runtime/storybook-ui
artifacts=$(mktemp -d .runtime/storybook-ui/run.XXXXXXXX)
container=
cleanup() { if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

build_started=$SECONDS
docker build --platform "$platform" --iidfile "$artifacts/image-id" -f scripts/storybook-ui.Dockerfile .
printf '[pixel timing] Docker image build: %ss\n' "$((SECONDS - build_started))"
run_started=$SECONDS
# Smoke-test the pinned browser in the very same container and sandbox as the suite.
# On ARM, an emulator can run Node while Chromium still crashes on startup.
container=$(docker create --platform "$platform" --network none --shm-size 1g --init \
  "$(<"$artifacts/image-id")" bash -c '
    if ! node --input-type=module -e '\''
      import { chromium } from "playwright";
      const browser = await chromium.launch({ timeout: 15_000 });
      try { await browser.newPage(); } finally { await browser.close(); }
    '\''; then
      echo "Pinned Chromium failed to start. On Apple Silicon use Rosetta-based amd64 emulation or an amd64 Docker engine; see mock/workspace/README.md." >&2
      exit 1
    fi
    exec "$@"
  ' storybook-ui "${command[@]}")

status=0
docker start --attach "$container" || status=$?
printf '[pixel timing] Docker container run: %ss\n' "$((SECONDS - run_started))"
copy_started=$SECONDS
copy_artifacts() {
  local from=$1 to=$2
  mkdir -p "$to"
  docker cp "$container:$from/." "$to/"
}
copy_artifacts /storybook-artifacts "$artifacts/page" 2>/dev/null || true
copy_artifacts "/workspace/$visual/__results__" "$artifacts/vis-results" 2>/dev/null || true
copy_artifacts "/workspace/$visual/__diffs__" "$artifacts/vis-diffs" 2>/dev/null || true
printf 'Storybook artifacts: %s\n' "$artifacts"

if [[ $status == 0 ]]; then
  for directory in ${export_dirs[@]+"${export_dirs[@]}"}; do
    copy_artifacts "/workspace/$visual/$directory" "$visual/$directory"
    printf 'Exported references to %s/%s\n' "$visual" "$directory"
  done
fi
printf '[pixel timing] Docker artifact copy: %ss\n' "$((SECONDS - copy_started))"
exit "$status"
