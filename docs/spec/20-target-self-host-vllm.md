# Target `self-host` vLLM Spec

Status: Draft target design. This file covers vLLM-specific provider behavior.

## Provider Configuration

TARGET: Configure one or more endpoints from the Admin LLM settings screen. Each
managed endpoint stores a name, base URL, optional bearer key, and an internal
enabled flag. The Admin settings flow treats managed endpoints as enabled by
default and does not expose a per-endpoint enable switch. A legacy single
endpoint may still be supplied with:

```env
SELF_HOST_BASE_URL=http://127.0.0.1:8000/v1
```

Rules:

- New endpoints and endpoints saved from Admin settings are always written with
  `enabled = 1`. The persisted flag remains for compatibility with existing
  API callers, diagnostics and hardware-monitor bindings.
- The provider is absent when there are no enabled managed endpoints and the
  legacy URL is empty.
- Each enabled managed endpoint is configured even if currently unavailable.
- Fetch `${endpoint.baseUrl}/models` for each managed endpoint; detect route
  and model capabilities independently.
- Models with the same id across endpoints are merged publicly, while routing
  selects an endpoint that supports the requested public path. Supported paths
  are a union, but shared safety metadata is conservative: `max_model_len` is
  the lowest valid value among current alternatives; endpoint-specific
  reasoning/image capabilities are merged per path and intersected when more
  than one alternative can serve that path; top-level capability values must
  be safe for the default-dispatched path. Endpoint diagnostics retain each
  upstream's unmerged raw catalog.
- `SELF_HOST_BASE_URL` remains a legacy single-endpoint fallback.
- Do not support env fallback for model names, ids, or context window.
- Use each valid row's `id` as public model id.
- Strictly require `max_model_len` as the context window source.
- If required model metadata is missing, treat that row as invalid for this
  provider rather than inventing fallback values.

The `self-host` vLLM service is not controlled by the ai-proxy-hub deployment,
but it is controllable by the operator and should match this contract exactly.

```mermaid
flowchart TD
  B["Managed endpoints + SELF_HOST_BASE_URL fallback"] --> C{"Any enabled endpoint?"}
  C -- "no" --> A["Provider absent"]
  C -- "yes" --> M["Fetch each endpoint /models"]
  C -- "yes" --> O["Discover native routes per endpoint"]

  M -- "fails" --> U["Configured but unavailable"]
  M -- "valid rows" --> V["Keep rows with id and max_model_len"]
  O --> E["Confirm supported endpoint paths"]
  V --> E
  E --> G["Expose rows in /api/v1/models when available and key allowed"]
  E --> F["Forward selected calls to matching native paths"]
  F --> N{"self-host /responses?"}
  N -- "yes" --> S["Normalize self-host Responses input (roles, custom tools, reasoning strip)"]
  N -- "no" --> P["Preserve request body"]
  S --> X["Dispatch to native vLLM route"]
  P --> X
  U --> D["Skip aggregate rows; explicit selected calls return 502"]
```

## Endpoint Support

TARGET: Prefer explicit per-model endpoint metadata if vLLM exposes it later.
Current vLLM text-generation rows generally do not include reliable per-model
endpoint lists, so valid text-generation rows may advertise the vLLM text
generation routes the proxy supports:

- `/responses`
- `/chat/completions`
- `/messages` only when the loaded vLLM server exposes a compatible route.

TARGET: OpenAPI route discovery, when available, proves server route
availability. It does not by itself prove per-model support.

TARGET: Advertise `/responses` only after route availability is confirmed.

### TensorFold V4.1 Compatibility Boundary

The V4.1 deployment's external compatibility sidecar, not Hub code, owns
Codex namespace/custom-tool and reasoning-replay adaptation. Its stable
client and tunnel port remains 8888; TensorFold's native HTTP listener uses
8080. LAN and production Hub endpoints retain `/v1` on port 8888. The adapter
stays under the TensorFold service's `ops/openai-compat/` backup scope. Hub
continues forwarding Responses as Responses without protocol conversion.

