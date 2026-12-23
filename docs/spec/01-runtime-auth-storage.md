# Runtime, Auth, and Storage Spec

## Runtime Startup

CURRENT: Trusted LAN runs without Admin setup. Authenticated Admin login
requires real Admin credentials, not just the presence of `credentials.json`.

CURRENT: Existing `credentials.json` files contain a GitHub token, Copilot plan,
setup time, admin username, password hash, and lazily migrated `sessionEpoch`.

TARGET: `server/src/setup.ts` creates or updates the Admin credentials without
requiring provider OAuth. Existing provider fields are preserved, and provider
OAuth is completed from the Admin dashboard.

TARGET: GitHub Copilot OAuth can be connected or disconnected from the Admin
dashboard. The Admin flow owns only the GitHub
token and Copilot plan fields; it preserves Admin credentials and session data.
The detailed device-flow contract lives in
`23-target-copilot-subscription-auth.md`.

TARGET: Provider-aware startup should not let one unavailable provider break
other configured providers.

TARGET: Missing Copilot credentials must not fail service startup. `copilot`
is just one provider; when its credentials are missing, the service starts with
Copilot unavailable and reports that state through provider diagnostics.
In Trusted LAN, binding or configuring any provider must work without creating
an Admin password. Provider credentials and the Trusted LAN CSRF check still apply.

CURRENT: GitHub Copilot becomes available after an administrator completes
the Admin OAuth flow. Provider availability derives from saved credentials;
there is no `.env` feature flag.

TARGET: Trusted-LAN mode must not require `credentials.json` or an API key. The
runtime creates one private synthetic DB owner only when the first request
needs it, so ComfyUI jobs, usage, native ComfyUI identity, and audit attribution
remain durable while the owner is hidden from Admin API-key listings and has no
usable raw key.

## Environment Variables

CURRENT:

| Variable | Current behavior |
| --- | --- |
| `SESSION_SECRET` | Admin session signing secret. Missing value creates ephemeral warning-only secret. |
| `GUEST_MODE` | Removed and ignored. It cannot enable unauthenticated access. |
| `DEV_PROXY` | Development-only switch enabling Vite proxying for `/app` and `/admin`. |
| `APP_VITE_URL`, `ADMIN_VITE_URL` | Development-only Vite proxy targets; defaults `5173` and `5174`. |
| `GITHUB_COPILOT_ENABLED` | Obsolete; provider availability derives from Admin-saved Copilot credentials. |
| `AI_PROXY_HUB_DATA_DIR` | Optional application data directory override; defaults to `server/data`. |
| `PUBLIC_DOMAIN` | Optional deployment hostname used by Admin preflight diagnostics. |
| `COMPOSE_PROJECT_NAME`, `CONTAINER_NAME`, `IMAGE_TAG`, `HOST_PORT`, `HOST_BIND` | Docker Compose instance identity, image selection, host port, and host bind address; these are deployment settings, not server runtime options. |
| `PI_AGENT_CONTAINER_NAME` | Deployment-only sidecar container identity. |
| `NODE_ENV`, `APP_VERSION` | Runtime/build metadata; `NODE_ENV=test` suppresses logging and `APP_VERSION` identifies OAuth clients. |
| `GUEST_MODE`, `CHAT_MODELS`, `COPILOT_MODELS_CACHE_MS`, `TRUST_PROXY`, `SSL_CERT`, `SSL_KEY`, `MULTIPART_LIMIT_MB` | Obsolete or ignored; do not configure. |

Provider endpoints and credentials, Azure Foundry/Speech and native ComfyUI
configuration, model catalogs, and service settings are UI-managed and
persisted in application data, not read from environment variables.

Remaining server and sidecar environment settings:

Breeze's Admin-managed connection and legacy `BREEZE_TTS_BASE_URL` fallback
are owned by [57-breeze-tts](57-breeze-tts.md#admin-connection-settings).

| Variable | Target behavior |
| --- | --- |
| `TRUSTED_LAN_MODE` | `1` disables caller authentication and authorization for `/app`, `/admin`, API routes, provider switches, and ComfyUI capabilities. Default `0`; never use on a public deployment. |
| `SELF_HOST_BASE_URL`, `SELF_HOST_API_KEY` | Obsolete; configure endpoints and credentials in Admin. |
| `OPENAI_CODEX_AUTH_FILE` | Obsolete; OAuth state is stored under the runtime data directory. |
| `COMFYUI_OPS_BASE_URL`, `COMFYUI_OPS_TOKEN` | Obsolete and ignored; the private Ops connection is configured in Admin Services as defined in `22-comfyui-operations-and-plugins.md`. |
| `COMFYUI_JOB_TIMEOUT_MS` | Obsolete; active ComfyUI execution timeout uses the two-hour code default. |
| `HARDWARE_MONITOR_CONFIG_FILE` | Obsolete; hardware features read the `monitor` and `control` sections of `/run/hardware-control/config.json` when present. |
| `PROVIDER_MODELS_CACHE_MS`, `UPSTREAM_TIMEOUT_MS`, `UPSTREAM_MAX_RESPONSE_BYTES` | Obsolete; ignored by the current Hub. Provider and upstream tuning use code defaults. |
| `PI_AGENT_INTERNAL_TOKEN` | Per-instance bearer secret shared only by the Hub and Pi bridge. Required for the agent capability, at least 32 random bytes, and never returned or logged. Production and Preview use different values. |
| `PI_SEARXNG_BASE_URL` | Fixed operator-owned SearXNG endpoint used by the Pi bridge. Required for the agent capability; model/user input cannot override it. |
| `PI_AGENT_PORT`, `PI_AGENT_HOST`, `PI_AGENT_MAX_CONCURRENT_TURNS`, `PI_AGENT_MAX_QUEUE`, `PI_AGENT_REQUEST_TIMEOUT_MS`, `PI_AGENT_HARD_DEADLINE_GRACE_MS`, `PI_AGENT_SEARCH_MAX_RETRIES` | Obsolete and ignored; the Pi sidecar uses code-defined defaults. |

Provider endpoints, credentials, and service configuration belong in Admin,
not `.env`. Runtime tuning values use code defaults.

TARGET: Pi variables are operational configuration for the required agent
capability; the behavior and safe fixed tool limits are owned by
`22-target-web-search-adapter.md`. Missing or malformed required values must
leave the Hub's ordinary routes running but make the agent capability fail
closed and fail preflight. It must not silently use a public default search
provider, install packages, generate an ephemeral production secret, or fall
back to another agent runtime.

TARGET: Remove `GUEST_MODE` from runtime checks, environment examples,
deployment documentation, health payloads, frontend state, tests, and internal
naming. It has no compatibility behavior. A stale `GUEST_MODE=1` environment
entry does not disable authentication. Only `TRUSTED_LAN_MODE=1` can select the
trusted-LAN access mode.

## Data Files

CURRENT: Runtime storage is split across setup credentials, JSON API keys, and a
SQLite usage/session database.

TARGET: Structured API-key, provider-permission, request-log, and session
storage is owned by `02-storage-db-schema.md`. This section only describes auth
semantics that use that storage.

TARGET: Per-key provider switches preserve the existing global `enabled` kill
switch. Provider switches are stored as DB rows, not JSON fields.

## API-Key Auth

Agent artifact downloads use this existing API-key boundary. The authenticated
website-preview shell and narrowly scoped browser-content capability are owned
by [Agent structured results](55-agent-workspace.md#structured-results-and-live-website-previews);
they do not introduce a new account/login system or expose the user's key to
generated pages.

CURRENT: Raw API keys are generated as `cpx_` plus random hex and displayed
once. Stored keys keep SHA-256 hash and prefix only.

CURRENT: `verifyKey(raw)` scans all stored hashes using constant-time compare.
It returns a key only when the hash matches and `enabled` is true. Disabled keys
are indistinguishable from invalid keys to callers.

TARGET: `enabled: false` continues to reject all requests. `enabled: true`
allows authentication to succeed, then provider authorization applies.

TARGET: Disabled global keys return `403 key_disabled`. Missing, malformed, or
unknown keys remain authentication failures.

## Extra Provider Authorization

TARGET: Extra provider identities are defined once in the Extra provider
registry: Azure / Foundry, Azure AI Speech, Breeze TTS, and ComfyUI. SearXNG
is not a provider. Admin exposes an independent per-key access switch for each;
new and existing keys default to allowed if no explicit permission exists.
The key enabled switch remains the global gate. Every associated generation,
synthesis, ComfyUI HTTP, session, native and agent WebSocket route rechecks its
provider permission; discovery omits inaccessible capabilities. ComfyUI model
and plugin permissions additionally require ComfyUI provider access. Access
changes must take effect for existing native sessions and subsequent WebSocket
actions. Trusted-LAN mode bypasses these checks exactly as it does today.
Azure LLM and Azure / Foundry Extra access are distinct permissions even though
they share connection configuration.

In explicit Trusted-LAN mode, a request without an API-key header retains
the existing fully capable internal LAN identity. A supplied Bearer or
route-supported `x-api-key` opts into normal key validation, owner attribution
and provider permissions; invalid/disabled explicit credentials must not fall
back to anonymous LAN privilege. This is essential for isolated Agent owners
and disposable preflight keys. The browser's token-free LAN entry is unchanged.

All user-App HTTP clients must omit `Authorization` when their API-key value is
empty, including Agent model discovery, Agent turns, native Chat protocols,
pricing and usage. An empty `Bearer` header is an explicitly malformed credential,
not token-free LAN access, and must remain rejected by the server. Nonempty keys
retain normal validation; the browser must not replace or silently drop them.

## Admin Sessions

CURRENT: Admin auth uses `express-session` backed by SQLite. The cookie is
scoped to `/admin`, `httpOnly`, `sameSite: strict`, and `secure` when HTTPS is
detected through Express's trusted first-proxy hop.

CURRENT: Admin login uses server-rendered `/admin/login`, CSRF double-submit
token stored in the server-side session, scrypt password hashes, legacy SHA-256
upgrade on successful login, session ID regeneration, optional 30-day rolling
remember-me, and `sessionEpoch` for "sign out everywhere".

TARGET: `/admin/api/providers` uses this same admin-session authentication and
must not accept API-key auth.

TARGET: When trusted-LAN mode is active, Admin session checks are bypassed,
`/admin/login` redirects to `/admin/`, and the public health payload reports
`accessMode: "trusted-lan"`; the `guestMode` health field is deleted.
State-changing Admin fetches still obtain and send the trusted-LAN CSRF
sentinel so a third-party web origin cannot submit
mutations through an operator's browser. In normal mode all existing session,
CSRF, API-key, provider, and ComfyUI capability requirements remain unchanged.

## Auth Matrix

CURRENT and TARGET, except noted:

| Route | Auth |
| --- | --- |
| `OPTIONS /api/*` | Public CORS preflight. |
| `/`, `/app`, `/app/*` | Public web entry/static. |
| `/health` | Public health. |
| `/admin/login` | Public login entry; POST requires CSRF. In trusted-LAN mode redirects to `/admin/`. |
| `/admin`, `/admin/*` except `/admin/login` | Admin session; bypassed only with explicit trusted-LAN mode. |
| `/admin/api/providers/copilot/login` | Admin session; POST/DELETE also require CSRF. |
| `/admin/api/*` | Admin session; state changes require CSRF. |
| `GET /api/config` | CURRENT public legacy UI config. TARGET deleted after frontend migration. |
| `GET /api/{image,tts,comfyui}/config` | Bearer API key; trusted-LAN mode omits it and receives all capabilities. Catalog-specific configuration only. |
| `GET /api/v1/models` | Bearer API key; trusted-LAN mode omits it and receives all providers. |
| `POST /api/v1/messages` | Bearer API key or `x-api-key`. |
| `POST /api/{provider}/v1/messages` | Bearer API key or `x-api-key`; selected provider permission applies. |
| `POST /api/v1/chat/completions` | Bearer API key. |
| `POST /api/{provider}/v1/chat/completions` | Bearer API key; selected provider permission applies. |
| `POST /api/v1/responses` | Bearer API key. |
| `POST /api/{provider}/v1/responses` | Bearer API key; selected provider permission applies. |
| `GET /api/agent/models` | TARGET Bearer API key; returns only browser-agent models whose `self-host` provider the caller may use. Trusted-LAN mode uses the private internal owner. |
| `POST /api/agent/chat` | TARGET Bearer API key; selected `self-host` provider/model permission applies. Trusted-LAN mode uses the private internal owner. Pi behavior is owned by `22-target-web-search-adapter.md`. |
| `POST /api/v1/images/*` | CURRENT legacy image API. TARGET replaced by `/api/image/*`. |
| `POST /api/image/*` | TARGET Bearer API key; media permission applies when configured. |
| `GET /api/comfyui/models`, `POST /api/comfyui/models/download`, `GET /api/comfyui/models/downloads`, `GET /api/comfyui/models/download/:jobId`, `POST /api/comfyui/models/delete` | TARGET Bearer API key; shared model store actions gated by `comfyui.models.manage`. |
| `POST /api/comfyui/native/session` | TARGET Bearer API key; issues a short-lived ComfyUI native workspace capability. |
| `POST /api/comfyui/plugins/actions` | TARGET Bearer API key; delegated Manager actions gated by `comfyui.plugins.manage`. |
| `/comfyui/*`, `/comfyui/ws` | TARGET short-lived Hub-issued ComfyUI capability cookie; the Hub injects the mapped trusted `comfy-user`. |
| `/api/usage/*` | Bearer API key scoped to the authenticated key; trusted-LAN mode uses the private internal owner. |

```mermaid
flowchart TD
  R["Incoming request"] --> P{"Public exception?"}
  P -- "health, web entry, static, preflight" --> O["Serve without user/admin auth"]
  P -- "no" --> A{"Admin surface?"}

  A -- "/admin/* or /admin/api/*" --> S["Admin session auth"]
  S --> C{"State-changing admin API?"}
  C -- "yes" --> T["Require CSRF"]
  C -- "no" --> H["Serve admin route"]
  T --> H

  A -- "/api/* user surface" --> K["API-key auth"]
  K --> G{"Global key enabled?"}
  G -- "no" --> D["403 key_disabled"]
  G -- "yes" --> V{"Provider or media permission needed?"}
  V -- "yes" --> Q["Apply key-scoped switch"]
  V -- "no" --> U["Serve proxy-owned resource"]
  Q --> E["Resolve, forward, or reject"]
```

TARGET: The user app must not fetch concrete API config without auth. Target
behavior replaces `/api/config` with authenticated `/api/v1/models` for LLM
model discovery and authenticated catalog configuration endpoints for non-LLM media.

TARGET: In trusted-LAN mode the same endpoints remain the source of truth, but
the server attaches the private trusted-LAN identity, ignores caller-supplied
API keys for identity/capability selection, and the browser app uses
`/health` to skip its API-key login screen.

## CORS and Rate Limits

CURRENT: `/api/*` receives wildcard CORS for `GET`, `POST`, and `OPTIONS`, with
allowed headers `Authorization`, `Content-Type`, and `x-api-key`.

CURRENT: Text routes use `messagesLimiter`: 120 requests/minute keyed by API key
prefix or IP fallback. Image routes use `imagesLimiter`: 10 requests/minute.

TARGET: Guest traffic is always keyed by source IP, even when a caller sends a
made-up Authorization header, so unauthenticated mode cannot rotate fake keys
to obtain fresh limiter buckets.

TARGET: Provider-scoped LLM routes should use the same text route limiter as
their unscoped counterparts.
