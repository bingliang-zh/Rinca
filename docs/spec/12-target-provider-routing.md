# Target Provider Routing Spec

Status: Draft target design. Implementation begins only after review approval.

## Goal

Refactor ai-proxy-hub from Copilot-only LLM routing into provider-aware LLM
routing while preserving existing public API surfaces. GitHub Copilot remains
provider id `copilot`. The registry also contains `self-host` for local
OpenAI-compatible endpoints, `openai-codex` for the ChatGPT/Codex subscription
channel, `azure` for Azure AI Foundry's OpenAI-compatible deployment, and
`deepseek` for the official DeepSeek API.
Their detailed configuration lives in
`20-target-self-host-vllm.md` and the Codex compatibility implementation.

Image routes remain outside this LLM provider model.

## Provider Registry

TARGET: Providers are stable string ids:

| Provider id | Purpose | Config source |
| --- | --- | --- |
| `copilot` | Existing GitHub Copilot LLM upstreams | Admin GitHub device OAuth in `credentials.json` and live Copilot `/models`. |
| `self-host` | Local vLLM/OpenAI-compatible models | Managed endpoints in Admin, with `SELF_HOST_BASE_URL` retained for legacy deployments. |
| `openai-codex` | Personal ChatGPT/Codex subscription channel | Admin device-code OAuth state and authenticated Codex `/models` catalog. |
| `azure` | Azure AI Foundry OpenAI-compatible deployment | Persisted Admin connection configuration; configured model IDs are validated against the native `/models/{id}` endpoint and curated model metadata is maintained in `server/src/azureModelMetadata.ts`. |
| `deepseek` | DeepSeek official API | Admin-managed API key and live official model catalog. |

TARGET: Provider ids are defined once by the LLM provider enum/constant registry
and reused everywhere else. The corresponding derived type is:

```ts
type Provider = "copilot" | "self-host" | "openai-codex" | "azure" | "deepseek";
```

Other modules must import/reference `Provider` instead of redefining provider
unions locally. Adding a provider should update this type once and let the
TypeScript compiler expose missing switch/handler cases.

TARGET: Registry exposes provider metadata, configured/enabled/available state,
model catalog, endpoint support, and native forwarding. Per-key provider
switches default enabled for all currently configured providers. Global key
`enabled` remains the kill switch.

TARGET: Default key switches are created for configured providers regardless of
current provider availability.

## Provider-Resolved Layer Purpose

TARGET: The provider-resolved layer is an internal bottom layer. Its purpose is
to prevent downstream helpers from guessing provider again after compatibility
routing has already resolved a request.

It enforces:

- Resolved provider can only call that provider.
- No fallback after provider-scoped resolution. Priority selection belongs only
  to the unscoped compatibility layer before a provider is selected.
- Provider authorization happens before upstream calls.
- Logging can record provider/public/upstream route consistently.
- Shared forwarding helpers can map approved public surfaces to native provider
  paths without exposing arbitrary provider routes.

Proposed internal route object:

```ts
{
  providerId: Provider;
  modelId: string;
  upstreamModelId: string;
  method: "POST";
  publicPath: string;
  upstreamPath: string;
  endpointKind: "messages" | "chat" | "responses";
  protocol: "anthropic-messages" | "openai-chat-completions" | "openai-responses";
}
```

TARGET: Do not include full provider route discovery metadata in the resolved
route object. Resolver diagnostics use the structured logging protocol instead
of making forwarding helpers depend on catalog/discovery internals.

## Compatibility Layer

TARGET: Existing unprefixed public routes remain. The compatibility layer
either resolves model-scoped calls to one provider or aggregates proxy-owned
resources.

