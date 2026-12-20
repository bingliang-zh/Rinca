# Proxy Surfaces Spec

## Copilot Token and Base URL

CURRENT: `getCopilotToken()` exchanges the saved GitHub OAuth token for a
Copilot token at `https://api.github.com/copilot_internal/v2/token`.

CURRENT: The Copilot token contains `proxy-ep`. The proxy converts that host
from `proxy.*` to `api.*`, validates the hostname ends in
`.githubcopilot.com` or equals `githubcopilot.com`, and caches it as the
Copilot base URL.

CURRENT: Copilot requests add editor/plugin/user-agent headers and
`Copilot-Integration-Id`.

TARGET: Move this behavior behind provider id `copilot`.

TARGET: Copilot token/base-URL failures should be detected during provider
availability/catalog refresh when possible and reflected in Copilot provider
metadata. Do not wait until a concrete Copilot route is called if the failure is
already knowable.

## Copilot Model Catalog

CURRENT: `getCopilotModelCatalog()` fetches `${baseUrl}/models`, caches it for
`COPILOT_MODELS_CACHE_MS`, accepts `raw`, `raw.data`, or `raw.models`, and
normalizes rows to include `id` and `object: "model"`.

CURRENT: `modelSupportsEndpoint(model, endpoint)` and `modelsForEndpoint()` use
the catalog row's `supported_endpoints`.

TARGET: The Copilot catalog becomes one provider catalog feeding the aggregate
`/api/v1/models`. Copilot row ids stay unchanged.

TARGET: Inject proxy-owned `provider: "copilot"` into all Copilot model rows.
If upstream ever returns a conflicting `provider` field, the proxy-owned field
wins and any preserved upstream value must be renamed or omitted.

## Copilot Route Paths

CURRENT:

| Public route | Copilot upstream route |
| --- | --- |
| `/api/v1/messages` | `/v1/messages` |
| `/api/v1/messages/count_tokens` | `/v1/messages/count_tokens` |
| `/api/v1/chat/completions` | `/chat/completions` |
| `/api/v1/responses` | `/responses` |

CURRENT: OpenAI surfaces on Copilot do not use a `/v1` prefix. The caller must
choose the exact endpoint path.

TARGET: Provider-resolved forwarding must carry both public path and upstream
path explicitly so shared forwarding code does not accidentally add or remove
prefixes.

## Anthropic Messages Surface

CURRENT: `proxyRequest()` resolves Claude model aliases and 1M variants before
calling Copilot. The legacy path used to sanitize Anthropic request bodies by
allowlisting known fields.

CURRENT: For Claude models, non-streaming responses are forwarded as JSON and
usage is read from `parsed.usage`. Streaming responses are forwarded as
Anthropic SSE while usage is extracted from `message_start` and `message_delta`.

CURRENT: For non-Claude models, `proxyRequest()` converts Anthropic Messages to
OpenAI Chat-Completions and converts the response/SSE back to Anthropic shape.

TARGET: Delete the non-Claude conversion path in this refactor. `/messages`
only forwards to a provider endpoint that natively speaks Anthropic Messages.
Copilot models that only support `/chat/completions` or `/responses` must use
those public surfaces instead; requests for them on `/messages` return
`model_not_allowed`.

TARGET: Remove model aliasing in the provider-aware target. Clients fetch exact
model ids from `/api/v1/models` and call APIs with those ids.

TARGET: Native Anthropic Messages forwarding preserves the complete request JSON
and all end-to-end request headers after the shared proxy denylist. Claude Code,
the Anthropic SDK, and future clients must not need separate hub-specific
header or parameter adapters.

## OpenAI Chat-Completions Surface

CURRENT: `handleOpenAIChat()` is a guarded passthrough to Copilot
`/chat/completions`.

CURRENT: It rejects unknown/endpoint-incompatible models with HTTP `400`:

```json
{
  "error": {
    "message": "Model 'x' is not supported on this surface. Allowed: ...",
    "type": "invalid_request_error",
    "code": "model_not_allowed"
  }
}
```

CURRENT: It mutates `max_tokens` into `max_completion_tokens` when the latter
is absent.

TARGET: Provider resolution replaces direct Copilot-only endpoint checks. Once
resolved, native forwarding should preserve request JSON and end-to-end headers.
Do not carry forward the `max_tokens` to `max_completion_tokens` alias in the
provider-aware target.

## OpenAI Responses Surface

CURRENT: `handleOpenAIResponses()` is a guarded passthrough to Copilot
`/responses`. It accepts models with `/responses` in Copilot
`supported_endpoints`.

CURRENT: Streaming and non-streaming handlers forward provider payloads and log
usage from OpenAI-style usage fields.

TARGET: The same public route can resolve to Copilot or `self-host`.