## Reasoning Capability and Forwarding

TARGET: `self-host` is a vLLM/OpenAI-compatible provider and has
vLLM-specific reasoning behavior. ai-proxy-hub should preserve the proxy
principle: it publishes the vLLM reasoning options it can prove or define by
contract, and forwards the user's selected reasoning fields in the native vLLM
request shape. It must not translate between protocols.

TARGET: vLLM `/models` is not expected to expose per-model reasoning options.
`self-host` reasoning capabilities are therefore derived from the deployed
server itself: when vLLM route/schema discovery proves that the loaded server
accepts native protocol-level reasoning fields, every model served by that
route advertises the discovered reasoning efforts. The hub must not require a
per-family manual verification step when the operator adds or changes a
self-host deployment; the server's own OpenAPI schema is the source of truth
for which reasoning fields that deployment accepts.

TARGET: When vLLM route/schema discovery confirms `/responses` support with
`reasoning.effort`, or `/chat/completions` support with `reasoning_effort`, or
`/messages` support with `output_config.effort`, valid `self-host` model rows
served by that route are enriched with:

```ts
capabilities: {
  supports: {
    reasoning_effort: ["minimal", "low", "medium", "high", "xhigh"]
  }
}
```

The advertised effort list preserves discovered reasoning tiers, but native
`none` is represented in the UI as the canonical `off` option because it
disables thinking. `off` maps back to native `none` only on endpoints whose
catalog or deployed compatibility mapping confirms support. Explicit
model/endpoint capability metadata takes precedence over a generic deployment
schema. Schema discovery is a deployment-scoped parameter contract, not proof
that each checkpoint changes its reasoning behavior. The catalog must not
claim per-model behavioral verification.

The Hub never infers a default effort from a model family, selects the highest
available effort, or adds a generic standard list. Only a valid upstream
`default_reasoning_level` is published; missing defaults remain missing. Codex
uses the same facts through the format-only adapter owned by
[the public catalog contract](10-public-api.md). Installer recommendations are
explicit client preferences and never enrich runtime capability metadata.

Qwen3.8 can disable thinking by rendering with
`chat_template_kwargs.enable_thinking=false`. The current Rebecca vLLM
Responses adapter does not expose that template kwarg and passes
`reasoning.effort=none` to the template instead; the stock template then
rejects it even though the generic OpenAPI schema advertises `none`. The
Rebecca deployment therefore uses a local vLLM compatibility patch that maps
`reasoning.effort=none` to `enable_thinking=false` for both rendering and
response parsing. The patch is retained so a client that selects UI `off`
(including Codex off-reasoning configuration) reaches the Qwen3.8
non-thinking branch. The catalog exposes that native mapping as `off` for the
Qwen3.8 Responses endpoint.

TARGET: When a client calls `/api/self-host/v1/responses` or an unscoped route
that resolves to `self-host` Responses, ai-proxy-hub forwards the request JSON
unchanged. A selected reasoning effort is represented by the client as:

```json
{ "reasoning": { "effort": "<effort>" } }
```

TARGET: When vLLM route/schema discovery confirms `/chat/completions` support
with `reasoning_effort`, valid `self-host` Chat-Completions calls may use the
native field:

```json
{ "reasoning_effort": "<effort>" }
```

vLLM Chat-Completions may also support request fields such as
`include_reasoning` and `thinking_token_budget`. ai-proxy-hub forwards those
fields unchanged when clients send them. The first web UI tranche only exposes
effort selection unless a later spec adds budget controls.

TARGET: When vLLM exposes `/messages`, Anthropic-style adaptive thinking fields
are accepted as native Messages request fields for that route:

```json
{
  "thinking": { "type": "adaptive" },
  "output_config": { "effort": "<effort>" }
}
```