| Category | Examples | Behavior |
| --- | --- | --- |
| Unscoped model passthrough | `/api/v1/messages`, `/api/v1/chat/completions`, `/api/v1/responses` | Lightweight URL syntax sugar. Read model, select the first usable provider by provider priority, then behave internally as the equivalent provider-scoped route. |
| Provider-scoped model passthrough | `/api/{provider}/v1/messages`, `/api/{provider}/v1/chat/completions`, `/api/{provider}/v1/responses` | Select provider from the URL first, then authorize model/endpoint and forward to that provider only. |
| Catalog aggregation | `/api/v1/models` | Merge enabled provider catalogs and filter by API key. |
| Provider catalog | `/api/{provider}/v1/models` | Return only the authorized selected provider catalog. |
| Extra/media domain | `/api/{image,tts,comfyui}/config`, `/api/image/*`, `/api/comfyui/*` | Return authenticated non-LLM image/media config and handle fixed media actions. This is not an LLM model catalog. ComfyUI details live in `21-target-comfyui.md`. |
| Proxy-owned usage | `/api/usage/*`, admin stats | Read local logs, not provider-native usage. |
| Admin provider management | `/admin/api/providers` | Admin-session auth, sanitized diagnostics from `13-logging-protocol.md`. |

## Model Resolution

TARGET: Provider priority for unscoped compatibility routes is defined in one
global constant ordered list/array. All unscoped provider selection must
iterate this list instead of duplicating route-local priority literals.

```ts
const PROVIDER_PRIORITY = ["copilot", "self-host", "openai-codex", "azure", "deepseek"] as const;
```

TARGET: The provider registry includes every supported LLM provider regardless
of credentials or configuration. Diagnostics and preflight include each one;
unconfigured providers report their state and contribute no callable models.
Routing still filters by configuration, model availability and key permission.

TARGET: Adding or reordering providers later is a spec-visible change to this
constant and must be covered by resolver tests.

```mermaid
flowchart TD
  U["Unscoped route: /api/v1/..."] --> M["Read body.model"]
  M --> D["Absent model or reserved 'default': inject Admin default LLM model"]
  D --> F["Filter usable providers"]
  F --> P["Pick first by PROVIDER_PRIORITY"]
  P --> R["Build provider-resolved route"]

  S["Provider-scoped route: /api/{provider}/v1/..."] --> D
  D --> V["Validate URL provider, key permission, model, and endpoint"]
  V --> R

  R --> A["Forward to selected provider native path"]
  A --> L["Record provider, publicPath, upstreamPath, and usage"]
```

TARGET: Unscoped routes such as `/api/v1/messages` and
`/api/v1/chat/completions` are not a second execution path. They are
lightweight URL syntax sugar over provider-scoped routes and use this simple
algorithm:

1. Read `body.model`.
2. Filter providers to those configured, available, enabled for the API key,
   and exposing that model for the requested endpoint.
3. Pick the first provider in priority order.
4. Execute as the equivalent provider-scoped route internally, using the
   selected provider.

TARGET: Model matching uses exact model id strings from provider catalogs. A
whitespace-only `body.model` is `missing_model`, but a non-empty string is not
trimmed, aliased, or normalized for matching. If a caller sends extra
whitespace around a valid id, the request is rejected as `model_not_allowed`
rather than resolving one model and forwarding a different raw body upstream.

TARGET: The Admin-configured default LLM model (`service_config.defaultLlmModel`,
set from the LLM providers page) answers two request shapes before any other
model matching, on both unscoped and provider-scoped routes:

- an absent or whitespace-only `body.model`, and
- the reserved selector `default` (exact id, case-insensitive; compared before
  the `provider/model` selector syntax).

When a default is configured, the request resolves as if it had named that
model id; the route, response echo, and usage records carry the resolved
model, never `default`. When no default is configured, an absent model remains
`400 missing_model` and a literal `default` id falls through to ordinary exact
catalog matching. The Admin page offers the default as a free-form combobox
(catalog suggestions plus manual entry, clearable); the saved id is not
required to exist in a provider catalog at save time. If the model does not
exist or later disappears, dependent requests fail with the ordinary
`model_not_allowed` / provider-availability errors rather than silently
selecting another model.
`GET /api/v1/models` exposes the configured id as `default_model` and adds a
virtual `default` catalog row (owned by `ai-proxy-hub`, supporting all three
LLM endpoints) so name-validating clients can discover and select the
selector; the virtual row is absent while no default is set or when a provider
model already owns the `default` id.

