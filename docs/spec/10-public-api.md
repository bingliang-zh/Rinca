# Public API Spec

## Route Catalog

The authoritative path declarations are in [`server/src/paths.ts`](../../server/src/paths.ts). Route names in the tables below describe contracts; the source file is authoritative if the two differ.

CURRENT:

| Route | Handler | Current contract |
| --- | --- | --- |
| `GET /api/config` | Not registered | Removed after frontend migration. |
| `GET /api/v1/models` | `modelsHandler` | Authenticated aggregate LLM provider catalog. |
| `GET /api/image/config`, `/api/tts/config`, `/api/comfyui/config` | `catalogConfig` | Authenticated catalog-specific configuration. |
| `POST /api/v1/messages` | `handleProviderLlmRequest("messages")` | Unscoped Anthropic Messages compatibility route. |
| `POST /api/{provider}/v1/messages` | `handleProviderLlmRequest("messages", provider)` | Provider-scoped Anthropic Messages route. |
| `POST /api/v1/messages/count_tokens` | Not registered | Deferred. |
| `POST /api/v1/chat/completions` | `handleProviderLlmRequest("chat")` | Unscoped OpenAI Chat-Completions compatibility route. |
| `POST /api/{provider}/v1/chat/completions` | `handleProviderLlmRequest("chat", provider)` | Provider-scoped OpenAI Chat-Completions route. |
| `POST /api/v1/alpha/search`, `POST /api/{provider}/v1/alpha/search` | `handleCodexSearch` | Authenticated Hub-owned standalone search; see spec 29. |
| `POST /api/v1/responses` | `handleProviderLlmRequest("responses")` | Unscoped OpenAI Responses compatibility route. |
| `POST /api/{provider}/v1/responses` | `handleProviderLlmRequest("responses", provider)` | Provider-scoped OpenAI Responses route. |
| `POST /api/v1/images/generations` | Not registered | Replaced by `/api/image/gen`. |
| `POST /api/v1/images/edits` | Not registered | Replaced by `/api/image/gen`. |
| `POST /api/image/gen` | `handleImage` | Multipart image generation; repeated binary `image` fields provide optional reference images. |
| `POST /api/tts/foundry` | `handleSpeech` | Authenticated OpenAI-compatible Azure OpenAI / Foundry speech generation. |
| `POST /api/tts/azure-speech` | `handleAzureSpeech` | Authenticated Azure AI Speech SSML synthesis with regional credentials. |
| `POST /api/comfyui/native/session` | `createComfyUINativeSession` | Authenticated short-lived capability for the native `/comfyui/` workspace. |
| `GET /api/comfyui/models` | `handleComfyUIModelsList` | Authenticated shared model store listing. |
| `POST /api/comfyui/models/download` | `handleComfyUIModelDownload` | Authenticated asynchronous model download start. |
| `GET /api/comfyui/models/downloads` | `handleComfyUIModelDownloads` | Authenticated shared model download progress list; actor ids are omitted. |
| `GET /api/comfyui/models/download/:jobId` | `handleComfyUIModelDownloadStatus` | Authenticated single shared model download status. |
| `POST /api/comfyui/models/download/:jobId/cancel` | `handleComfyUIModelDownloadCancel` | Authenticated cancellation of the caller's active model download. |
| `POST /api/comfyui/models/delete` | `handleComfyUIModelDelete` | Authenticated single model file deletion. |
| `POST /api/comfyui/plugins/actions` | `handleComfyUIPluginAction` | Capability-gated delegated ComfyUI Manager actions. |
| `POST /api/comfyui/prompt`, `GET /api/comfyui/jobs`, `GET /api/comfyui/jobs/:jobId[/outputs/:outputIndex]`, `GET /api/comfyui/history/:promptId`, `GET /api/comfyui/view` | Not registered | Retired 2026-09-16. The Hub no longer exposes a programmatic durable-media API; workflow submission, jobs, queue, history, cancellation, and output viewing are native-only under `/comfyui/`. In-flight durable jobs keep being driven by the engine for native queue ownership. |
| `/comfyui/*` plus `/comfyui/ws` | Native ComfyUI reverse proxy | Capability-cookie protected native UI, HTTP routes, and WebSocket. |
| `/api/usage/*` | `usageRouter` | API-key scoped usage from local request logs. |
| `/api/chat/history` (GET, PUT) | `historyRouter` | API-key scoped chat history mirror (whole-array, last-write-wins). |
| `/api/image/history` (GET, POST, DELETE) plus `/image/:entryId` (DELETE), `/image/:entryId/images/:index` (GET, PUT), and `/image/:entryId/images/:index/thumbnail` (GET) | `historyRouter` | Current API-key scoped image history metadata, raw image bytes (16 MB cap per blob), and server-generated WebP thumbnails. |
| `/api/tts/history` (GET) plus entry GET/DELETE and audio GET | TARGET | API-key scoped TTS metadata and on-demand audio; see `54-tts-workspace-history.md`. |
| `/admin/api/*` | `adminRouter` | Admin-session scoped key/session/stats management. |
| `/health` | `server.ts` | Public health with app version and uptime. |

