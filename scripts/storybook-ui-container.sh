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
    export_dirs=(__baselines__)
    if [[ ${1:-} == --create-missing-vis ]]; then
      shift
      command=(env VITE_VIS_CREATE=1 "${command[@]}")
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
# registration, so the gate verifies execution rather than trusting settings.
probe_amd64() {
  probe_output=$(docker run --rm --platform "$platform" alpine uname -m 2>&1) &&
    grep -qx x86_64 <<< "$probe_output"
}

can_restart_local_desktop() {
  [[ ${STORYBOOK_DOCKER_AUTO_RESTART:-0} == 1 && $probe_output == *'exec format error'* ]] || return 1
  [[ $(sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]] || return 1
  [[ -z ${DOCKER_HOST:-} && $(docker context show 2>/dev/null) == desktop-linux ]] || return 1
  [[ $(docker context inspect desktop-linux --format '{{.Endpoints.docker.Host}}' 2>/dev/null) == "unix://$HOME/.docker/run/docker.sock" ]] || return 1
  local running
  running=$(docker ps --quiet) && [[ -z $running ]]
}
if ! docker info --format '{{.OSType}}' 2>/dev/null | grep -qx linux; then
  echo 'Pixel tests require a running Linux Docker engine (start Docker Desktop).' >&2
  exit 1
fi
if [[ $(uname -s) == Darwin ]] && ! probe_amd64; then
  printf '[test:sb:ui] linux/amd64 execution probe failed:\n%s\n' "$probe_output" >&2
  if can_restart_local_desktop; then
    echo '[test:sb:ui] Restarting local Docker Desktop once (opt-in, no running containers).' >&2
    if docker desktop restart --timeout 180 && probe_amd64; then
      echo '[test:sb:ui] amd64 execution restored.' >&2
    else
      printf '[test:sb:ui] Could not confirm amd64 execution after restart:\n%s\n' "$probe_output" >&2
      exit 1
    fi
  else
    if [[ $probe_output == *'exec format error'* ]]; then
      echo 'On Apple Silicon, check the Apple Virtualization Framework and Rosetta settings in Docker Desktop, then restart the engine when safe.' >&2
      echo 'To allow one automatic restart of idle local Docker Desktop, set STORYBOOK_DOCKER_AUTO_RESTART=1.' >&2
    fi
    exit 1
  fi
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
  --env "STORYBOOK_RECORD_TEXT_RASTER=${STORYBOOK_RECORD_TEXT_RASTER:-0}" \
  --env "VITE_STORYBOOK_RECORD_TEXT_RASTER=${STORYBOOK_RECORD_TEXT_RASTER:-0}" \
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
