#!/usr/bin/env bash
# One engine-compat instance per host. Switching engines re-creates it with a
# different profile; a second instance never runs, because both engines serve
# the same upstream port and the hub dials one listen port.
set -euo pipefail

IMAGE_ID="${ENGINE_COMPAT_IMAGE:-ai-proxy-hub/engine-compat:long-tool-names-amd64}"
LISTEN_HOST="${LISTEN_HOST:-0.0.0.0}"
UPSTREAM_HOST="${UPSTREAM_HOST:-127.0.0.1}"
NAME=engine-compat

# Model facts per profile. No defaults: the layer refuses to start without them.
profile_env() {
  case "$1" in
    tensorfold-glm)
      printf '%s\n' \
        'GLM_MODEL_CONTEXT_LENGTHS={"GLM-5.3-Flash-EXL3":1048576}' \
        'GLM_IMAGE_INPUT_MODEL_IDS=["GLM-5.3-Flash-EXL3"]' ;;
    tensorfold-qwen38)
      printf '%s\n' \
        'TFQ38_MODEL_CONTEXT_LENGTHS={"qwen3.8-flash-next":262144}' \
        'TFQ38_IMAGE_INPUT_MODEL_IDS=["qwen3.8-flash-next"]' \
        'TFQ38_MODEL_ID_REWRITES={"Qwen3.8-Flash-Next":"qwen3.8-flash-next"}' ;;
    tensorfold-dsv41)
      printf '%s\n' \
        'DSV41_MODEL_CONTEXT_LENGTHS={"DeepSeek-V4.1-Flash-1017":262144,"DeepSeek-V4.1-Flash-1214":1048576}' \
        'DSV41_IMAGE_INPUT_MODEL_IDS=["DeepSeek-V4.1-Flash-1017","DeepSeek-V4.1-Flash-1214"]' ;;
    strata)
      printf '%s\n' \
        'STRATA_MODEL_CONTEXT_LENGTHS={"qwen3.8-flash-next":262144}' \
        'STRATA_IMAGE_INPUT_MODEL_IDS=["qwen3.8-flash-next"]' \
        'STRATA_MODEL_ID_REWRITES={"qwen3.8-flash-next-nvfp4-gptq":"qwen3.8-flash-next"}' ;;
    basalt)
      printf '%s\n' \
        'BASALT_MODEL_CONTEXT_LENGTHS={"qwen3.8-flash-next":262144}' \
        'BASALT_IMAGE_INPUT_MODEL_IDS=["qwen3.8-flash-next"]' \
        'BASALT_MODEL_ID_REWRITES={"Qwen3.8-Flash-Next NVIDIA-NVFP4":"qwen3.8-flash-next"}' ;;
    *) echo "unknown profile: $1" >&2; return 2 ;;
  esac
}

# Never advertise a managed Spark model when its running rank lacks Vision.
require_vision() {
  local rank
  case "$1" in
    tensorfold-dsv41)
      # Two DS launchers share this profile. The tfv41 recipe puts --vision in
      # rank 0's command; the Mia-AiLab recipe runs vision as a separate
      # dsv41-vision sidecar and marks rank 0 (dsv41-1017-exl3-tf) with
      # TF_DSV41_VISION_ADDR instead. Either proves vision is live.
      for rank in tfv41-r0 dsv41-1017-exl3-tf; do
        if docker inspect --format '{{if .State.Running}}{{range .Config.Cmd}}{{println .}}{{end}}{{end}}' "$rank" 2>/dev/null \
            | grep -Fxq -- '--vision'; then
          return 0
        fi
        if docker inspect --format '{{if .State.Running}}{{range .Config.Env}}{{println .}}{{end}}{{end}}' "$rank" 2>/dev/null \
            | grep -q '^TF_DSV41_VISION_ADDR='; then
          return 0
        fi
      done
      if [[ "$(docker inspect -f '{{.State.Running}}' dsv41-vision 2>/dev/null)" == true ]]; then
        return 0
      fi
      echo "engine-compat: $1 requires a running rank 0 (tfv41-r0 --vision or dsv41-1017-exl3-tf with TF_DSV41_VISION_ADDR, or a running dsv41-vision sidecar)" >&2
      return 1 ;;
    tensorfold-glm) rank=glm53-flash-tf ;;
    tensorfold-qwen38) rank=qwen38-flash-next-tf ;;
    basalt) return 0 ;;
    *) return 0 ;;
  esac
  if ! docker inspect --format '{{if .State.Running}}{{range .Config.Cmd}}{{println .}}{{end}}{{end}}' "$rank" \
      | grep -Fxq -- '--vision'; then
    echo "engine-compat: $1 requires a running $rank with --vision" >&2
    return 1
  fi
}