TARGET: LLM routes are provider-aware. Proxy-owned routes remain owned by
ai-proxy-hub and are not raw provider passthroughs.

TARGET: The optional `GET /api/agent/models` and `POST /api/agent/chat` routes
are proxy-owned browser-Chat agent surfaces, not native provider routes and not
additions to the unscoped/provider-scoped forwarding families below. Their
complete contract is owned by `22-target-web-search-adapter.md`. They do not
change any existing API response, including `/api/v1/models`.

TARGET: Every LLM endpoint has two public forms:

- Unscoped compatibility form: `/api/v1/<endpoint>`. This is only lightweight
  URL syntax sugar. The proxy selects the first usable provider by the
  provider priority defined in the provider routing spec, then internally
  behaves as the equivalent `/api/{provider}/v1/<endpoint>` route.
- Provider-scoped form: `/api/{provider}/v1/<endpoint>`. The URL provider is
  selected first, then authorized and forwarded without provider fallback.

TARGET: For unscoped compatibility routing, a usable provider means a provider
that exists in the registry, is configured and currently available, is enabled
for the authenticated API key, and exposes the requested model on the requested
endpoint. The full resolution algorithm and provider priority list are owned by
`12-target-provider-routing.md`.

```mermaid
flowchart TD
  C["Client request"] --> L{"LLM model route?"}

  L -- "yes: /api/v1/messages, /chat/completions, /responses" --> R["Provider resolver"]
  L -- "yes: /api/{provider}/v1/..." --> R
  R --> P["Provider-resolved forwarding"]

  L -- "no: /api/v1/models" --> M["Aggregate enabled provider catalogs"]
  L -- "no: /api/v1/alpha/search or /api/{provider}/v1/alpha/search" --> S["Codex standalone search handler"]
  S --> X
  L -- "no: /api/agent/*" --> W["Optional browser-Chat agent handlers"]
  L -- "no: /api/usage/*" --> U["Read local request logs"]
  L -- "no: /api/image/*, /api/tts/*, /api/comfyui/*" --> E["Extra/media handlers"]
  L -- "no: /admin/api/*" --> A["Admin-session handlers"]

  P --> O["Selected upstream provider"]
  M --> X["Proxy-owned response"]
  W --> X
  U --> X
  E --> X
  A --> X
```

## Media catalog configuration

Authenticated `GET /api/image/config`, `/api/tts/config`, and `/api/comfyui/config` expose only the corresponding non-secret catalog configuration. Each response is `Cache-Control: no-store` and scoped to the API key's provider permissions. TTS configuration includes its Foundry, Breeze, and Azure Speech settings. The old `/api/extra` route is not registered.

## `GET /api/v1/models`

CURRENT: Requires Bearer API key. Returns ai-proxy-hub's authenticated
aggregate model catalog with provider and endpoint metadata. Image models are
excluded because media configuration belongs to the catalog-specific configuration endpoints.

TARGET: Return ai-proxy-hub's authenticated aggregate model catalog, not raw
upstream `/models`. Include only models from providers enabled for the key.
Every provider-backed row must include `provider`.

TARGET: Provider metadata uses an explicit public allowlist. It may preserve
`display_name`, `description`, `owned_by`, `capabilities`,
`supported_reasoning_levels`, `max_model_len`, `context_length`,
`context_window`, and `limits`; private fields such as `root` and
`base_instructions` are excluded. It must not expose provider URL convenience
fields such as `provider_endpoint`, `scoped_base_url`, or provider/upstream base
URLs. Provider-scoped URL construction is derived from the global URL
convention, `provider`, and `supported_endpoints`; the aggregate resource rules
are owned by `12-target-provider-routing.md`.