TARGET: The Admin-owned `azureLlmModels` array is the authoritative ordered list.
For each configured ID, retrieve native `/models/{encoded-id}` using the saved
API key, with at most four concurrent requests and the existing provider cache.
Do not request the full `/models` listing for model discovery. Retain the
configured ID for selection and inference even when Azure returns a versioned
ID; retain the original upstream record for diagnostics. Duplicate configured
IDs are removed on save. A 404 omits that entry; other request failures make
the provider unavailable. An empty array performs no model requests and
exposes no Azure LLM models. Do not synthesize records, infer deployment
aliases, or impose an arbitrary catalog-size cap.

For IDs present in `server/src/azureModelMetadata.ts`, curated facts are merged
over the basic native model record. The table key is the exact `id` returned by
the data-plane `/models/{deploymentName}` lookup (for example, an OpenAI model
may return a versioned ID even when the configured deployment name is
unversioned). Keep both the configured deployment name and observed model
version alongside it so metadata can be reviewed when a deployment changes
versions. Curated endpoint support, per-endpoint reasoning efforts and default,
modalities, context window, and token limits are authoritative for those IDs.
Missing values remain unknown and are omitted; do not borrow facts from a
similarly named model. For IDs not in the table, preserve the safe facts
returned by `/models/{id}` and its existing native endpoint fallback. The table
is a checked-in metadata snapshot, not a runtime call to Foundry's private
portal APIs. A failed catalog request does not invent a fallback deployment.

The 2026-10-31 Azure snapshot is backed by Foundry deployment records,
Playground / saved `modelConfig` metadata, official Microsoft model/API docs,
and live requests to both `/chat/completions` and `/responses` using the saved
Preview Azure credential. The successful requests used a small prompt and a
small output cap; reasoning-level support was determined from actual accepted
and rejected parameter values. The table records the tested endpoint-specific
vocabulary, including differences from the published Grok Responses parameter
list.

| Deployment name | `/models/{deploymentName}` returned `id` | Catalog version | Supported API formats | Reasoning efforts accepted by live request | Default | Context / max input / max output |
| --- | --- | --- | --- | --- | --- | --- |
| `grok-4.7` | `grok-4.7` | `1` | Chat Completions, Responses | Chat: `low`, `medium`, `high`, `xhigh`; Responses: `low`, `medium`, `high`, `xhigh` | `medium` (Responses observed) | 500,000 context / no separately verified hard output limit |
| `gpt-6.1-sol` | `gpt-6.1-sol-2026-09-29` | `2026-09-29` | Chat Completions, Responses | Chat: `low`, `medium`, `high`, `xhigh`; Responses: same plus `max` | `medium` (Responses observed) | 1,050,000 / 922,000 / 128,000 |
| `gpt-6-luna` | `gpt-6-luna-2026-09-22` | `2026-09-22` | Chat Completions, Responses | Chat: `none`, `low`, `medium`, `high`, `xhigh`; Responses: same plus `max` | `medium` (Responses observed) | 1,050,000 / 922,000 / 128,000 |

Live API verification on 2026-10-31 (each accepted value returned HTTP 200 with
the expected OpenAI-compatible response object; the tiny prompt was “Reply
with exactly OK.” Representative Responses outputs, including one from each
model, parsed as `OK`):

- Chat Completions requests used `messages`, `reasoning_effort`, and
  `max_completion_tokens`; successful responses had `object: "chat.completion"`.
- Responses requests used `input`, `reasoning: { effort }`, and
  `max_output_tokens`; successful responses had `object: "response"` and
  `status: "completed"`.

