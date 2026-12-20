# TDD Plan

## Development Rule

TARGET: This repo uses spec-driven development plus TDD for behavioral changes:

1. Update the relevant spec first.
2. Review and resolve all open spec review markers.
3. Wait for explicit approval before implementation.
4. Write failing tests for the approved behavior.
5. Implement the smallest change that turns tests green.
6. Refactor only after tests pass.
7. Run focused tests plus build verification.

No implementation should start from this multi-provider spec until review is
approved.

## Required Red Tests

### Trusted-LAN Mode

- `TRUSTED_LAN_MODE` defaults off and missing API keys remain rejected in
  normal mode.
- With `TRUSTED_LAN_MODE=1`, `/health` reports
  `accessMode: "trusted-lan"`, concrete API routes accept no credential, the
  Admin API accepts no session, and state mutations retain the trusted-LAN CSRF
  sentinel.
- Trusted-LAN mode does not require `credentials.json`; `/admin/login`
  redirects to the Admin SPA; provider switches and ComfyUI capability lookups are
  bypassed.
- `GUEST_MODE` is absent from runtime/config/UI contracts; a stale
  `GUEST_MODE=1` value does not bypass authentication.
- The internal trusted-LAN DB owner is hidden from API-key listings and
  supports ComfyUI foreign-key persistence and audit attribution.
- Trusted-LAN limiter buckets use source IP rather than arbitrary Authorization
  header values.

### Auth and Provider Switches

- Legacy API keys migrate to include provider switches and preserve global
  `enabled`.
- Missing provider permission rows on a valid key are treated as enabled.
- `updateKey` can update provider switches and rejects unknown provider ids.
- Disabled global keys retain the approved current/target error behavior.
- Disabled provider requests return `403 provider_disabled`.
- API Key Settings loads, grants, revokes, cancels, and persists
  `comfyui.plugins.manage` independently of global-key and provider switches.
- Enabling the plugin capability requires warning acknowledgement; disabling it
  does not, and trusted-LAN mode renders the per-key switch disabled.

### `/api/{image,tts,comfyui}/config` and Frontend Discovery

- `/api/config` is removed after frontend migration.
- Web/app chat model discovery uses `/api/v1/models`.
- `/api/{image,tts,comfyui}/config` requires `Authorization: Bearer <key>`.
- Rejects missing/invalid keys.
- Does not accept `x-api-key`.
- Does not return LLM `chat.models`, `chat.defaultModel`, or
  `chat.modelEndpoints`.
- Returns non-LLM extra/media config such as image models/defaults.
- Uses private/no-store cache headers according to approved decision.
- Frontend `/api/v1/models` and `/api/{image,tts,comfyui}/config` caches are key-scoped or cleared
  on token change.
- ComfyUI discovery appears only under authenticated `/api/{image,tts,comfyui}/config` when
  ComfyUI is configured in Admin and never leaks the upstream URL.
- ComfyUI prompt/history/view routes require Bearer auth, reject invalid prompt ids
  or missing view filenames, use fixed upstream paths, and preserve native
  response content types.

### `/api/v1/models`

- Requires Bearer API key.
- Returns merged catalog with `provider` on every provider-backed row.
- Returns `supported_endpoints` entries with `path` and `protocol` so clients
  know which public endpoint can call each model and which schema to use.
- Filters by provider switches.
- Excludes image models.
- Returns partial success with no warning when one provider catalog fails.
- Allows duplicate ids when providers differ.
- Does not use env fallback for vLLM model id/name/context.
- Preserves safe provider capability metadata, including provider-defined
  `capabilities.supports.reasoning_effort`.

### Resolver

- Unscoped route chooses the first usable provider by the global provider
  priority constant defined in the provider routing spec.
- Unscoped route is URL syntax sugar: after provider resolution, it executes
  through the same provider-scoped code path used by `/api/{provider}/v1/...`.
- Provider-scoped `/api/{provider}/v1/...` route selects the URL provider and
  never falls back to another provider.
- Disabled-only provider match returns `provider_disabled`.
- Unknown or endpoint-incompatible model returns `model_not_allowed`.
- Multiple enabled providers with the same unprefixed id route to `copilot`
  when both support the endpoint.