profile="${1:-}"
[[ -n "$profile" ]] || { echo "usage: $0 <profile>" >&2; exit 2; }

# Rebecca's shared public endpoint is 8000: Strata and Basalt serve 8080 and
# TensorFold serves 8889. Spark keeps its established 8888-public/8080-upstream
# layout.
case "$profile" in
  tensorfold-qwen38)
    LISTEN_PORT="${LISTEN_PORT:-8000}"
    UPSTREAM_PORT="${UPSTREAM_PORT:-8889}"
    ;;
  strata|basalt)
    LISTEN_PORT="${LISTEN_PORT:-8000}"
    UPSTREAM_PORT="${UPSTREAM_PORT:-8080}"
    ;;
  *)
    LISTEN_PORT="${LISTEN_PORT:-8888}"
    UPSTREAM_PORT="${UPSTREAM_PORT:-8080}"
    ;;
esac

require_vision "$profile"

args=(run -d --name "$NAME" --restart unless-stopped --network host
      --read-only --cap-drop ALL --security-opt no-new-privileges
      --log-opt max-size=10m --log-opt max-file=3
      --env "COMPAT_PROFILE=$profile" --env "UPSTREAM_HOST=$UPSTREAM_HOST"
      --env "UPSTREAM_PORT=$UPSTREAM_PORT" --env "LISTEN_HOST=$LISTEN_HOST"
      --env "LISTEN_PORT=$LISTEN_PORT")
while IFS= read -r assignment; do args+=(--env "$assignment"); done < <(profile_env "$profile")

# Always recreate. A service manager calls this on every engine start, and the
# model facts below are per-profile constants, so the only ways the layer can be
# wrong about a freshly started engine are a stale container and a stale fact.
# Skipping a running instance would hide exactly the second case.

# A stale instance would hold the listen port, so always recreate.
docker stop "$NAME" >/dev/null 2>&1 || true
docker rm "$NAME" >/dev/null 2>&1 || true
docker rm -f tfv41-openai-compat tensorfold-openai-compat >/dev/null 2>&1 || true
docker "${args[@]}" "$IMAGE_ID" >/dev/null

for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 "http://127.0.0.1:$LISTEN_PORT/openapi.json" >/dev/null \
    && curl -fsS --max-time 2 "http://127.0.0.1:$LISTEN_PORT/v1/models" >/dev/null; then
    break
  fi
  sleep 1
done
if ! curl -fsS --max-time 2 "http://127.0.0.1:$LISTEN_PORT/v1/models" >/dev/null; then
  docker logs --tail 60 "$NAME" >&2
  exit 1
fi

# A declared model fact that disagrees with the engine is worse than no fact:
# the hub would plan requests against a window the engine cannot serve, and the
# failure surfaces far from its cause. Compare against what the engine itself
# reports. Ids the engine does not report are left alone, because an
# id-rewriting profile advertises a different name than the engine answers to.
if command -v python3 >/dev/null 2>&1; then
  if ! DECLARED="$(profile_env "$profile" | sed -n 's/^.*_MODEL_CONTEXT_LENGTHS=//p')" \
       python3 - "$UPSTREAM_HOST" "$UPSTREAM_PORT" <<'CHECK'
import json, os, sys, urllib.request

host, port = sys.argv[1], sys.argv[2]
declared = json.loads(os.environ["DECLARED"])
# Loopback only: a proxy in the environment must not answer for the engine.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(f"http://{host}:{port}/v1/models", timeout=5) as response:
    served = {row["id"]: row.get("max_model_len") for row in json.load(response)["data"]}
# Only a value the engine actually states can disagree. An id it reports without
# a window (older engines omit the field when it is unset) or an id it does not
# report at all (an id-rewriting profile) leave the declaration unchecked, which
# is not the same as wrong, and must not stop a working engine.
compared = {name: length for name, length in declared.items()
            if served.get(name) is not None}
mismatched = {name: (length, served[name]) for name, length in compared.items()
              if served[name] != length}
if mismatched:
    for name, (wanted, actual) in sorted(mismatched.items()):
        print(f"engine-compat: {name} declares {wanted}, engine serves {actual}", file=sys.stderr)
    raise SystemExit(1)
if len(compared) != len(declared):
    unchecked = sorted(set(declared) - set(compared))
    print(f"engine-compat: warning: window unchecked for {unchecked}; engine did not state it",
          file=sys.stderr)
CHECK
  then
    docker stop "$NAME" >/dev/null 2>&1 || true
    docker rm "$NAME" >/dev/null 2>&1 || true
    exit 1
  fi
fi

echo "engine-compat profile=$profile listening on $LISTEN_HOST:$LISTEN_PORT"