TARGET: Provider-specific capability enrichment, including `self-host` vLLM
reasoning metadata, is defined by the provider-specific specs. Public
`/api/v1/models` preserves that safe capability metadata so clients can build
native request bodies without guessing provider behavior.

TARGET: `openai-codex` rows are normalized for image input the same way
`self-host` rows are: when the upstream row declares image capability
(`capabilities.supports.input_images`, `vision`, or a top-level
`input_modalities` / `modalities` / `supported_modalities` list containing an
image entry), the public row carries
`capabilities.supports.input_images: true` plus an
`input_images_by_endpoint` map with both `/chat/completions` and `/responses`
set to `true` (the hub bridges Chat Completions to Codex Responses, so image
support is endpoint-agnostic). Rows without an image declaration carry no
image keys.

TARGET: When an Admin-configured default LLM model is set, the list response
additionally carries a top-level `default_model` string and a virtual row with
`id: "default"` (`owned_by: "ai-proxy-hub"`, supporting all three LLM
endpoints) so name-validating clients can discover and select the reserved
`default` selector. The row is omitted while no default is set or when a
provider model already owns the `default` id. Requests that omit `model` or
name the `default` selector resolve to the configured model; the routing
contract is owned by `12-target-provider-routing.md`.

TARGET: Preserve OpenAI-compatible flat list shape:

```ts
type ModelEndpoint = {
  path:
    | "/messages"
    | "/chat/completions"
    | "/responses";
  protocol:
    | "anthropic-messages"
    | "openai-chat-completions"
    | "openai-responses";
};

{
  object: "list";
  data: Array<{
    id: string;
    object: "model";
    provider: Provider;
    supported_endpoints: ModelEndpoint[];
    [safeProviderMetadata: string]: unknown;
  }>;
}
```

`Provider` is owned by the provider registry spec. Public API types reference
that shared type instead of redefining provider unions locally.

The public aggregate and provider-scoped model-list envelopes are checked at
compile time against the official `openai` SDK's `Model` and
`PageResponse<Model>` interfaces via type-only imports. Hub provider/endpoint
metadata extends the standard model type; the separate Codex `models` array
keeps its own wire contract and is not part of OpenAI's model-list protocol.

Public rows preserve a valid nonnegative integer upstream `created` timestamp
and nonblank `owned_by`. When absent or malformed, `created: 0` is an explicit
unknown-timestamp sentinel and `owned_by` falls back to the Hub provider id
(the serving provider, not an inferred model author). Internal discovery rows
may remain incomplete; normalization happens only at the public catalog
boundary, identically for aggregate and scoped responses. No capabilities,
model ids or routing priorities are changed. Type checking validates our
response construction, not arbitrary upstream JSON; the boundary normalizer
checks these standard metadata fields at runtime. `pnpm --filter @hub/server
typecheck:protocol` checks positive and negative contract fixtures; the server
build runs this gate as well. The official SDK is a pinned development-only
dependency, imported only as types with no SDK runtime client.

TARGET: For Codex CLI compatibility, the authenticated response also includes
`models`, a format adapter over the same authorized `data` rows, not a second
capability registry. It includes only Responses-capable rows in catalog order.
The first eligible provider for an id keeps its bare slug and existing routing
priority. Later providers with the same id use `<provider>/<id>` as their Codex
selector (for example `azure/gpt-6.1-sol` and `azure/gpt-6-luna`), with the
provider appended to their display name. Repeated rows for the same provider/id
are deduplicated. Canonical `data` ids remain unchanged.

On unscoped Responses requests, a recognized `<provider>/<id>` selector selects
that provider explicitly and resolves the exact canonical id. Apply the same
key permission, availability, model and endpoint checks as provider-scoped
requests, with no cross-provider fallback. Forward only the canonical model id
upstream. Existing bare ids and legacy selectors retain their routing behavior.

The adapter preserves upstream facts:

- Reasoning uses the explicit `/responses` capability list when present,
  otherwise the model's declared `supported_reasoning_levels` or global effort
  list. Preserve values and order, including `minimal` and native `none`; never
  add standard levels, discard unfamiliar levels, or infer support from a name.
  Missing support becomes an empty list. Keep upstream effort descriptions.