| Model | Endpoint | Accepted reasoning values | Rejected values and observed result |
| --- | --- | --- | --- |
| `grok-4.7` | Chat Completions | `low`, `medium`, `high`, `xhigh` | `none`, `max` -> HTTP 400 |
| `grok-4.7` | Responses | `low`, `medium`, `high`, `xhigh` | `none`, `max` -> HTTP 400 |
| `gpt-6.1-sol` | Chat Completions | `low`, `medium`, `high`, `xhigh` | `none`, `max` -> HTTP 400 |
| `gpt-6.1-sol` | Responses | `low`, `medium`, `high`, `xhigh`, `max` | `none` -> HTTP 400 |
| `gpt-6-luna` | Chat Completions | `none`, `low`, `medium`, `high`, `xhigh` | `max` -> HTTP 400 |
| `gpt-6-luna` | Responses | `none`, `low`, `medium`, `high`, `xhigh`, `max` | None in the tested set |

The initial 30-case matrix and seven follow-up boundary requests produced 29
successful responses and 8 expected HTTP 400 rejections; one final Grok
Responses shape check also returned HTTP 200 and `OK`. Grok's
published Responses table lists only `low`, `medium`, and `high`; the deployed
Azure endpoint also accepted `xhigh`, so the curated table follows the live
deployment. GPT-6.1-sol and GPT-6-luna accepted `max` only on Responses. The
128,000 GPT output maximum comes from the Azure model docs and Foundry model
configuration; the initial tests confirmed the parameter format and low-cap generation.
Extended tests subsequently generated 128,000 tokens on both Sol endpoints;
see `docs/verification/azure-2026-10-31.md` for observed output lengths.

References: [Microsoft Grok 4.7 in Foundry](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-grok), [Azure GPT-6 reasoning/API support](https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/reasoning), and [Foundry Models sold by Azure](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure).

The historical `gpt-6-luna-azure` selector remains accepted on the unscoped
Responses route for compatibility, after ordinary availability and permission
checks. It is not advertised as another model in either catalog. The scoped
Azure route accepts canonical upstream IDs only.

TARGET: Provider-scoped routes such as `/api/{provider}/v1/messages` use this
simple algorithm:

1. Select `{provider}` from the URL.
2. Verify the provider exists, is configured/available, and is enabled for the
   API key.
3. Verify `body.model` exists on that provider and supports the requested
   endpoint.
4. Forward to that provider's native endpoint. Do not fall back.

TARGET error behavior:

- Missing/empty `body.model` -> `400 missing_model`, unless the
  Admin-configured default LLM model resolves it (see the default-model
  contract above).
- Unknown or endpoint-incompatible model -> `400 model_not_allowed`.
- Model exists only under a provider disabled for the key -> `403 provider_disabled`.
- Model exists under multiple providers the key can use -> unscoped route picks
  the first provider by priority.
- Provider-scoped route names an unknown provider -> `404 provider_not_found`.
- Provider-scoped route names a disabled provider -> `403 provider_disabled`.
- Provider is configured but unavailable -> `502 provider_unavailable`.
- For unscoped routes, an unavailable configured provider only causes
  `502 provider_unavailable` when the provider's current or stale catalog shows
  ownership of the requested model for the requested endpoint. It must not turn
  completely unknown models into `502`.

## `GET /api/v1/models` Aggregation

TARGET: Public model catalog is a proxy-owned aggregate:

- Requires Bearer API key.
- Filters rows by global key enabled, provider switches, and provider
  availability. It returns available models for the authenticated key.
- Preserves only the public metadata allowlist: `display_name`, `description`,
  `owned_by`, `capabilities`, `supported_reasoning_levels`,
  `max_model_len`, `context_length`, `context_window`, and `limits`.
- Adds proxy-owned `provider`.
- Includes endpoint capability metadata sufficient for a client to choose the
  public endpoint and request/response schema. `supported_endpoints` means
  endpoints ai-proxy-hub exposes, not the provider's full native OpenAPI
  surface. The public model row shape is owned by `10-public-api.md`.
- Partial success returns available models with no public warning field.

TARGET: Duplicate `id` rows are allowed when providers differ. Unscoped calls
with a duplicate id use provider priority. Provider-scoped calls use the URL
provider.