ai-proxy-hub forwards this body unchanged. The first web UI tranche must not
translate an effort into `budget_tokens`.

TARGET: UI `off` on a `self-host` `/messages` route is the Anthropic-native
disabled value, not an omitted field:

```json
{ "thinking": { "type": "disabled" } }
```

Omitting `thinking` means the engine's own default and is not a spelling of off.
Off is available only where the endpoint declares a `none` tier, and an endpoint
that declares no reasoning tiers receives neither `output_config.effort` nor
`thinking`; that endpoint's compatibility layer drops a standard field its engine
cannot consume. See [the engine compatibility layer](60-engine-compat.md),
"Standard Request Contract".

CURRENT: Some newer Claude Code clients send attached files as Anthropic
`document` content blocks, while the deployed self-host Messages validator may
accept only string content or an older content-block union. Immediately before
dispatching a self-host `/messages` request, ai-proxy-hub applies a narrow
same-protocol compatibility normalization:

- inline text documents become `text` blocks with their text preserved;
- base64 documents with textual media types are decoded into `text` blocks;
- URL or non-text base64 documents become visible `text` placeholders and are
  never fetched or decoded as arbitrary binary data; and
- all other content blocks, routes, and providers remain unchanged.

This normalization does not synthesize an Anthropic Messages route from another
protocol and does not change the public endpoint contract. It exists only to
prevent an upstream self-host validator from rejecting an otherwise valid
Claude Code attachment request.

CURRENT: Codex Responses clients send instruction messages in the native
Responses `input` array with `role: "developer"` (the Responses system-prompt
slot; official API semantics give `developer`/`system` instructions precedence
over `user` role content), alongside a top-level `instructions` string
("You are Codex, a coding agent."). The deployed self-host Responses adapter
accepts the same Responses wire shape but its vLLM message validator is strict
about where the system prompt lives: it accepts a leading `system` input
message only when no `instructions` field is present and rejects `developer`
with `Unexpected message role`. Forwarding the Codex body with a naive
`developer` to `system` rewrite therefore produces an upstream
`System message must be at the beginning.` 400 on the Qwen NVFP4 deployment
(`responseBytes` 113) while the DeepSeek V4 Flash adapter tolerates it; either
way the Codex client reports a disconnected stream. Immediately before
dispatching a self-host `/responses` request, ai-proxy-hub applies a narrow
same-protocol compatibility normalization:

- when the body carries a non-empty top-level `instructions`, every leading
  `developer`/`system` input message that has extractable text is folded into
  that `instructions` string (its text blocks appended with `\n\n`
  separators) and removed from `input`, so the adapter receives exactly one
  system prompt in the slot it validates; a leading instruction message with
  no extractable text stops the fold and keeps the remainder unchanged;
- otherwise (`instructions` absent), only `input` items whose role is
  `developer` are mapped to `system`, which the adapter accepts as a leading
  system message.

User, assistant, tool, `additional_tools`, and all other fields remain
unchanged apart from the system-prompt relocation described above. Folding is
a pure relocation of the same system-prompt content between the
`instructions` slot and the `input` array, not a rewrite of meaning. This is
an upstream self-host compatibility shim, not a conversion between public
protocols, and it must not apply to Copilot or OpenAI Codex provider routes.

CURRENT: Clients that replay a Codex/OpenAI conversation (e.g. after a
mid-session model switch) re-send assistant `reasoning` input items with the
`encrypted_content` blob exactly as the minting endpoint returned them. A blob
is sealed to the endpoint that minted it (e.g. the Codex backend behind the
relay), and the self-host vLLM upstream cannot decrypt or use it; it rejects
the request with HTTP 400 "Encrypted content is not supported.". Immediately
before dispatching a self-host `/responses` request, ai-proxy-hub drops ONLY
the `encrypted_content` field from `input` items. Every other field
(`type`, `id`, `summary`, `content`, `status`, ...) and the item itself are
preserved, a body without the field is forwarded unchanged, and no other
route, endpoint kind, or provider is affected.