- Copy a declared default only when valid for that list. Never select a
  family preference, highest effort, or client-specific fallback.
- Context limits and input modalities come only from the current upstream row
  and route-specific capabilities. Omit unknown limits; do not consult bundled
  known-model recommendations or turn another protocol's image support into
  Responses image support.
- Preserve nonempty upstream descriptions. If missing or blank, provide a
  factual source note, `<provider display name> · <model display name>` (or the
  model name alone when no provider is known). This is presentation metadata,
  not an inferred capability or recommendation. Preserve upstream display names
  except for the provider suffix needed to distinguish duplicate ids.
  Required Codex envelope fields use neutral structural values (catalog position, listed
  visibility, empty instructions/tools, disabled optional client features).
  These are client-format scaffolding, not claims about model capabilities.
  No Hub-authored system instruction or recommendation is inserted.
- Never expose credentials, upstream addresses, or private raw metadata.

Codex implementation reference (upstream commit
`da279f6fd4a942261b3232feb515af4259922417`):
`codex-rs/protocol/src/openai_models.rs` deserializes `ModelsResponse.models`
and maps `ModelInfo.slug` to `ModelPreset.id`/`model`, with a missing description
becoming an empty string. `codex-rs/tui/src/chatwidget/model_popups.rs` displays
`display_name` and shows `description` only when nonempty. Codex consumes the
`models` envelope, not the OpenAI-compatible `data` array.

Both envelopes share authentication, provider availability, and catalog cache
invalidation. Codex configures `model_catalog_url` to this endpoint; installers
must not write a competing runtime snapshot. The optional `client_version`
query is accepted. Profile startup preferences remain explicit client settings,
not evidence used to enrich the runtime catalog. Capability discovery is owned
by the provider spec; every consumer uses those same discovered facts.

TARGET: If one configured provider is unavailable, return `200` with models
from available enabled providers and no public warning field. If all provider
catalogs fail, return `200 { object: "list", data: [] }`. Provider catalog
diagnostics are emitted through the structured logging protocol defined in
`13-logging-protocol.md` and may be exposed through admin diagnostics.

TARGET: The row's `supported_endpoints` metadata is the client dispatch
contract. `path` says which ai-proxy-hub endpoint can be called. `protocol`
says which request/response schema that endpoint uses. Clients can call one of
the listed unscoped endpoints for default provider selection, or insert
`provider` into the provider-scoped form when they want a specific provider.

TARGET: `supported_endpoints` path/protocol pairs are canonical. `/messages`
always uses `anthropic-messages`, `/chat/completions` always uses
`openai-chat-completions`, and `/responses` always uses `openai-responses`.
Provider catalog rows with mismatched endpoint metadata must be ignored for
that endpoint instead of publishing contradictory dispatch metadata.

TARGET: Duplicate `id` rows are allowed when providers differ. Unscoped calls
choose by provider priority. Provider-scoped calls choose by URL provider.

## Anthropic Messages

CURRENT: `POST /api/v1/messages` and
`POST /api/{provider}/v1/messages` accept Bearer API key or `x-api-key`.
Provider-aware forwarding uses exact model ids from `/api/v1/models`; legacy
model aliasing and non-Claude protocol translation are removed.

CURRENT: Messages forwarding preserves request JSON and captures reasoning or
thinking fields in request metadata when present. The self-host Messages path
also applies the narrow document-block compatibility normalization owned by
[`20-target-self-host-vllm.md`](./20-target-self-host-vllm.md) immediately
before dispatch.

TARGET: Provider-aware Messages forwarding should not strip
`context_management`, `output_config`, or `thinking` just because the current
Copilot handler stripped them. Forward request JSON to the resolved provider and
let the upstream reject unsupported fields. Request headers follow the shared
transparent forwarding boundary in `00-overview.md`; unknown end-to-end headers
must not require a hub release.

CURRENT: Streaming responses open with a real Anthropic `ping` event before
upstream first byte. Anthropic upstream SSE is forwarded as-is while usage is
parsed opportunistically.

TARGET: For `copilot`, keep native Claude Messages forwarding behavior while
removing legacy aliasing and unsupported field stripping as defined in
`11-proxy-surfaces.md`. For `self-host`, route Messages only when the vLLM
server natively exposes a compatible Messages endpoint. Do not synthesize
Messages from Chat-Completions or Responses.