- If `copilot` is disabled for the key and `self-host` is enabled, the
  unscoped route selects `self-host`.
- Unknown provider in provider-scoped URL returns the approved provider error.

### Copilot Provider

- Existing Copilot `/models` discovery still works.
- Existing native `/messages`, `/chat/completions`, and `/responses` behavior
  remains compatible.
- Legacy non-Claude `/messages` protocol translation is removed; models that
  only support `/chat/completions` or `/responses` return `model_not_allowed`
  on `/messages`.
- Copilot provider failures do not prevent available `self-host` models
  from being listed.
- Legacy model aliasing is removed; clients use exact ids from `/api/v1/models`.

### `self-host` Provider

- Catalog fetches `${SELF_HOST_BASE_URL}/models`.
- Valid rows require id and approved context metadata.
- Empty base URL means provider absent.
- Configured but unavailable provider is skipped from public `/models`.
- Explicit unavailable provider requests return `502 provider_unavailable`.
- Chat-Completions goes to `${SELF_HOST_BASE_URL}/chat/completions`.
- Responses goes to `${SELF_HOST_BASE_URL}/responses`.
- Messages route only advertises and routes when native server route support is
  discovered.
- vLLM `/models` rows without reasoning metadata can be enriched with
  `self-host` vLLM reasoning capabilities according to
  `20-target-self-host-vllm.md`.
- Mocked vLLM OpenAPI schemas that expose Responses `reasoning.effort` cause
  `self-host` catalog rows to advertise the approved reasoning efforts.
- Tests use mocked vLLM responses, not a real vLLM server.

### Codex Subscription Provider

- `openai-codex` is configured by Admin device-code OAuth, refreshes the
  ChatGPT subscription token safely, and never exposes the credential to API
  callers.
- `openai-codex` discovers its authenticated model catalog from the native
  Codex `/models` endpoint without a hub-maintained model allowlist.
- `openai-codex` forwards native `/responses` and exposes Chat Completions
  through a structural compatibility bridge. Unknown Chat fields are preserved
  for upstream validation instead of being rejected or silently dropped.
  Anthropic Messages is not synthesized.
- Native Codex Responses contract tests cover stateless storage, string input,
  encrypted reasoning inclusion, upstream-only forced streaming, downstream
  non-stream aggregation, terminal SSE output reconstruction, split CRLF frame
  boundaries, `error` followed by `response.failed`, model-declared
  Responses-Lite behavior, and transparent preservation of unknown fields.
- Codex model discovery tests cover explicit, dynamically resolved, cached, and
  fallback semantic client versions. These tests are adapted into local
  fixtures from `EvanZhouDev/openai-oauth`; that package is not installed.
- Provider priority is `copilot`, `self-host`, `openai-codex` and is covered by
  resolver tests.
- Self-host endpoints use the OpenAI-compatible discovery contract and are
  configured from the managed endpoint list.

### Transparent Provider Forwarding

- Native Claude Messages, OpenAI-compatible, Codex Responses, and self-host
  routes preserve unknown request JSON fields and end-to-end headers.
- Forwarding uses a minimal security denylist for proxy credentials, cookies,
  hop-by-hop headers, spoofable forwarding fields, and proxy-owned response
  headers; it does not use a provider/client header allowlist.
- Contract tests prove a future request header/body field reaches a native
  Claude Messages upstream and that proxy credentials do not.

### Copilot Subscription Auth

- Admin starts GitHub device OAuth, displays only the verification URL/code, and
  polls at GitHub's returned interval.
- Successful login stores the GitHub token and Copilot plan while preserving
  Admin credentials; disconnect clears only the Copilot credential fields.
- Pending, slow-down, expired, denied, and successful device-flow responses are
  covered without contacting GitHub in tests.
- Copilot auth routes require Admin session auth and CSRF for state-changing
  methods; tokens never appear in status responses or diagnostics.

### Provider-Scoped Forwarding

- Forwarding works for the three approved LLM inference routes in both unscoped
  and provider-scoped URL forms.
- `/messages`, `/chat/completions`, and `/responses` all execute through the
  same provider-resolved forwarding path after resolution.