TARGET: Native OpenAI-compatible forwarding uses the shared transparent proxy
boundary. Unknown request parameters and provider response headers pass through
without client-specific allowlists; proxy authentication, hop-by-hop headers,
cookies, and proxy-owned headers remain boundary-controlled.

## Transparent Request Header Boundary

TARGET: Transparent forwarding preserves client-authored end-to-end headers,
including unknown extension headers, unless the proxy must own or remove them
for authentication, transport, routing, privacy, or security.

TARGET: Metadata created by an ingress CDN, load balancer, or reverse proxy is
not client-authored end-to-end metadata. It must be removed before every LLM
provider request. At minimum this boundary removes:

- All `cf-*` request headers, including `cf-connecting-ip` and `cf-visitor`.
- All `x-forwarded-*` request headers.
- `cdn-loop`, `forwarded`, `via`, `x-real-ip`, and `true-client-ip`.

Browser `Origin`, `Referer`, and `sec-fetch-*` context also belongs to the
client-to-Hub hop and is removed before provider dispatch. The Hub owns its
public CORS boundary; a native upstream must not mistake the Hub's App origin
for a browser directly accessing that upstream, or receive private App URLs.
This does not remove provider-owned authentication or unknown API extension
headers such as `Originator`.

This rule is provider-independent. Applying it only to OpenAI Codex would leave
the same identity leak and multi-proxy ambiguity on Copilot, self-host, and
Anthropic Messages routes. Provider-owned headers are merged after this shared
filter and remain authoritative where required.

TARGET: Provider response headers are still forwarded according to the response
denylist. An upstream `cf-ray`, for example, describes the provider response and
may remain useful for diagnostics; it is not the caller identity metadata that
this request-boundary rule removes.

## SSE Behavior

CURRENT: `openClientSseStream()` sets:

- HTTP status 200.
- `Content-Type: text/event-stream`.
- `Cache-Control: no-cache`.
- `Connection: keep-alive`.
- `X-Accel-Buffering: no`.

CURRENT: The proxy writes an opening frame before upstream first byte. It sends
keepalive frames only until upstream is attached. Client close destroys the
upstream stream.

TARGET: Provider-aware streaming for supported LLM surfaces should forward
chunks unchanged after any approved opening frame, parse usage only
opportunistically, and abort upstream on client disconnect.

TARGET: For OpenAI-compatible vLLM streams, write the same OpenAI opening
comment frame before upstream response as the existing OpenAI Chat/Responses
surfaces.

### Non-streaming Anthropic Messages liveness

TARGET: For a native self-host Anthropic Messages request whose caller sends
`stream: false`, the hub MUST force `stream: true` only on the upstream request
and aggregate the upstream Messages SSE back into one complete Anthropic
Message JSON object. This is a same-protocol transport optimization, not a
Messages-to-OpenAI translation.

The downstream response remains `application/json` and must contain exactly
one valid Message object after aggregation. Because an SSE ping would make the
JSON invalid, the hub keeps this JSON response alive with JSON-safe whitespace
chunks (including during prefill and decoding); it must never put SSE frames
inside the non-streaming JSON response. The hub may commit HTTP 200 before the
upstream response is available so the keepalive can cross intermediary idle
walls; a later upstream failure is represented by a JSON error object in that
already-committed response. That error object must retain the Anthropic
Messages shape (`type: "error"` with a nested Anthropic error).

The original request JSON and headers remain unchanged except for the
upstream-only `stream: true` override and the existing self-host attachment
normalization. Explicit `stream: true` callers continue to receive native
upstream SSE unchanged.

### Non-streaming Codex Responses liveness

The Codex upstream is an SSE transport even when the public caller sends
`stream: false`. The hub aggregates that SSE into the existing Responses
object (or Chat Completion adaptation) and keeps the downstream
`application/json` response alive with JSON-safe whitespace after a successful
upstream status is known. HTTP-level upstream errors such as 4xx/429 continue
to preserve their status; a later error inside an already-started 200 SSE
transport is represented in the JSON body because the keepalive has committed
the response. That fallback error body must use the OpenAI shape (a top-level
`error` object), never the Anthropic Messages `type: "error"` envelope.

## Image Upstream

CURRENT: `proxyImageRequest()` forwards to the configured Foundry endpoint's `/images`
with Bearer Foundry key. JSON generation requests delete `stream` and
`partial_images`. Multipart edit requests are forwarded with the original
content type and raw body.

CURRENT: Image result logging records image count in `outputTokens` and stores
metadata such as operation, size, quality, count, and output format.

TARGET: Image forwarding remains separate from provider-resolved LLM routing.

TARGET: Image/media config belongs in `/api/image/config` for now and must not be
mixed into LLM `/api/v1/models`.

TARGET: ComfyUI is a separate native media proxy under
`/api/comfyui/*`; its fixed routes, validation, response handling, and web
client contract are owned by `21-target-comfyui.md`. It must not be added to
the LLM provider resolver or translated into an OpenAI image/video protocol.