TARGET: After the legacy cleanup in `11-proxy-surfaces.md`, non-Claude Copilot
models are not accepted on `/messages` unless Copilot exposes a native Messages
endpoint for them.

## OpenAI Chat-Completions

CURRENT: `POST /api/v1/chat/completions` and
`POST /api/{provider}/v1/chat/completions` require Bearer API key. Provider
resolution checks model and endpoint support before forwarding.

CURRENT: Copilot and self-host Chat paths preserve request JSON. For the
`openai-codex` provider, the hub converts the supported Chat Completions request
shape to Responses, then converts the completed or streamed Responses result
back to Chat Completions while parsing usage.

CURRENT: The existing Codex Chat compatibility bridge consumes
`stream_options` locally instead of forwarding this Chat-only field to the
Responses upstream. `stream_options.include_usage: true` still requests the
final Chat usage chunk derived from the native Responses usage. Preserve
unknown top-level fields otherwise; do not strip fields from native Responses
or other providers as part of this compatibility fix.

TARGET: Keep native forwarding for Copilot and self-host. The Codex bridge may
translate only the structural Chat-Completions-to-Responses fields; it must
preserve unknown top-level fields and let the upstream validate fields it does
not understand. It must not maintain a client-specific parameter allowlist or
silently drop future fields. The bridge must preserve standard text, reasoning,
tool, JSON-format, and streaming behavior covered by its contract tests.

TARGET: If a model resolves to `self-host` and vLLM supports the route,
forward to `${SELF_HOST_BASE_URL}/chat/completions`. A vLLM chat-capable
model must not return `model_not_allowed` merely because it is not a Copilot
chat model.

## OpenAI Responses

CURRENT: `POST /api/v1/responses` and
`POST /api/{provider}/v1/responses` require Bearer API key. Provider
resolution checks model and endpoint support before forwarding.

CURRENT: Streaming parses usage from `response.completed.response.usage` or
plain `usage` without changing the SSE payload.

TARGET: Native Responses request JSON and end-to-end headers are forwarded
without a provider or client parameter allowlist. Codex subscription forwarding
has a small, explicit compatibility boundary because the authenticated
ChatGPT/Codex endpoint is a stateless, streaming Responses transport rather
than the public stored-Responses service:

- Always set `store: false`.
- Always send a string `instructions` value; preserve an explicitly supplied
  value, including `""` or whitespace, and otherwise use `""`.
- Normalize string `input` to a user `input_text` content item. Already
  structured input is preserved.
- Merge `reasoning.encrypted_content` into `include` without removing other
  requested include values or creating duplicates.
- Send `stream: true` to the Codex upstream. If the public caller requested a
  non-streaming response, consume the upstream SSE through its terminal event
  and return the completed Response object as JSON. Preserve a streaming public
  response as SSE.
- If a Codex model manifest explicitly sets `use_responses_lite: true`, set the
  Responses-Lite provider header and apply only the model-declared Lite request
  shape/defaults. Callers cannot spoof that provider-owned header for a model
  whose manifest does not enable Lite.

All other fields remain transparent. In particular, the compatibility layer
must not copy a third-party client allowlist or delete fields such as
`max_output_tokens`, `safety_identifier`, or future parameters. Upstream remains
the authority that accepts or rejects those values.

CURRENT: Codex model discovery obtains the latest stable Codex client version
from `https://api.github.com/repos/openai/codex/releases/latest`, the API for
the official project's GitHub Releases. It must not query npm registry for
version discovery. Accept only a published release with `draft: false`,
`prerelease: false`, and a `tag_name` matching `rust-v<major>.<minor>.<patch>`
exactly; strip `rust-v` for the upstream `client_version`. Reject preview,
alpha, beta, release-candidate, and malformed tags even if the response marks
them as stable. A legacy `CODEX_CLIENT_VERSION` environment override remains
ignored. Preserve the five-second lookup timeout, shared in-flight lookup,
and caller cancellation. Cache successful lookups for one hour. On lookup
failure (including HTTP errors or invalid release metadata), retain the last
successfully discovered version for the current process; if none exists, use
the verified semantic fallback `0.162.1`. Cache either failure result for five
minutes before retrying GitHub. Repeated failures must not erase the last
successful version. Warnings identify the selected fallback version. The
manifest remains authoritative for model
visibility and model-specific request capabilities.

