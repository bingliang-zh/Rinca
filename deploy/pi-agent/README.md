# @hub/pi-agent — Pi web-search agent bridge

Stateless internal HTTP-to-Pi-SDK bridge for the ai-proxy-hub browser-chat
web-search agent (spec 22). It is a private per-instance sidecar owned by the
Hub: it exposes only `GET /health` (unauthenticated, lightweight) and
`POST /turn` (authenticated by the per-instance internal bearer secret). The
browser never connects here; the Hub resolves the endpoint and credential and
sends an internal bridge request.

## What it does

- Runs the pinned `@earendil-works/pi-coding-agent` runtime in-process with
  request-scoped in-memory sessions (`SessionManager.inMemory()`). No native
  session file, no persisted Pi state, no hidden resume.
- Executes one bounded web-search agent turn over the resolved vLLM endpoint,
  guarded by the Hub-owned fail-closed `web_search` policy extension. Only
  `web_search` (provider `searxng`, workflow `none`) is allowed; built-in Pi
  tools and all other `pi-web-access` surfaces are disabled.
- Streams a single `event: agent\ndata: {...}\n\n` SSE sequence ending with
  exactly one terminal event (`response.completed` / `response.failed`).
- Enforces per-key serialization, per-principal/global active-turn limits, a
  bounded FIFO queue, short-lived `turn_id` dedupe, client abort, and a total
  turn deadline. Aborted turns emit no terminal event and always release their
  slot.
- Reports a lightweight health payload (versions, policy digest, active/queue
  counts, readiness). Never runs inference or SearXNG, and never leaks
  credentials, tokens, queries, prompts, or history.

## Environment

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `PI_AGENT_INTERNAL_TOKEN` | when the selected search provider is configured | — | Per-instance bearer secret, ≥ 32 random bytes |
| `PI_SEARCH_PROVIDER` | no | `searxng` | Search backend: `searxng` or `exa`. An unknown value fails startup. With `exa`, the bundled SearXNG supervisor does not launch its process and queries go to Exa instead |
| `PI_SEARXNG_BASE_URL` | no | — | Operator-owned SearXNG endpoint (HTTP(S), no credentials). In `searxng` mode, absent ⇒ unconfigured/unready capability |
| `EXA_API_KEY` | no | — | Exa API key. In `exa` mode, absent ⇒ unconfigured/unready capability; also read by pi-web-access's Exa provider |
| `PI_EXA_BASE_URL` | no | `https://api.exa.ai` | Exa REST endpoint override (HTTP(S), no credentials), for gateway deployments |
| `PI_AGENT_PORT` | no | `4317` | Private container listen port |
| `PI_AGENT_HOST` | no | `0.0.0.0` | Listen address; 0.0.0.0 for Compose-internal reachability, keep private to the instance network |
| `PI_AGENT_MAX_CONCURRENT_TURNS` | no | `4` | Instance active-turn cap (1..16) |
| `PI_AGENT_MAX_QUEUE` | no | `16` | Instance queue cap (0..128) |
| `PI_AGENT_REQUEST_TIMEOUT_MS` | no | `180000` | Total turn deadline (30s..10min) |
| `PI_AGENT_HARD_DEADLINE_GRACE_MS` | no | `15000` | Hard-deadline grace beyond the turn deadline (1s..5min); if the turn still never settles (hung executor/compactor/dispose), one `response.failed agent_timeout` is force-emitted, the slot is released, and the request-scoped executor/compactor is disposed (each at most once) at `deadline + grace` |
| `PI_AGENT_SEARCH_MAX_RETRIES` | no | `3` | Internal retries per search for retryable failures (0..3); 4xx, invalid config, and aborts never retry; retries share the search's 20 s deadline |

Secrets are never logged. When the selected provider is not configured
(`searxng` without `PI_SEARXNG_BASE_URL`, or `exa` without `EXA_API_KEY`) the
bridge starts in **unconfigured mode**: it stays up, answers `503` on `/health`
(`ok:false, ready:false, reason:web_search_not_configured`) and on every agent
route, so Compose never crash-loops it and the Hub reports the agent
unavailable. A URL that is present but malformed, or a weak
`PI_AGENT_INTERNAL_TOKEN` on a configured instance, still fails fast at
startup with a nonzero exit.

## Local development

```bash
pnpm install
pnpm build
pnpm test
```

There is no graphical verification; correctness is asserted by unit/integration
tests against fake executors, compactor, and SearXNG service.

## Container build

Build context must be the repository root:

```bash
docker build -f deploy/pi-agent/Dockerfile -t ai-proxy-hub-pi-agent .
```

The image: runs the bridge as PID 1 under the unprivileged `node` user, uses a
read-only root filesystem + bounded tmpfs, installs nothing at runtime
(`--frozen-lockfile` in the build stage only), exposes no host port, and serves
a lightweight `GET /health` health check. The checked-in locked-down
`pi-web-access` config is baked into the image at `/etc/pi-agent/web-search.json`.
The image entrypoint materializes it into the writable agent dir
`PI_CODING_AGENT_DIR` (default `/tmp/pi-agent`, backed by the Compose tmpfs):
the Pi SDK persists `${PI_CODING_AGENT_DIR}/auth.json` on AgentSession creation
and pi-web-access reads `${PI_CODING_AGENT_DIR}/web-search.json` from there, so
the agent dir must be writable — baking it on the read-only rootfs would make
every turn fail with `EACCES`.

Deployment (service name, container identity, no host port, restart policy,
hardening) is owned by `deploy/SPEC.md` and the Hub compose file.

## Configuration sources

- `config/pi-web-access.config.json` — shipped defense-in-depth configuration
  forcing `searchProvider: searxng` and `workflow: none` and disabling every
  content/fetch/curator surface. It is not the only provider boundary, but one
  layer; materialized by the entrypoint into the writable `PI_CODING_AGENT_DIR`.
