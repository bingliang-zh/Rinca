#!/usr/bin/env bash
# Validate the actual production switcher and its operator example without Docker.
set -euo pipefail
cd "$(dirname "$0")"
eval "$(sed -n '/^profile_env() {/,/^}$/p' engine-compat.sh)"
for pair in 'tensorfold-dsv41:DSV41:DeepSeek-V4.1-Flash-1017 DeepSeek-V4.1-Flash-1214' 'tensorfold-glm:GLM:GLM-5.3-Flash-EXL3'; do
  profile="${pair%%:*}"; rest="${pair#*:}"; prefix="${rest%%:*}"; models="${rest#*:}"
  read -r -a model_list <<< "$models"
  json="$(IFS=,; printf '"%s",' "${model_list[@]}")"
  json="[${json%,}]"
  expected="${prefix}_IMAGE_INPUT_MODEL_IDS=${json}"
  profile_env "$profile" | grep -Fxq "$expected"
  grep -Fxq "$expected" engine-compat.env.example
done
echo 'Spark profiles advertise image input in the switcher and example'
# Both managed profiles must reject a missing Vision flag before replacing compat.
eval "$(sed -n '/^require_vision() {/,/^}$/p' engine-compat.sh)"
docker() { printf '%s\n' "$DOCKER_ARGS"; }
for profile in tensorfold-dsv41 tensorfold-glm; do
  DOCKER_ARGS=$'serve\n--vision' require_vision "$profile"
  if DOCKER_ARGS='serve' require_vision "$profile" 2>/dev/null; then
    echo "$profile accepted a text-only engine" >&2; exit 1
  fi
done
# The Mia-AiLab DS layout passes without tfv41-r0: rank 0 carries the
# TF_DSV41_VISION_ADDR env marker.
docker() {
  case "$*" in
    *dsv41-1017-exl3-tf*) printf 'TF_DSV41_VISION_ADDR=127.0.0.1:18950\n' ;;
    *) return 1 ;;
  esac
}
require_vision tensorfold-dsv41
# ...or its dsv41-vision sidecar runs.
docker() {
  case "$*" in
    *dsv41-vision*) printf 'true\n' ;;
    *) return 1 ;;
  esac
}
require_vision tensorfold-dsv41
# And a DS engine with neither marker still fails closed.
docker() { return 1; }
if require_vision tensorfold-dsv41 2>/dev/null; then
  echo 'tensorfold-dsv41 accepted a vision-less Mia-AiLab layout' >&2; exit 1
fi
echo 'DS vision guard accepts both launchers and fails closed'