TEST: Verify the GitHub latest-release endpoint and stable tag parsing;
reject draft, prerelease, suffixed, and malformed release responses; preserve
cache reuse, lookup failure fallback, and cancellation of a shared lookup.

TEST: Codex compatibility contract tests are adapted from the Apache-2.0
`EvanZhouDev/openai-oauth` core tests at commit
`ec7dab2fcd8dab9da970a7a2b5dc34046c94905e`. They must be expressed in this
repository's own fixtures and must not introduce an `openai-oauth` runtime or
development dependency.

TARGET: If a model resolves to `self-host`, forward to
`${SELF_HOST_BASE_URL}/responses` when vLLM exposes that native route.

## Deferred OpenAI-Compatible Routes

TARGET: The first multi-provider tranche exposes only these LLM inference
surfaces:

- `/api/v1/messages` and `/api/{provider}/v1/messages`
- `/api/v1/chat/completions` and `/api/{provider}/v1/chat/completions`
- `/api/v1/responses` and `/api/{provider}/v1/responses`

TARGET: `/messages/count_tokens`, `/completions`, `/embeddings`,
`/audio/transcriptions`, `/audio/translations`, `/tokenize`, and
`/detokenize` are deferred. Do not implement them without a later spec that
names a real caller, auth/model resolution rules, request body parsing rules,
usage logging rules, and tests.

## Extra / Media Actions

CURRENT: Image generation and edits are exposed at
`/api/image/gen` using multipart form data; the
OpenAI-compatible TTS engine is exposed at `/api/tts/foundry`. These
use Azure OpenAI / Foundry, require Bearer API-key auth, and are rate-limited.
The separate Azure AI Speech engine exposes SSML synthesis at
`/api/tts/azure-speech`; it does not expose voice discovery and uses
its own region/key configuration
and never falls back to Foundry. Image requests without `image` use the upstream generation API; one or more binary `image` fields use its edits API. Speech requests never log input text; the currently
ephemeral result is replaced by authorized history persistence as specified
in `54-tts-workspace-history.md`. The media catalog and Azure AI Speech
contracts are owned by `52-foundry-media-catalogs.md` and
`53-azure-ai-speech.md`, respectively.
For every 2xx response, the proxy materializes all returned `b64_json` or `url` images and
commits the per-key image-history metadata and blobs before sending that 2xx
response to the caller. A materialization or history commit failure is a
failed image request, never a successful response with partial history.

TARGET: Move image actions under the extra/media namespace:

- `POST /api/image/gen`

TARGET: Image routes remain outside the LLM provider model. Image model ids do
not appear in `/api/v1/models`. Media permissions can be added separately from
LLM provider switches.

TARGET: Image routes continue to update API-key `lastUsedAt` even though they
are outside LLM providers.

TARGET: Speech routes also update API-key `lastUsedAt`; image and
Azure OpenAI / Foundry TTS deployment models remain outside `/api/v1/models`.

## Usage APIs

CURRENT: `/api/usage/*` (`/summary`, `/daily`,
`/models`, `/recent`, and `/perf`) require a Bearer API key and are always
scoped to `req.apiKey.id` — there is no cross-key read path. `/perf`
returns the same request-performance contract as
`/admin/api/stats/perf` (daily (day, model) summaries plus the raw
per-request scatter points, success-only scope) as consumed by the shared
usage template's request-performance section (spec
`46-usage-shared-template.md`).

TARGET: `/api/usage` remains ai-proxy-hub API-key usage from local logs.
It must not call or expose provider-native `/usage`, including vLLM's native
usage endpoint.

## Client History APIs

CURRENT: `/api/{chat,image,tts}/history` mirrors browser client history (spec
`47-client-history-cloud.md`) into `hub.db` per API key. All routes require
the Bearer API key (trusted-LAN sentinel key applies), run behind the
dedicated `historyLimiter` (240 requests / 60 s per key), and are scoped to
`req.apiKey.id` — there is no cross-key or admin read path.

CURRENT: All `/api/*` routes serve CORS for browser/Tauri clients:
`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, POST,
PUT, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Authorization,
Content-Type, x-api-key`, `Access-Control-Max-Age: 600`; `OPTIONS` preflights
are answered with `204`. The method list advertises exactly the methods the
`/api` surface serves — the history API needs `PUT` (chat full-array replace,
image blob upload) and `DELETE` (entry and current collection deletion)
advertised, or browser
preflights for them fail. Auth is via Bearer key, not cookies, so the
wildcard origin is safe.

