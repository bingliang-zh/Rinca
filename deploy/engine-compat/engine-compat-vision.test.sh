#!/usr/bin/env bash
# Validate the actual production switcher and its operator example without Docker.
set -euo pipefail
cd "$(dirname "$0")"
eval "$(sed -n '/^profile_env() {/,/^}$/p' engine-compat.sh)"
for pair in 'tensorfold-dsv41:DSV41:DeepSeek-V4.1-Flash-1017' 'tensorfold-glm:GLM:GLM-5.3-Flash-EXL3'; do
  IFS=: read -r profile prefix model <<< "$pair"
  expected="${prefix}_IMAGE_INPUT_MODEL_IDS=[\"${model}\"]"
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