TARGET: `/api/v1/models` does not expose `provider_endpoint`,
`scoped_base_url`, or other provider-scoped URL convenience fields. Clients use
`provider` plus `supported_endpoints` and the global URL convention to construct
provider-scoped calls when needed.

## `GET /api/{image,tts,comfyui}/config`

TARGET: `/api/{image,tts,comfyui}/config` is authenticated non-LLM extra/media config. It may carry
image defaults, available image models, upload limits, and future image/video
capabilities.

TARGET: `/api/{image,tts,comfyui}/config` must not return LLM chat model lists or model endpoint
maps. LLM discovery belongs only to `/api/v1/models`.

TARGET: `/api/config` is deleted after frontend migration.

TARGET: `/api/{image,tts,comfyui}/config` uses `Cache-Control: no-store` for now. Concrete
`/api/image/*` actions always perform live auth and permission checks
before forwarding, independent of any UI config response.

## Admin Provider API

TARGET: Add `GET /admin/api/providers`, admin-session auth only. Suggested
response fields:

```ts
Array<{
  id: Provider;
  name: string;
  configured: boolean;
  available: boolean;
  baseUrl?: string;
  unavailableReason?: string;
}>
```

TARGET: No secrets or provider auth headers are returned. Base URL should be
sanitized if it could contain credentials.

TARGET: Provider availability diagnostics are recorded through the structured
logging protocol defined in `13-logging-protocol.md`. This API only exposes the
sanitized admin-facing provider state derived from those diagnostics.

TARGET: `GET /admin/api/providers` reports provider status through the same
provider catalog cache used by `/api/v1/models`. It is read-only and may serve
cached diagnostics while the cache is valid. Manual global discovery uses the
CSRF-protected state-changing action `POST /admin/api/providers/detect`; that
action bypasses the cache, commits a fresh provider availability/model
discovery check, and returns the resulting diagnostics.

TARGET: `copilot` appears in `/admin/api/providers` only while Copilot
credentials are saved. Without credentials, the provider is omitted and no
stale cached diagnostic is returned.

### Deep provider verification

Provider Verify HTTP endpoints are removed. Use explicit preflight for deep inference checks; Admin Ping remains lightweight and never generates output.

## Error Taxonomy

TARGET:

| Code | Meaning |
| --- | --- |
| `missing_model` | Request body did not include a usable model and no default LLM model is configured. |
| `provider_not_found` | Provider-scoped URL names an invalid provider. |
| `model_not_allowed` | Model unknown or unsupported on this endpoint. |
| `provider_disabled` | API key disables the provider that owns the model. |
| `provider_unavailable` | Configured provider catalog/upstream is unavailable. |
| `provider_route_unavailable` | Provider is available but native route is unavailable. |
| `upstream_error` | Provider returned an error or malformed response. |

TARGET: Preserve surface-specific error shapes where clients expect them:

- OpenAI-style routes: `{ error: { message, type, code } }`.
- Anthropic-style routes: current `{ error, code }` or equivalent existing
  shape.
- OpenAI-style provider forwarding: OpenAI-style local errors; upstream errors
  can be forwarded unchanged when safe.

## DeepSeek official API

Official protocol and catalog reference: https://api-docs.deepseek.com/ and
https://api-docs.deepseek.com/api/list-models/.

The `deepseek` provider uses the official `https://api.deepseek.com` service and
an administrator-managed API key in `service_config`. The key is write-only in
Admin responses; an empty settings field preserves it and explicit removal
clears it. An unconfigured provider remains visible in Admin but contributes no
models. A saved key activates catalog discovery via authenticated `GET /models`;
errors make the provider unavailable rather than inventing models. Key updates
invalidate the catalog cache. Credentials must never reach client responses or
logs.