CURRENT: Chat routes:

| Route | Contract |
| --- | --- |
| `GET /api/chat/history` | `{ entries, updatedAt \| null }`; empty key returns `{ entries: [], updatedAt: null }`. |
| `PUT /api/chat/history` | Body `{ entries: [ ... ] }`, full-array replace (last-write-wins). Invalid entries are dropped with a warning; a body whose entries are all invalid → 400 (never silently clears). Returns `{ updated, count, updatedAt }`. |

CURRENT: Image routes:

| Route | Contract |
| --- | --- |
| `POST /api/image/gen` | Multipart form fields; repeated binary `image` fields are optional references. Results are saved atomically to image history. |
| `GET /api/image/history` | Metadata list `{ entries, updatedAt \| null }`; no bytes. |
| `POST /api/image/history` | Legacy metadata upsert retained for compatibility; the web image flow does not use it. |
| `PUT /api/image/history/:entryId/images/:index` | Raw image bytes (exact body, image `Content-Type`), max 16 MB; over-cap → 413, empty → 400. Requires the metadata entry with a declared slot for `:index` — else 400 `image_history_invalid`, no blob row written. Per-key image quota — mismatch → 413 `image_history_quota_exceeded` with `limit`/`used` (see `47-client-history-cloud.md`). |
| `GET /api/image/history/:entryId/images/:index` | Stored bytes with stored mime and `Cache-Control: no-store`; missing → 404. |
| `GET /api/image/history/:entryId/images/:index/thumbnail` | Key-scoped server-generated WebP preview (max 256 px per axis); invalid, missing, or over-40-megapixel originals return 404. See `47-client-history-cloud.md`. |
| `DELETE /api/image/history/:entryId` | Removes the entry and its blobs in one transaction; `{ removed }`. |
| `DELETE /api/image/history` | Current behavior clears the key's image history; `{ cleared }`. Retired by the target below. |

TARGET: The entry/image-index path parameters are validated (`:index` is
`^\d{1,3}$`) before lookup; server-side normalization caps are enforced on
write (see `47-client-history-cloud.md`).

TARGET: Remove the collection-level `DELETE /api/image/history` route.
Image history supports per-entry deletion only; a collection DELETE must no
longer clear all of the key's image history.

## Admin APIs

CURRENT: Admin APIs use admin session auth. Key CRUD routes are:
`GET/POST /admin/api/keys`, `PATCH/DELETE /admin/api/keys/:id`.
Stats routes are `/admin/api/stats` and `/admin/api/stats/daily`.

TARGET: Add `GET /admin/api/providers` with admin-session auth. It returns
configured provider metadata and diagnostics without secrets.

TARGET: `GET /admin/api/providers` uses the same provider runtime
state/cache as `/api/v1/models`. It does not perform a live provider check on
every request.

### `/api/v1` route policy

Under `/api/v1` and `/api/:provider/v1`, only the OpenAI-compatible LLM and Codex search contracts are permitted: `GET /models` and `POST /messages`, `/chat/completions`, `/responses`, or `/alpha/search`. Other Hub routes, including usage, history, workspace, and pricing, do not use `v1`. `pnpm lint` checks the allowlist without a legacy baseline.

### Hub route migration

The Hub-owned routes below are unversioned. Their former `/api/v1/...` URLs are not retained as compatibility aliases; update external clients and scripts when upgrading the Hub.

| Route family | Previous path | Current path |
| --- | --- | --- |
| Usage | `/api/v1/usage/*` | `/api/usage/*` |
| Client history | `/api/v1/history/*` | `/api/{chat,image,tts}/history` |
| Workspace | `/api/v1/workspace/*` | `/api/fleet/*` |
| Pricing | `/api/v1/pricing` | `/api/pricing` |

This change does not rename the LLM-compatible or Codex search routes listed in the policy above.

### Route path declarations

Declare Express route and mount paths in the exported `paths` object in [`server/src/paths.ts`](../../server/src/paths.ts), grouped by domain. Shared static base constants can be composed into paths. Every object level is ordered alphabetically; `pnpm lint --fix` sorts and aligns the values. Route handlers, middleware, and registration logic remain in their existing modules. `pnpm lint` checks path references, ordering, formatting, and the v1 allowlist.
