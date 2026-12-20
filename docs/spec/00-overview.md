# Overview Spec

## Product Scope

CURRENT: ai-proxy-hub is a Node/Express proxy with:

- Copilot-backed LLM routes for Anthropic Messages, OpenAI Chat-Completions,
  and OpenAI Responses.
- Azure OpenAI / Foundry-backed image generation/edit and OpenAI-compatible
  speech synthesis, plus an independent Azure AI Speech SSML route.
- API-key based user access for concrete `/api/*` routes.
- Explicit opt-in trusted-LAN mode for deployments where every caller is an
  operator and authentication/authorization is intentionally disabled.
- A browser user app under `/app`.
- An admin app under `/admin` for API-key management and usage reporting.
- SQLite-backed request/session storage under `server/data`.

TARGET: The provider-aware runtime currently supports `copilot`, `self-host`,
`openai-codex`, `azure`, and `deepseek` (see [provider routing](12-target-provider-routing.md)). The Codex provider is a ChatGPT subscription channel with native
Responses forwarding and a deliberately scoped Chat Completions compatibility
bridge.

## Component Map

The Pi Agent harness has one owner: the
[one-page spec 55](55-agent-workspace.md). It replaces the previous Agent
Workspace design; existing Hub features and the request-scoped search Agent
remain separate. Implementation status and boundaries are defined in that
owner spec; the deployed component map below is unchanged.

CURRENT:

| Component | Main files | Responsibility |
| --- | --- | --- |
| HTTP server | `server/src/server.ts` | Express app, sessions, static SPAs, route wiring, rate limits. |
| API keys and pricing | `server/src/auth.ts` | API-key storage, verification, pricing, cost calculation. |
| Admin auth/API | `server/src/admin.ts` | Admin login, CSRF, session epoch, key CRUD, stats APIs. |
| Copilot token | `server/src/token.ts` | GitHub token loading, Copilot token fetch, proxy endpoint allowlist. |
| Provider registry/catalog | `server/src/providers.ts`, `server/src/providerCatalog.ts`, `server/src/copilotModels.ts` | Provider ids, provider priority, aggregate `/api/v1/models`, Copilot, `self-host`, Codex, Azure, and DeepSeek catalog discovery. |
| Provider routing/forwarding | `server/src/providerResolver.ts`, `server/src/providerForwarder.ts`, `server/src/openaiCodexCompat.ts`, `server/src/proxy.ts`, `server/src/sse.ts` | Unscoped/provider-scoped LLM route resolution, native forwarding, the scoped Codex Chat bridge, SSE handling, usage extraction. |
| Media | `server/src/images.ts`, `server/src/speech.ts`, `server/src/azureSpeech.ts`, `server/src/azureSpeechSdk.ts` | Foundry image generation/edit and OpenAI-compatible speech, plus independent Azure AI Speech SSML synthesis with optional SDK word-boundary output. |
| Storage DB/stats | `server/src/db.ts`, `server/src/stats.ts`, `server/src/usage.ts`, `server/src/ttsHistoryStore.ts` | App DB schema, request log, aggregates, per-key usage API, durable per-key TTS history. |
| User SPA | `web/app/src/*` | Login by API key, chat, image generation/history, separate Foundry/Azure AI Speech TTS engines and history, usage view. |
| Admin SPA | `web/admin/src/*` | Key management, usage dashboard, session-backed admin fetches. |

## Provider Terminology

CURRENT: LLM and Extra provider IDs are centralized in the provider registry. Text models
come from provider catalogs; image and OpenAI-compatible speech models are
Azure OpenAI / Foundry deployment names. Azure AI Speech uses native voice
IDs and does not use a Foundry model catalog.
`/api/v1/models` returns the authenticated aggregate LLM catalog after API-key
auth.

TARGET: An LLM provider is an upstream that can provide a model catalog and
native same-protocol forwarding, or a narrowly defined compatibility adapter
when the upstream protocol is fixed and the public contract requires it. Extra
providers are the separate non-LLM services defined by the provider registry.
`copilot`, `self-host`, `openai-codex`, `azure`, and `deepseek` are LLM providers; keep this list
extendable.
Foundry image generation is not an LLM provider in this refactor.

## Deployment Access Modes

TARGET: The default deployment is authenticated: `/app` uses a user API key,
`/admin` uses an Admin session, and concrete API routes reject missing keys.

TARGET: `TRUSTED_LAN_MODE=1` is an explicit, high-risk deployment mode for a
localhost or firewall-protected trusted LAN where every caller is treated as an
operator. It removes user API-key authentication, Admin-session authentication,
and key capability/provider authorization. Browser and API requests use one
private internal owner for usage/ComfyUI persistence, receive every provider and ComfyUI
capability, and remain rate-limited by source IP. Input validation, path
containment, same-origin/CSRF defenses, audit logging, and global ComfyUI maintenance
locks remain active because they prevent accidental or cross-site mutation; they
are not caller permission checks.

TARGET: Delete `GUEST_MODE` completely. It is not an alias and cannot enable
unauthenticated access after this migration. A deployment that still contains
`GUEST_MODE=1` remains in authenticated mode unless it separately and
explicitly sets `TRUSTED_LAN_MODE=1`. New configuration, health payloads, UI
badges, and documentation use only the name `trusted-lan`. Trusted-LAN mode
must remain disabled for internet-facing deployments.

TARGET: Extra providers have their own access switches and remain separate from
LLM provider switches. Non-LLM features live under `/api/image`, `/api/tts`, and `/api/comfyui`; see
[provider access](01-runtime-auth-storage.md) for authorization.

## Architecture Boundary

CURRENT: Public APIs are compatibility surfaces, not a single universal model
API. The same key can see models from multiple protocol surfaces; clients must
call the route whose wire API matches the model.