> PROJECT-INTERNAL (not user-facing): Codex uses the Responses API through
> this self-host surface. Its multi-turn input emits Responses-standard
> block-list `content` (`input_text` for user, `output_text` for assistant)
> and, in later turns, `reasoning` items. Native vLLM Responses adapters only
> accepted these shapes from **v0.21.0** onward (`input_item_parsing`, upstream
> PR #41355), which accepts standard block-list message content and
> auto-synthesizes ids for `reasoning` input items. Older adapters reject them
> with a Pydantic 400 that the Codex client reports as a misleading
> "stream disconnected before completion". **Codex therefore requires a
> self-host vLLM at or above 0.21.0**; rebecca deploys v0.29.0 (cu130).
> The block-list collapse shim that previously worked around this in the proxy
> was removed when that minimum became satisfiable; the instructions/role
> folding above is retained for compatibility with mixed/older deployments
> and strict chat templates.

CURRENT: The deployed self-host vLLM (v0.29.0) Responses adapter validates
replayed `input` items strictly: a `reasoning` item is accepted only in the
narrow `{ type: "reasoning", id, summary }` shape — a bare
`{ type, id }` item or one carrying `encrypted_content`, `content` (e.g. the
local model's own `reasoning_text` shape) or other payload fields fails its
Pydantic validation with a 400 — and Codex `custom_tool_call` /
`custom_tool_call_output` items crash its chat-mapping path with an internal
`KeyError` that surfaces as HTTP 500 `{"error":{"message":"'role'"}}` (which
the Codex client reports as "stream disconnected before completion: 'role'").
Both shape families arrive whenever a client replays a Codex/OpenAI
conversation after a mid-session model switch. Immediately before dispatching
a self-host `/responses` request, ai-proxy-hub applies two narrow same-protocol
normalizations on top of the existing ones:

- every `reasoning` input item is removed from `input` (its encrypted blob,
  summary and reasoning text are dropped with the item — none of them is
  recoverable by a self-host upstream anyway); and
- each `custom_tool_call` item is re-shape-cast to the equivalent Responses
  `function_call` item (`{ type: "function_call", ... }` with `call_id`, the
  tool `name`, and `arguments` set to the original `input` string verbatim or
  to its JSON serialization when `input` is an object), and each
  `custom_tool_call_output` item to `function_call_output`
  (`{ type: "function_call_output", call_id, output }` with a non-string
  `output` JSON-serialized).

`call_id`/`id` and the tool names are preserved so call/result pairs keep
matching; every other input item, the top-level `tools` array, and every other
field are forwarded unchanged, and a body without affected items is returned
unchanged. The `encrypted_content` field strip above is retained as defense in
depth (e.g. for non-reasoning items such as `compaction`). These shims exist
only so replayed Codex conversations reach the strict self-host adapter; they
must not apply to Copilot or OpenAI Codex provider routes.

CURRENT: The mirror direction has its own strict endpoint. When the same
conversation that just ran over a self-host leg is continued back on the
routed OpenAI Codex provider (mid-session switch self-host -> gpt), the
client re-sends the whole transcript and the OpenAI input schema rejects two
self-host leg shape families: a `reasoning` item carrying a non-empty
`content` array (the local model's `reasoning_text` shape) 400s as
"Invalid 'input[N].content': array too long. Expected an array with maximum
length 0, but got an array with length 1" (reproduced 2026-09-15 by
session `01a0a553...`; the self-host adapter persists such reasoning with
`summary: []` plus a `content` array), and a `function_call_output` whose
`output` uses legacy, non-native content blocks (the self-host Responses
adapter can complete tool outputs that way). Native Responses tool outputs
accept strings or arrays of `input_text`, `input_image` and `input_file` blocks;
those arrays are not legacy output and must remain structured. Immediately
before dispatching a routed `openai-codex` `/responses` request,
ai-proxy-hub applies the mirror shims:

- on every `reasoning` input item the non-empty `content` /
  `pending_content` fields are removed, keeping `type`, `id`, `summary`,
  `status` and — critically — `encrypted_content`, so OpenAI-minted sealed
  reasoning is replayed verbatim (it is the only replayable payload that
  leg's model can decrypt); and
- native `function_call_output.output` strings and content arrays (including
  empty arrays) are forwarded unchanged, preserving block order, image/file
  payloads, detail levels and metadata. A native content array contains only
  `input_text`, `input_image` or `input_file` blocks. Images must never become
  Base64 text through blanket stringification;
- legacy arrays are flattened by joining their textual blocks (other blocks
  are JSON-serialized), and other non-string values are JSON-serialized. This
  fallback is not a validator or a cross-protocol converter.

A body without affected items is returned unchanged; no other field of the
request is touched. The native multimodal contract follows the [OpenAI function
calling guide](https://developers.openai.com/api/docs/guides/function-calling#formatting-results). These shims apply to the `openai-codex` Responses
routes only (self-host routes keep their own strip/conversion chain and
Copilot is untouched), and the self-host shims above apply only to
`self-host` routes — the two directions must stay separate because what is
destructive on one endpoint is replayable on the other.

CURRENT: Upstream failures on this surface can still be relayed in-band because
the proxy commits the client SSE stream before the upstream call. The Codex
Responses client only classifies `response.failed` / `response.incomplete`
events, so a bare non-classifiable error frame surfaces as a misleading
"stream disconnected before completion: stream closed before response.completed".
Override-aware synthesized in-band failures on OpenAI protocol surfaces use the
standard `response.failed` event shape (`response.error.message` /
`response.error.code`), preserving upstream `event: error` /
`response.failed` frames verbatim when the upstream emitted them.

TARGET: If multiple endpoints are advertised for a `self-host` model, the
top-level `capabilities.supports.reasoning_effort` exposed on the model row
must be safe for the frontend's default endpoint dispatch. Endpoint-specific
`reasoning_effort_by_endpoint` and `input_images_by_endpoint` metadata is
authoritative for clients that choose a protocol surface. When multiple
current endpoint alternatives can serve the same path, publish only capability
values that every such alternative supports. Top-level reasoning values are
the intersection of paths with declared reasoning support, and top-level image
support describes the default-dispatched path; do not claim a capability merely
because the first configured endpoint supports it when another alternative for
that same path does not.

TARGET: Client installers do not read vLLM's generic OpenAPI schema directly.
They use the authenticated Hub catalog and its endpoint-specific facts. Codex
uses the format adapter defined in [the public catalog contract](10-public-api.md),
not a fixed model-capability snapshot. Explicit installer startup preferences
must not override runtime metadata.

## Provider-Scoped Forwarding

TARGET: vLLM forwarding should share provider resolution, authorization,
logging, timeout, and streaming helpers across the supported LLM inference
surfaces. It should not expose arbitrary vLLM routes in the first tranche.

TARGET:

- Support only the approved model-scoped `POST` inference routes first, in both
  unscoped `/api/v1/...` form and provider-scoped
  `/api/self-host/v1/...` form.
- Treat the unscoped form as URL syntax sugar only: resolve provider first,
  then execute through the same provider-scoped/provider-resolved code path.
- Require a JSON body with `model` for supported JSON routes.
- Preserve request JSON and stream behavior where possible, with only the
  explicitly documented same-protocol compatibility normalizations above.
- Map selected-provider public paths to the matching native vLLM path.
- Return the approved route-unavailable error when the selected provider does
  not expose a supported route.

TARGET: `/messages/count_tokens`, `/completions`, `/embeddings`,
`/audio/transcriptions`, `/audio/translations`, `/tokenize`, and
`/detokenize` are deferred until a later spec names a real caller and exact
request/usage contracts.

## Reserved Routes

TARGET: Provider forwarding must not override proxy-owned routes:

- `/api/v1/models`
- `/api/usage/*`
- `/api/image/*`
- `/api/{image,tts,comfyui}/config`
- `/health`
- `/admin`, `/admin/*`, `/admin/api/*`
- Static `/app` routes

TARGET: vLLM native `/usage` is not exposed as ai-proxy-hub `/api/usage`.

TARGET: Do not add provider-native diagnostic passthrough in this tranche.
Keep provider-native ops outside ai-proxy-hub.

## Availability

### Shared discovery state

This section owns the Detect/Verify state contract for managed self-host
endpoints.

`GET /api/v1/models` is the authoritative public projection of available
models. Admin diagnostics, forwarding and agent eligibility consume the same
server catalog, with their existing permission and capability filters. Admin
must not maintain a second definition of model availability. An unrestricted
Admin view can include models a restricted API key cannot use; that is an
authorization difference, not a conflicting catalog.

Keep configuration, discovery and verification distinct:

| State | Meaning | Effect on public models |
| --- | --- | --- |
| Disabled | Operator excluded the endpoint | No rows from this endpoint, even if a manual probe succeeds |
| Unchecked | No current discovery for this configuration | Discover before publishing rows |
| Ready | Current discovery contains valid models with callable public routes | Publish those rows when enabled and key permitted |
| Empty | Discovery succeeded but yielded no valid callable models | Publish no rows; never label Ready |
| Offline | Current discovery failed | Publish no rows from this endpoint |
| Verification result | Latest explicit inference attempt for a model and route | Show separately; refresh discovery through the shared catalog |

1. Saved endpoint Detect reads the saved configuration by id, performs a fresh
   discovery and commits its result before replying. Success, empty results
   and failure all replace that endpoint's current discovery. Rebuild the
   self-host aggregate from current eligible endpoint results, retaining
   unrelated endpoints and subscription catalogs. The next Admin/catalog/
   resolver read must observe the committed result without a second Detect
   or waiting for the ordinary five-minute cache expiry.
2. Draft Detect is explicitly a configuration preview. An unsaved URL or key
   must never replace the saved endpoint's live routes, even when the draft
   contains its id. The UI labels this action as a test of unsaved settings.
   Apply saves and discovers the new configuration before displaying its
   live result. Ordinary saved-endpoint Detect uses an id-specific action,
   distinct from the draft-preview API.
3. Admin settings does not expose a per-endpoint enable switch: managed
   endpoints are enabled when created or saved from that screen. Detect is
   still a discovery action, not an enable action. A disabled but reachable
   endpoint created by an older API client may remain visibly Disabled until it
   is saved from Admin settings, which re-enables it.
4. Global Detect runs the same discovery/commit primitive for enabled
   endpoints. Disabled endpoints remain present in diagnostics with an
   explicit exclusion reason. Legacy environment fallback applies only when
   there are no managed records, never when managed records are all disabled.
5. Verify performs fresh discovery using the shared primitive, then one
   explicit inference attempt for the selected model and route. Store and
   expose its outcome, target, timestamp and error as a verification result
   shared by endpoint and parent views. Reconcile discovery after a failed
   inference attempt so reachability changes reach the public catalog. A
   quota, input or route-specific inference error is not sufficient evidence
   to remove every model or route from an otherwise discoverable endpoint.
   Verification never synthesizes a model absent from discovery or enables
   an endpoint. A successful Detect means discovered availability, not proof
   that every possible inference request will succeed.
6. Historical successful model metadata may remain internally for ownership
   diagnostics and existing resolver errors, but must be separate from current
   available rows/counts. Endpoint, parent and public catalog available-model
   lists cannot silently show this history as current. Duplicate models use
   only currently eligible route alternatives; failure of one endpoint does
   not remove a healthy alternative or retain a failed alternative.
7. Catalog refreshes use per-endpoint configuration generations and request
   ordering. Late responses from an older Detect, edited URL/key, disable or
   delete cannot resurrect outdated routes or overwrite newer results.
   Updating one endpoint must not extend unrelated endpoints' freshness. A
   matching endpoint refresh may be shared by Preflight, Admin Detect, Verify,
   and catalog reads, but the upstream task is not owned by any one caller's
   `AbortSignal`: cancelling one waiter detaches only that waiter and cannot
   cancel or corrupt the shared discovery for other callers.
8. All completed saved Detect/Verify/configuration actions invalidate the
   relevant browser views and load the shared server state. Dialog results
   are details of the action, not independent availability flags. In-flight
   older UI reads cannot overwrite newer results. Open Admin and App views
   revalidate on catalog-change notification and on focus/reconnection; use
   bounded periodic revalidation as cross-client fallback (at most 30 seconds
   for visible clients). Notifications carry invalidation only; each client
   reloads its authorized projection. Preflight reports stay timestamped
   historical reports and are not rewritten by a later manual Detect.
9. Detection responses expose the discovery state explicitly. `ok` means the
   probe completed successfully, so both `ready` and `empty` return `ok: true`;
   `available` is true only for `ready`, and transport/discovery failures return
   `ok: false`, `available: false`, and `discoveryState: "offline"`.

Acceptance/TDD cases, using controlled upstreams:

- Seed an offline cached endpoint, restore it and run saved Detect: the
  endpoint, parent, `/api/v1/models` and resolver all expose the same newly
  discovered model immediately, without another forced discovery.
- Reverse that sequence: failed or empty Detect removes current rows in all
  projections while preserving useful historical diagnostics separately.
- Verify recovery/failure updates shared discovery and shared verification
  details; a model-specific inference failure cannot mark unrelated routes
  or models offline.
- Disabled Spark2 can be probed but stays excluded and visibly Disabled;
  enabling it discovers and publishes its model. All managed endpoints
  disabled cannot activate a populated `SELF_HOST_BASE_URL` fallback.
- An edited draft's successful probe cannot publish its unsaved URL/key;
  Apply does publish the saved configuration after discovery.
- Two endpoints sharing a model preserve the healthy route after the other
  fails. Conflicting context/capability metadata is conservatively merged, and
  refreshing one endpoint does not re-probe or renew unrelated state.
- Controlled out-of-order completions, including an edit/disable/delete
  during Detect, cannot roll back current state or resurrect a removed route.
- Cancelling Preflight while it shares endpoint discovery with saved Detect or
  Verify rejects only the Preflight waiter; the saved action still commits.
- DOM tests cover endpoint actions updating parent lists and counts, default
  enabled writes without an enable control, disabled/empty/offline labels,
  verification details, and
  navigation/focus refresh. API tests compare Admin rows with the public
  catalog under both unrestricted and restricted keys. Browser verification
  repeats the Spark2 interaction and checks an already-open model selector.

TARGET:

- Configured provider unavailable during catalog fetch is skipped from public
  aggregate `/models`.
- Explicit requests to a model owned by an unavailable provider return
  `502 provider_unavailable`, not `model_not_allowed`.
- Public partial-success responses do not include warning fields.
- Admin provider API may show availability diagnostics.

TARGET: Keep a stale successful catalog for internal model display/resolution
context, but mark the provider unavailable. Public aggregate `/models` still
returns only available provider rows. Actual provider-scoped forwarding to the
unavailable provider returns `502 provider_unavailable`.

TARGET: Optional Pi/vLLM browser-agent eligibility is exposed only by the
separate `GET /api/agent/models` route owned by
`22-target-web-search-adapter.md`. It does not enrich `/api/v1/models`, change
this document's native endpoint advertisement, or imply hosted Responses
search.

Reasoning enums composed with `anyOf`/`oneOf` retain the union of declared
string values; `allOf` applies their intersection. Explicit model metadata
(including an empty endpoint list) overrides the generic deployed schema.