Each discovered model retains its canonical ID and official metadata, including
context, output limit, modalities, and effort levels. Its native Chat
Completions, Responses, and Anthropic Messages endpoints are exposed at the
corresponding Hub routes. Messages forwards to `/anthropic/v1/messages`, while
Chat and Responses forward to `/chat/completions` and `/responses`.
Bodies and streams stay native. Official provider credentials replace client
authentication upstream. Key-level provider permissions apply to discovery,
scoped requests, unscoped requests, diagnostics, and aliases.

The Hub negotiates `Accept-Encoding: identity` whenever the upstream response
is streamed, including SSE aggregation for non-streaming callers. Hub-owned
SSE opening comments and heartbeats are plaintext, so compressed upstream bytes
cannot be concatenated with them or forwarded without their encoding headers.
This is HTTP transport negotiation; native API payloads and events stay intact.

Provider priority is `copilot`, `self-host`, `openai-codex`, `azure`,
`deepseek`; canonical collisions retain existing priority. Scoped routes select
exactly the URL provider. For Codex's unscoped Responses model picker, each
official model also gets a `<canonical-id>-deepseek` selector. This is a
client-only alias, not a canonical catalog row: resolve it against the live
DeepSeek catalog and provider permission, then forward the canonical model ID.
Alias reservation is limited to existing official catalog models; a disabled
provider never causes a fallback to another provider for its alias.

Authenticated `GET /api/{provider}/v1/models` returns only the selected provider's authorized canonical model rows and never another provider's rows; unknown, disabled, and unavailable providers fail with 404, 403, and 502 respectively. It supports client-side model discovery without losing provider identity.

DeepSeek Harness integrates as a custom model API. The user manual describes
provider-scoped endpoints, Hub credentials, the three protocol choices, model
selection, and DeepSeek-specific thinking compatibility. This avoids both ID
collisions and a dependency on DeepSeek's direct account credentials. The
existing isolated Pi harness uses the same provider-scoped resolution and is
not replaced by the external DeepSeek Harness.

Historical `-deepseek` selectors remain accepted only on the unscoped
Responses route for compatibility. They are not synthesized or advertised in
the Codex-formatted catalog. Other protocol routes use provider-scoped URLs
for explicit selection and do not interpret that suffix.

## Extended Azure verification (2026-10-31)

Omitting reasoning configuration returned `reasoning.effort: medium` on Responses
for all three models. Foundry slider initial selections are UI preferences and
are not used as service defaults. Chat Completions does not echo its effective
reasoning effort; the Hub selects medium explicitly when a default is needed.
All six model/endpoint combinations streamed `OK` as SSE and terminated with
`[DONE]` (Chat) or `response.completed` (Responses). All six correctly identified
a generated red PNG as red.

Forced `get_weather(city=Shanghai)` calls succeeded on both Grok endpoints, Luna Responses, and Sol Responses. Luna Chat also rejected tools under default
reasoning, but succeeded with explicit `reasoning_effort: none` (the Hub UI's
`off` option maps to this native value). Sol Chat rejected function tools with default
reasoning, recommending none; a follow-up with none was also rejected as an
unsupported effort. Therefore Sol tools must use Responses on this deployment.

Both GPT Chat endpoints accepted 128000 and rejected 128001 completion tokens.
Responses accepted both numbers, so parameter acceptance alone does not establish
the actual output length. Grok accepted 32768 and 32769 on both endpoints; its
32768 Foundry slider bound is removed from the Hub hard-limit metadata.

The public `capabilities.supports.tool_calling_by_endpoint` map records the
verified tool-call route support. Luna's Chat-only requirement is recorded in
`tool_calling_reasoning_effort_by_endpoint`; callers using Chat tools must
select none. Sol Chat is marked false because its advice to select none
contradicts the deployment's accepted reasoning values.

Raw sanitized extended probe results are saved in
`docs/verification/azure-2026-10-31-extended.jsonl`. No credential values are
included. A second forced-long-output probe with a 128-token cap terminated at
exactly 128 reported output/completion tokens for all six combinations, with
`finish_reason: length` or `incomplete_details.reason: max_output_tokens`. GPT
reasoning can consume the entire allowance before visible text is emitted.