- Request JSON is preserved; no request field mapping is performed.
- Streaming chunks are forwarded unchanged after approved opening behavior.
- Client disconnect aborts upstream.
- `self-host` Responses requests with `reasoning: { effort }`,
  Chat-Completions requests with `reasoning_effort`, and Messages requests with
  `thinking` are forwarded unchanged and recorded in request metadata.
- Reserved routes such as `/api/v1/models` and `/api/usage` are not
  forwarded to vLLM even if vLLM exposes native routes with those names.
- `/messages/count_tokens`, `/completions`, `/embeddings`, `/audio/*`,
  `/tokenize`, and `/detokenize` are not registered in this tranche.

### Storage Migration

- App DB migrations create API-key, provider-permission, request-log, and
  session tables idempotently.
- Legacy `api-keys.json` rows migrate into DB tables and preserve key hashes,
  prefixes, names, timestamps, `lastUsedAt`, and global `enabled`.
- Migration creates a clearly named backup tar archive before removing loose
  legacy storage files.
- Request log target schema drops legacy stored cost columns.
- Request rows preserve raw usage facts needed for derived cost calculation.
- Token columns allow `NULL` for unknown usage.
- `reasoning_enabled` and `reasoning_effort` columns are populated when the
  request exposes or implies reasoning mode.

### Usage and Accounting

- Request logs include provider and public path for provider-scoped requests.
- Historical rows without provider remain renderable.
- `/api/usage` reads local request logs and never calls vLLM `/usage`.
- Admin usage reads local request logs and can later group/filter by provider.
- Usage/admin APIs derive cost from raw request facts at query time; unknown
  pricing contributes `0`.
- Recent usage endpoint no longer infers endpoint solely from model prefix.

### Web Chat Reasoning

- Models with advertised reasoning options show only those upstream values in
  the reasoning select.
- Models without advertised reasoning options show disabled `off`.
- Selecting upstream value `none` sends the value; it is not treated as UI
  `off`.
- Switching Provider/Model clamps stale reasoning selections to a valid
  advertised value or disabled `off`.
- Responses, Chat-Completions, and Messages request builders send the selected
  reasoning value using their native protocol shapes.
- Anthropic Messages sends adaptive thinking with `output_config.effort`; it
  does not synthesize `budget_tokens`.

### ComfyUI Web App

- ComfyUI UI is absent when `/api/{image,tts,comfyui}/config` does not advertise `comfyui.enabled`.
- The native workspace launcher creates a short-lived capability and never
  places the Hub API key or ComfyUI upstream URL in the returned path.
- The native workspace opens in a new tab with a short-lived capability; any
  optional durable job usage is scoped to the authenticated key.

### Native ComfyUI Workspace

- `/comfyui/*` rejects requests without a Hub-issued capability cookie.
- API-key identities map to stable, distinct ComfyUI users; spoofed
  `comfy-user` headers are stripped and replaced by the Hub.
- Native HTTP request bodies, binary responses, and WebSocket frames pass
  through unchanged after removing the `/comfyui` prefix.
- Native session creation fails clearly when the upstream is not in
  `--multi-user` mode.

### Logging Protocol

- Provider catalog failures emit structured diagnostic events.
- Background catalog refresh failures do not create usage rows.
- Concrete user-request provider resolution/forwarding failures emit structured
  runtime log events and write request usage rows.
- `GET /admin/api/providers` exposes sanitized diagnostic state only.
- Structured log details do not include secrets, auth headers, raw request
  bodies, raw response bodies, tokens, or full upstream error payloads.

### Admin Provider API and UI

- `GET /admin/api/providers` requires admin session auth.
- It returns configured provider metadata and sanitized availability diagnostics.
- It does not expose secrets or provider auth headers.
- Admin key APIs return and update provider switches.
- Admin UI can toggle provider switches independently from global enabled.

## Verification After Implementation

Run:

```bash
pnpm --filter @hub/server test
pnpm --filter @hub/server build
pnpm --filter @hub/admin build
```

If user-app config/chat behavior changes materially, also run the app locally
and verify login, config loading, chat model selection, and usage pages.
