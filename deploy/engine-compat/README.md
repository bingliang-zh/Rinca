# engine-compat

The engine compatibility layer. One small HTTP server in front of one native
inference engine, so `ai-proxy-hub` sees a conforming `self-host` endpoint.
Design and declared tiers: [`docs/spec/60-engine-compat.md`](../../docs/spec/60-engine-compat.md).

## Layout

| Path | Purpose |
| --- | --- |
| `compat.ts` | Profile table, the route switch, generated openapi document, Codex Responses dialect |
| `compat.test.ts` | Unit tests for the dialect and the advertisement |
| `../../server/tests/engineCompatContract.test.ts` | Hub contract test: the hub must read the declared tiers back |
| `tsconfig.json` | Builds from the repository root so the hub contract types are compiled in |
| `Dockerfile` | Two-stage build; the runtime stage has no dependencies |
| `engine-compat.compose.yml`, `engine-compat.env.example` | One permanent instance per host |
| `engine-compat.sh` | The switcher a host runs: recreate the one instance with a profile, remove legacy per-model sidecars |

## Build and run locally

```bash
server/node_modules/.bin/tsc -p deploy/engine-compat/tsconfig.json   # -> dist/deploy/engine-compat/compat.js
COMPAT_PROFILE=tensorfold-glm \
  GLM_MODEL_CONTEXT_LENGTHS='{"GLM-5.3-Flash-EXL3":1048576}' GLM_IMAGE_INPUT_MODEL_IDS='["GLM-5.3-Flash-EXL3"]' \
  node deploy/engine-compat/dist/deploy/engine-compat/compat.js
```

## Deploy on a host

```bash
docker build -f deploy/engine-compat/Dockerfile -t engine-compat:local .
cd deploy/engine-compat
cp engine-compat.env.example engine-compat.env   # set COMPAT_PROFILE for the active engine
docker compose -f engine-compat.compose.yml up -d
```

## Switching the model behind a host

Only `COMPAT_PROFILE` changes; every prefixed block stays in the env file, and
`UPSTREAM_PORT` does not change because the engines alternate on the same port.

```bash
./engine-compat.sh tensorfold-dsv41     # or: sed the profile, then compose up -d
```

`engine-compat.sh` carries the same per-profile model facts as the env file and
deletes the legacy `tfv41-openai-compat` / `tensorfold-openai-compat` sidecars,
so it is what the service managers on spark call when an engine starts:
`Services/engine-compat/engine-compat.sh` is invoked by
`tensorfold-dsv41/ops/boot/supervisor.py` and
`glm53-runtime/glm53_service.py`. Keep that copy in sync with this file, and
keep the image id in `ENGINE_COMPAT_IMAGE` pointed at the built image.

Never start a second instance for the other model: they share the listen port,
and a leftover instance is what previously sat in a restart loop.

## Spark production deployment

For the dual-Spark Vision configuration, deployment order, switch and restart
acceptance, and recovery, use the [Spark Vision runbook](SPARK-VISION-RUNBOOK.md).
The generic Compose example above is not the production Spark deployment flow.

## Post-deploy smoke

```bash
curl -fsS localhost:8888/v1/models | head -c 300     # id of the active engine + max_model_len
curl -fsS localhost:8888/openapi.json | head -c 300  # tiers of the selected profile
curl -fsS -o /dev/null -w '%{http_code}\n' localhost:8888/health   # 200
docker ps --filter publish=8888 --format '{{.Names}}'             # exactly one instance
```

Then in the hub admin screen, re-detect the self-host endpoint and confirm the
thinking levels match the profile table, including `off`.