TARGET: Preserve compatibility routes but insert two layers:

- A compatibility layer that accepts current unprefixed routes as lightweight
  URL syntax sugar, resolves the model to one provider by simple priority, then
  internally behaves as the equivalent provider-scoped route. It also
  aggregates proxy-owned resources.
- A provider-resolved layer that forwards to exactly one selected provider with
  no fallback or re-resolution after provider selection.

```mermaid
flowchart LR
  C["Clients"] --> P["Proxy-owned resources<br/>/api/v1/models<br/>/api/extra<br/>/api/usage<br/>/admin/api/*"]
  C --> U["Unscoped LLM routes<br/>/api/v1/messages<br/>/api/v1/chat/completions<br/>/api/v1/responses"]
  C --> S["Provider-scoped LLM routes<br/>/api/{provider}/v1/..."]

  U --> R["Compatibility resolver<br/>model + key + provider priority"]
  S --> V["Provider-scoped validation<br/>URL provider + key + model"]
  R --> L["Provider-resolved layer<br/>exactly one provider"]
  V --> L

  L --> CP["copilot native endpoints<br/>(saved credentials)"]
  L --> SH["self-host native endpoints"]
  L --> CX["openai-codex Responses + Chat bridge"]
  P --> DB["Local DB and diagnostics"]
  L --> DB
```

## Architecture Diagrams

TARGET: Repository diagrams are maintained as committed Mermaid source in
Markdown. Do not commit generated diagram images (PNG/SVG). Diagrams are
non-normative reference views: the owner spec owns behavior, and a diagram is
updated in the same change set whenever a runtime boundary, route, component,
or storage boundary changes.

TARGET: Diagrams use a two-tier split:

- Project-level canonical architecture lives in
  `docs/architecture/project-architecture.md`.
- Feature-level reference views live as inline Mermaid blocks in their owner
  spec (for example, the feature architecture and deployment topology
  diagrams in `24-hardware-monitor.md`).

TARGET: Render committed Mermaid top-down (`flowchart TB`) and use invisible
`~~~` link chains to keep sections in a compact vertical flow with short
node labels, so text stays legible at rendered width. Invisible links carry
no runtime meaning; they must not create rank cycles with real edges.

TARGET: Mermaid is chosen for committed diagrams because it renders natively
in GitHub Markdown and VS Code previews without a jar or local toolchain, and
a parse-plus-render gate catches syntax or layout errors before review.

Alternatives Not Chosen:

- **PlantUML**: rejected for committed repo diagrams because it has no native
  GitHub rendering and needs an extra local toolchain, so render errors are
  only visible when that toolchain runs. Its stronger layout control is not
  required given the two-tier split and the top-down rendering rule.
- **Committed generated images**: rejected because they drift from the
  committed source and duplicate the single source of truth.
- **ASCII diagrams**: rejected because they are not renderable and cannot be
  validated by the parse-plus-render gate.

## Protocol Rule

TARGET: New provider work should pass through requests to upstream endpoints
that natively support the same protocol and route shape. The one current
exception is the explicit `openai-codex` Chat Completions bridge, which is
an explicit structural adapter covered by contract tests. The proxy may add
auth, authorization, rate limiting, logging, timeout/error shaping, and safe
metadata extraction; it should not add broad implicit protocol translation.

## Proxy Invariant

TARGET: ai-proxy-hub is a protocol-preserving gateway, not a client-specific
parameter registry. After provider resolution, native request bodies and
end-to-end headers are forwarded without an allowlist, so a new client field
or provider header does not require a hub release.

TARGET: The forwarding boundary uses a minimal denylist only for proxy-owned
or unsafe transport data: caller credentials used to authenticate with the
hub, cookies, hop-by-hop headers, host/content-length fields regenerated by
the hub, browser-origin context, spoofable proxy-forwarding headers, and
proxy-owned response headers. The normative request-header exclusions live in
[`11-proxy-surfaces.md`](./11-proxy-surfaces.md#transparent-request-header-boundary).
Provider credentials are injected after this boundary. Native upstream
validation remains authoritative for unknown or provider-specific parameters.

TARGET: Compatibility adapters may translate only the structural fields needed
to bridge two different wire protocols. They must preserve unknown fields when
possible and must not silently drop them or maintain a per-client compatibility
allowlist. `/responses`, native Anthropic Messages, native Chat Completions,
and self-host native endpoints remain transparent forwarding surfaces.

TARGET: The legacy protocol-translation path is removed in this refactor. The
owner spec for that cleanup is `11-proxy-surfaces.md`.

## Data Ownership

CURRENT: ai-proxy-hub owns API keys, admin credentials, sessions, request logs,
usage aggregates, and public UI config. Upstream providers own their native
catalogs and inference responses.

TARGET: `/api/v1/models`, `/api/image/config`, `/api/tts/config`, `/api/comfyui/config`, `/api/usage`, `/admin/api/*`,
health, static app routes, and image routes remain proxy-owned. A provider's
native route with the same name must not override these compatibility contracts.

## Codex standalone search

The Hub-owned standalone search boundary is defined by
[`29-target-codex-client-web-search.md`](29-target-codex-client-web-search.md).
`codexSearch.ts` authenticates/resolves the public request; the pi-agent private
`/search` executor calls SearXNG without an SDK session or inference. Native
Responses forwarding remains unchanged.

## Server route declarations

Server route paths are declared as full external paths in `server/src/paths.ts`. Express routers are mounted at the root; path-scoped authentication, rate limiting, and router middleware retain their existing scope and order. API path groups use `/api/<group>` as their namespace; admin and non-API entry points use their own public roots. This is an internal organization rule and does not change public URLs or authentication.
