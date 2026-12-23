# Pi Agent Web Search Runtime Spec

Status: Approved target design; implementation is authorized on the dedicated
feature branch. Web search is a required capability and defaults on whenever
its runtime capabilities are healthy.

This document owns ai-proxy-hub's Pi-backed web-search agent behavior. Native
provider forwarding remains owned by `10-public-api.md`,
`11-proxy-surfaces.md`, and `12-target-provider-routing.md`. Self-host vLLM
catalog and route behavior remain owned by `20-target-self-host-vllm.md`.
Admin preflight presentation and job semantics remain owned by
`42-admin-preflight.md`; deployment mechanics remain owned by `deploy/SPEC.md`.

## Scope

TARGET: Add a stateless local agent layer for the browser Chat page.
The agent uses Pi's SDK to run one request-scoped, bounded model/tool loop
against any authorized catalog model with a supported native inference route. Self-host
models use their resolved inference endpoint; hosted providers use the Hub's
own provider route as an internal relay. The agent uses the `pi-web-access`
extension for SearXNG-backed web search.

This feature is a browser Chat feature only. It adds separate `/api/agent/*`
surfaces but does not add fields to, remove fields from, or otherwise change
the request, response, or streaming contracts of any existing public API,
including `GET /api/v1/models` and the native Messages, Chat-Completions, and
Responses routes.

Pi is both:

- a pinned dependency in the repository's pnpm workspace, so its version,
  bridge, policy extension, tests, and container build are managed with the
  rest of ai-proxy-hub; and
- a separate runtime service, so it has an independent process, health state,
  restart policy, and failure boundary.

Adding a workspace package does not make it a host process or give it automatic
restart behavior. The Docker Compose service is the deployed runtime and is
visible in `docker ps`.

## Terminology

- **Browser conversation** is the one user-visible Chat history entry. It
  becomes started when its first user turn is submitted.
- **Web search on** (`default` internally) is the Pi-backed Chat path. It
  exposes the reviewed tools and combines the optional user system prompt
  with the fixed server-owned search prompt on the backend.
- **Web search off** (`custom` internally) is the existing native-protocol
  Chat path without tools. Both paths keep the same user system prompt
  editable and apply its current value per submitted turn.
- **Context checkpoint** is a bounded model-generated summary of an older
  completed transcript prefix. It is returned to and stored by the browser,
  identifies how many visible history messages it covers, and is resubmitted
  with every later agent request until replaced by a newer checkpoint.
- **Canonical context** is the optional context checkpoint plus the validated
  uncompacted user/assistant history tail and bounded source references
  supplied by the browser on every agent request. It is the sole model-facing
  cross-turn conversation context.
- **Request-scoped Pi session** is an in-memory `SessionManager` and
  `AgentSession` created for one user turn, seeded from canonical context, and
  discarded when that turn ends.
- **Transient turn state** is non-semantic server memory used only for active
  turn serialization, cancellation, event delivery, and short-lived
  idempotency.

There is no persisted server-side Pi conversation and no second user-visible
“Pi conversation.” `conversation_id` identifies browser work for transient
coordination; it does not select hidden model context.

## Goals

- Give the browser Chat page two explicit, mutually exclusive modes: a default
  Pi-backed tool mode for every authorized provider/model with a callable Chat
  Completions route and a
  tool-free custom-system-prompt mode that retains the existing native Chat
  dispatcher.
- Make a new turn have the same request semantics whether the Pi runtime is
  cold or warm and whether transient state from an earlier turn still exists.
- Keep ordinary Chat usable when Pi, SearXNG, or the agent model is unavailable.
- Keep the existing public Messages, Chat-Completions, and Responses routes
  transparent and same-protocol.
- Pin the Pi and extension versions in `pnpm-lock.yaml`; never install `latest`
  during container startup.
- Allow only bounded SearXNG search in the first release. The model must not
  gain shell, filesystem, arbitrary fetch, browser, GitHub clone, Cookie, PDF,
  video, or unrestricted network tools.
- Stream assistant text and search lifecycle to the browser and preserve
  cancellation.
- Keep long conversations usable through an automatic, browser-owned context
  checkpoint without creating hidden server conversation state.
- Aggregate all model calls made for one user turn into one Hub usage result.

## Non-goals

- Changing the native provider protocols or exposing the private bridge as a
  public provider. Hosted models are relayed through the existing Hub routes;
  the bridge itself remains private.
- Changing or translating `/api/v1/messages`,
  `/api/v1/chat/completions`, `/api/v1/responses`, or their provider-scoped
  equivalents.
- Granting a model access merely because its provider is known: discovery still
  requires the caller's provider permission and the selected native route.
- Letting arbitrary API clients submit Pi extensions, tools, developer
  instructions, provider URLs, or model credentials to the Pi bridge. The
  optional bounded `system` field supplements, never replaces, the Hub-owned
  search prompt and cannot change the executable tool policy.
- Forking or patching Pi or `pi-web-access`.
- General web browsing, page fetching, non-image file attachments, local code
  execution, or long-running autonomous tasks.
- Reconstructing or resuming Pi's native JSONL session format.
- Reconstructing native inline citations. The first release shows deduplicated
  search-result references and preserves model-authored Markdown links, but
  does not claim that the model used every displayed result as a citation.

## Pinned Runtime

TARGET: Add `deploy/pi-agent/` as a private pnpm workspace package. It owns:

- the internal HTTP-to-Pi-SDK bridge;
- the Hub-owned search policy extension;
- checked-in Pi and `pi-web-access` configuration;
- its Dockerfile, health command, unit tests, and fake-service integration
  tests.

The initial dependency contract is:

| Component | Required version |
| --- | --- |
| Node.js | `>=22.19.0`, Node 22 runtime |
| `@earendil-works/pi-coding-agent` | exactly `0.84.2` |
| `pi-web-access` | exactly `0.24.1` |

Package ranges must not use `^`, `~`, tags, Git branches, or unpinned URLs. The
container build runs `pnpm install --frozen-lockfile`; container startup does
not install or update packages. Upgrades are ordinary reviewed dependency
changes with focused SDK/tool-policy tests.

The upstream packages are consumed without source patches. ai-proxy-hub may
load its own policy extension through Pi's documented extension interface; that
extension is Hub code, not an upstream fork.

## Architecture and Failure Boundary

```mermaid
flowchart LR
  B["Browser Chat<br/>checkpoint + history tail + new input"] -->|"POST /api/agent/chat<br/>SSE"| H["ai-proxy-hub"]
  H -->|"private authenticated request<br/>resolved endpoint + model"| R["Pi SDK bridge<br/>separate container"]
  R -->|"new in-memory session per turn"| P["Pi AgentSession"]
  P -->|"OpenAI-compatible tool calls"| V["resolved provider route<br/>self-host or Hub relay"]
  P --> W["pi-web-access"]
  X["Hub policy extension"] -->|"validate every tool call"| W
  W -->|"provider forced to searxng"| S["SearXNG"]
```

TARGET: The browser never connects to the bridge. The Hub authenticates the
caller, resolves the exact provider endpoint/model (direct self-host or a
Hub-owned provider relay), enforces provider permission, and sends an internal
request to the bridge. Browser fields can
select only a public model row returned by `/api/v1/models` that also appears
in `GET /api/agent/models`; they cannot provide an upstream URL, API key,
extension path, or Pi option.

TARGET: The bridge listens only on the instance's private Compose network and
requires a per-instance internal bearer secret on every non-health request. It
has no host port. The Hub passes the already-resolved endpoint descriptor and
credential in memory; the bridge must not persist or log that credential.

TARGET: The bridge is PID 1 in its container. It initializes the pinned Pi SDK,
immutable resources, extensions, and provider machinery once where the SDK
permits safe reuse. It creates a fresh in-memory Pi session for each accepted
turn and owns abort, error collection, cleanup, and process-level fatal-state
handling. A turn failure is never silently replayed. Repeated bridge-internal
fatal initialization failure causes the bridge to exit nonzero so Docker can
apply `restart: unless-stopped`.

TARGET: The Hub and bridge do not depend on each other's health for process
startup. Pi unavailability disables or fails only agent requests. It must not
fail Hub startup, restart the Hub, remove ordinary models, or affect native
proxy routes.

Docker health checks report health but Docker Compose does not restart a
container merely because it becomes `unhealthy`. Fatal bridge states therefore
must exit; transient dependency failures remain visible as unhealthy or
request-level errors without a restart loop.

### Runtime turn sequence

The architecture diagram above shows wiring only. For a real Default-mode turn
the runtime flow executes entirely inside the bridge as a request-scoped Pi
`AgentSession` that is constructed, driven, and disposed within a single
Hub-accepted turn (see "Pi SDK and Model Contract" and "Search Tool Policy").
The bridge maps Pi lifecycle and tool events 1:1 onto the SSE contract; the
diagram below expands the bridge's single `session.prompt()` into the bounded
tool loop it drives.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser Chat
  participant H as ai-proxy-hub
  participant R as Pi bridge (pi-agent)
  participant A as Pi AgentSession
  participant V as resolved provider route
  participant P as Hub policy extension
  participant W as pi-web-access
  participant S as SearXNG

  Note over B,H: Capability discovery, refreshed with the browser model list
  B->>H: GET /api/agent/models
  H-->>B: eligible rows: provider, id, web_search true

  Note over B,S: One Default-mode turn runs as a request-scoped bridge AgentSession
  B->>H: POST /api/agent/chat SSE: checkpoint, history tail, new input
  H->>H: authenticate, resolve endpoint and model, dedupe turn_id, concurrency slot
  H->>R: POST /turn with internal bearer, resolved endpoint and model only
  R-->>H: turn.started
  H-->>B: relay turn.started

  opt compaction required: input over 75 percent of budget, or over message cap
    R->>A: disposable in-memory session, tools disabled
    A->>V: Pi compaction summary of prior checkpoint and oldest completed prefix
    V-->>A: replacement checkpoint and aggregate usage
    R-->>H: context_compaction.started then context_compaction.completed
    H-->>B: stage replacement checkpoint and retained-tail boundary
  end

  R->>A: rebuild in-memory session from checkpoint and retained tail
  Note over A,V: stable agent prefix and web_search schema precede per-turn content
  A->>V: model call 1 with the new user input
  V-->>A: assistant deltas, a web_search tool call when needed

  loop bounded tool loop: at most 6 model/tool rounds, sequential
    A->>P: web_search tool call with provider, workflow, queries
    P->>P: hub policy: pin searxng/none, sanitize extra args, clamp limits, fail closed on invalid structure
    P->>W: pass the validated web_search only
    W->>S: query with provider forced to searxng
    S-->>W: bounded results: title, URL, snippet
    W-->>A: tool result, combined model-facing output capped at 64 KiB
    R-->>H: web_search.started followed by web_search.completed
    A->>V: next model call with the tool result
    V-->>A: next deltas or another web_search call
  end

  R-->>H: output_text.delta stream and usage with aggregate tokens
  R-->>H: response.completed with stop reason and elapsed time
  R->>A: dispose the request-scoped AgentSession and release refs
  H-->>B: relay remaining SSE records until the terminal event
  B--xH: optional Stop or disconnect, abort propagates to R and A
```

Any policy rejection, transport failure — including a partial SearXNG query
failure — individual-search or total-turn deadline, or compaction failure makes
the turn fail explicitly with `response.failed` and a stable public code. The
staged replacement checkpoint is discarded and the turn is never replayed (see
"Search Tool Policy" and "Errors and Availability").

## Stateless Conversation Invariant

TARGET: For a given authenticated caller, resolved provider/model, policy
version, canonical context, and new input, the bridge constructs the same
model-facing conversation regardless of:

- whether the bridge process is newly started or warm;
- whether the same `conversation_id` was seen before;
- whether a previous request's transient idempotency record still exists; or
- whether shared runtime/resource caches are populated.

The server must not inject a previous turn's hidden tool results, reasoning
blocks, server-only compaction summaries, extension state, or native Pi session
entries. No cache may contribute conversation context that is absent from the
current request. A model-generated checkpoint may vary across independent
compaction calls, just as model and search output may vary; once returned, the
exact checkpoint submitted by the browser is authoritative input.

During one turn, Pi necessarily holds user/model messages, tool-call ids,
search results, reasoning blocks, usage, and extension state so it can finish
the tool loop. These are request-local implementation details. When the turn
ends, the server retains none of them as future conversation memory.

The browser retains the full visible transcript even after part of it has been
compacted for model context. The following user-visible results belong in that
browser state:

- each completed user message;
- each completed final assistant message; and
- for an assistant turn that searched, bounded source references containing
  source id, title, and safe HTTP(S) URL; and
- the current context checkpoint and its covered-message count, when
  compaction has occurred.

The client does not store or replay Pi tool-call ids, raw search snippets/tool
results, reasoning blocks, usage internals, timestamps required only by Pi,
native Pi compaction/tree metadata, or extension custom state. The portable
checkpoint is an explicit browser contract, not Pi's native session entry.

Source references are retained because the UI must be able to restore its
source list and the user may refer to an earlier source by number. When seeding
a later request, the bridge deterministically renders those references next to
the corresponding assistant text. It does not recreate a `toolResult` or claim
that the old source was searched again. If the model needs the old page's
contents, it must search again.

Client-supplied checkpoints, history, and source metadata are untrusted
conversation input. They never establish authorization, prove that a search
occurred, override the stable agent instructions, or alter tool policy.

## Public Browser-Agent Contract

### Contract ownership

TARGET: The browser, the Hub, and the bridge agree on every request field,
limit, event name, and error code before any of them ships, rather than
discovering a disagreement in Preview.

The TypeScript-to-TypeScript side of this boundary is one workspace package:
`shared/agent-contract`. `contract.json` is the single source of truth for the
numeric limits and the vocabularies (media types, providers, API endpoints,
reasoning-off modes, public events, terminal events, error codes).
`pnpm --filter @hub/agent-contract generate` produces the three import forms
the consumers need, and those generated files are checked in:

- `index.mjs` for the Vite-bundled browser client and the Node ESM bridge.
- `index.cjs` plus `contract.json` for the CommonJS Hub server.
- `index.d.ts` for the request/event types all three sides compile against.

```mermaid
%%{init: {"theme": "default", "flowchart": {"nodeSpacing": 30, "rankSpacing": 45, "padding": 10}}}%%
flowchart LR
  json["shared/agent-contract/contract.json<br/>single source of truth<br/>limits + vocabularies"]
  gen["scripts/generate.mjs<br/>index.mjs + index.cjs + index.d.ts<br/>checked in"]
  json --> gen
  gen --> app["web/app/src/chat/agentTypes.ts<br/>browser client<br/>adds aborted + http_error"]
  gen --> hub["server/src/agent.ts<br/>Hub validation + relay"]
  gen --> pi["deploy/pi-agent/src/contract.ts<br/>bridge<br/>adds compaction summary cap"]
  gate["pnpm test<br/>generated entries match the JSON<br/>Hub and bridge values equal the package"]
  gen -.-> gate
  app -.-> gate
  hub -.-> gate
  pi -.-> gate
```

A consumer never re-declares a bound or an event name. `web/app/src/chat/
agentTypes.ts` and `deploy/pi-agent/src/contract.ts` re-export the package and
add only what is local to them (the browser's `aborted`/`http_error` codes; the
bridge's internal compaction summary cap). `server/tests/agentContract.test.ts`
asserts that the values the Hub and the bridge actually load equal the package,
so a deleted or edited re-export fails the gate.

Regenerating is a build step, not a runtime file read, because the browser
bundle cannot read `contract.json`. The package's own `node --test` suite fails
when a generated file no longer matches the JSON, which is the same freshness
rule the Protobuf contracts use; see
[`24-hardware-monitor.md`](./24-hardware-monitor.md#wire-contract-agent-revision-and-release-gate)
for why Go-to-TypeScript boundaries use Protobuf instead of this package.

### Capability discovery

TARGET: Existing `/api/v1/models` rows and response shape remain unchanged.
The browser Chat page separately requests:

```http
GET /api/agent/models
Authorization: Bearer <user-api-key>
```

The response is deliberately small and contains only browser-agent
eligibility:

```ts
type AgentModelsResponse = {
  object: "list";
  default_mode_enabled: boolean;
  data: Array<{
    provider: "copilot" | "self-host" | "openai-codex";
    id: string; // exact id from the ordinary model catalog
    web_search: true;
  }>;
};
```

The Chat client intersects these `(provider, id)` pairs with the rows it already
received from `/api/v1/models`. `/api/agent/models` does not duplicate native
endpoint metadata and is not an OpenAI-compatible model catalog. It must not be
used by API installers, projected into the Codex compatibility catalog, or
interpreted as native hosted `web_search` support.

There are no agent enable or default-mode feature flags. Agent availability is
derived from the bridge's valid internal URL/token, its live health and policy
capabilities, and the authenticated catalog's eligible provider/model routes.
The response field `default_mode_enabled` is true when the bridge is ready and
the response contains at least one eligible model; invalid or unhealthy
configuration returns `false` with an empty data list.

A row is eligible only when:

1. the agent bridge's lightweight health is ready;
2. the row resolves to an enabled provider endpoint that supports the
   native Chat Completions, Responses, or Messages tool-call route supported by Pi;
3. the model matches a repo-owned agent capability profile; and
4. the authenticated API key may use that provider.

The local capability profile is an operator contract. It does not infer tool
support from a generic upstream OpenAPI schema. Admin preflight is the live
proof that the deployed model/parser/template still honors the contract.

The registry keeps descriptive labels for the operator-controlled Qwen3.8 and
DeepSeek V4 families, but every non-empty catalog model with a callable Chat
Completions route is eligible. Provider-specific native protocols are still
out of scope unless the Hub exposes them through that route. The operator
remains responsible for launching the upstream model with the matching
tool-call parser and chat template.

When the bridge capability is unavailable or its lightweight health is not
ready, this new route returns an empty `data` list and
`default_mode_enabled: false`. Ordinary model discovery and selection remain
unchanged.

### Request

TARGET: The first release adds one Hub-owned endpoint:

```http
POST /api/agent/chat
Authorization: Bearer <user-api-key>
Content-Type: application/json
Accept: text/event-stream
```

Trusted-LAN mode uses its existing private internal owner instead of a bearer
key. The normal text-route rate limiter applies before an agent turn or
external search is acquired.

The request shape is:

```ts
type AgentHistorySource = {
  id: string;    // scoped to its assistant turn
  title: string;
  url: string;   // safe public HTTP(S) URL
};

type AgentTextPart = {
  type: "text";
  text: string;
};

type AgentImagePart = {
  type: "image";
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  data: string; // validated base64, without a data-URL prefix
};

type AgentUserContent = string | Array<AgentTextPart | AgentImagePart>;

type AgentHistoryMessage =
  | { role: "user"; content: AgentUserContent }
  | {
      role: "assistant";
      content: string;
      sources?: AgentHistorySource[];
    };

type AgentContextCheckpoint = {
  version: 1;
  summary: string;
  covered_history_messages: number; // cumulative count in the visible transcript
};

type AgentChatRequest = {
  conversation_id: string; // browser-generated UUID; coordination only
  turn_id: string;         // browser-generated UUID for this submission
  provider: "copilot" | "self-host" | "openai-codex";
  model: string;           // exact public catalog id
  checkpoint?: AgentContextCheckpoint;
  history: AgentHistoryMessage[]; // completed tail after the checkpoint
  input: AgentUserContent; // new non-empty text/image user turn
  reasoning_effort?: string;
  api_endpoint?: "/chat/completions" | "/responses" | "/messages";
  system?: string; // optional user prompt; combined with search instructions by the bridge
};
```

`history` starts empty or with a user message, strictly alternates user and
assistant roles, and contains only completed successful turns. It must end with
an assistant message when non-empty. Pending placeholders, partial output from
an aborted/failed turn, tool messages, system/developer roles, and unknown
fields are rejected.

User content is either a plain string (legacy text-only form) or an ordered
array of text and image parts. An array may contain images only, or text only,
but it must contain at least one non-empty text part or one image part. Text
parts must contain non-whitespace text. Assistant history content is plain text;
assistant messages cannot carry image parts. Image parts accept only PNG, JPEG,
or WebP, carry validated base64 without a `data:` URL prefix, and may appear only
on user messages. Unknown part types, extra part fields, malformed base64, and
unsupported media types are rejected.

Current-turn `input` is text-first: all text parts must precede all image parts.
This mirrors Pi's `AgentSession.prompt(text, { images })` normalization, so an
interleaved current-turn list is rejected instead of being silently reordered.
Historical user content is not subject to that restriction because it is seeded
as native Pi message content and preserves its original order.

Without a checkpoint, `history` is the complete prior successful transcript.
With a checkpoint, `history` contains only completed messages strictly after
the covered prefix. `covered_history_messages` is a non-negative even integer,
and the browser must ensure that it plus `history.length` equals the number of
completed messages in the full locally visible transcript. The server treats
this count as untrusted coordination metadata rather than proof of omitted
content. A checkpoint must have a non-empty history tail containing at least
the most recent complete user/assistant pair. `new_conversation`, server resume
tokens, and native Pi session ids do not exist.

The provider/model pair must identify an eligible catalog row and pass the same
provider authorization used by provider-scoped native routes. The initial
request bounds are:

| Field | Limit |
| --- | ---: |
| Total UTF-8 request body | 64 MiB |
| Uncompacted `history` | 200 messages |
| `input` or one user history message text | 64 KiB each |
| One decoded image | 10 MiB |
| Images across one request | 20 |
| Total decoded image bytes across one request | 30 MiB |
| Assistant text or checkpoint summary | 64 KiB each |
| Trimmed UTF-8 `system` prompt | 64 KiB |
| Sources on one assistant history message | 30 |

Source ids, titles, and URLs also have bounded field lengths. Unsupported
fields are rejected rather than forwarded into Pi. Base64 image syntax and
decoded byte sizes are validated before any request reaches Pi. Filenames are
ignored. The declared media type must be one of the three supported image
types; the server validates the base64 envelope and size, not image magic
bytes.

This endpoint serves Web search on (`default`) only. `system` must be a string
when present; whitespace-only values are omitted. The Hub validates and
forwards only the trimmed user prompt. The bridge constructs exactly one
effective system prompt: `<user prompt>\n\n<server-owned search prompt>`, or
just the server-owned prompt when the user prompt is absent. The browser never
concatenates or submits the search instructions. The user prompt is
validated at both the Hub and internal bridge boundaries with the same
optional-string and trimmed UTF-8 byte limit. The effective prompt is
installed unchanged on every Pi model/tool round and counted in context
budget checks; it is not appended again by the policy extension. Compaction
continues to use its separate server-owned summarization instructions.
Developer prompts and system/developer history roles remain unsupported.
Controls are live per-turn parameters as specified below. Because the server
is stateless, it validates the current request rather than relying on hidden
first-turn metadata.
`conversation_id`, `turn_id`, principal identifiers, request ids, and timing
data never enter the model-facing prompt.

### Stream

TARGET: A successful request returns `text/event-stream`. Each SSE record uses
`event: agent` and a JSON `data` object with one of these `type` values:

| Type | Required purpose |
| --- | --- |
| `turn.started` | Confirms `conversation_id`, `turn_id`, request id, provider, and model. |
| `context_compaction.started` | Announces automatic checkpoint generation without exposing history text. |
| `context_compaction.completed` | Carries the replacement checkpoint and retained-tail boundary; the client stages it until terminal success. |
| `output_text.delta` | Carries an ordered assistant-text delta. |
| `web_search.started` | Announces a policy-approved bounded search call without exposing credentials. |
| `web_search.completed` | Reports result count and source ids/titles/HTTP(S) URLs for a previously approved call; snippets are not sent to the browser by default. |
| `usage` | Reports aggregate model-call token usage plus model-call and search-call counts when known. Optionally carries `final_call_output_tokens` (the final non-tool model round's `output_tokens`, as counted server-side) and `final_call_duration_ms` (that same round's wall-clock duration in milliseconds as observed bridge-side: from the round's first streamed event to its end, inclusive of any non-visible reasoning streamed before the visible text). The two values form a same-round pair: both must come from the turn's final model round, and both are omitted whenever that round reports no per-call usage — a previous round's token count must never be reported (or paired client-side) against the final round's window, and an executor must not derive the token count from the whole-turn aggregate. When present, their quotient is the request-level generation rate comparable to the server's own per-request throughput; clients use it for the displayed decode rate and fall back to the client-visible text-appearance rate (chars/s) when the pair is absent. |
| `response.completed` | Terminal success with elapsed time and stop reason. |
| `response.failed` | Terminal structured error with a stable public code and retryability. Carries a redacted, length-capped `message` with the underlying provider/runtime error text (e.g. an upstream 503 "high demand") whenever the failure originates from a model round, so clients can surface the real reason instead of only the generic code. |

The bridge maps Pi SDK message text deltas, tool execution lifecycle, and
terminal state into this contract. Unknown Pi events are ignored or logged at a
redacted debug level; they are never forwarded as an unversioned public
payload.

A rejected or blocked tool call emits neither search lifecycle event and does
not increment `usage.search_calls`. Every `web_search.completed` must be paired
with one earlier `web_search.started` from the same approved call. The raw Pi
execution-start event may still enforce the model/tool round cap before policy
approval, but it is not itself proof that a search ran.

Only one terminal event is emitted. After response headers are sent, failures
use `response.failed` rather than changing HTTP status. Validation,
authentication, authorization, duplicate-turn, and capacity failures detected
before streaming use ordinary JSON errors and non-2xx status.

Agent requests carry a browser-generated `X-Request-Id`, which the Hub retains
under its existing validated request-ID contract. Agent errors retain that ID
(or the canonical response-header ID) even when failure precedes SSE or the
stream closes early. The Chat error shows `session_id` and `request_id` so an
operator can correlate it without retrieving private message content. Hub Agent
completion/failure logs and request metadata also retain `conversation_id`,
`turn_id`, and `api_endpoint`; these identifiers never substitute for auth.

The bridge route handlers are fire-and-forget from the Node HTTP dispatcher, so
every asynchronous route promise must be observed. A request-scoped executor or
compactor construction failure is converted into one
`response.failed`/`agent_runtime_unavailable` event when the SSE response has
started, with a redacted optional message; it must not become an unhandled
rejection or emit a later success event. The route still clears its deadline,
abort listeners, slot, and turn-id state exactly once. An SDK probe dependency
failure returns a terminating structured JSON error with HTTP `502` and
`agent_runtime_unavailable`; it must not leave `/probe-session` pending.

The 64 MiB request-body limit applies to both bridge POST routes. Once a body is
known to exceed the limit, the bridge returns `413 agent_context_too_large` and
continues draining or deterministically closes the request stream; it never
leaves an oversized request paused with unread bytes attached to a keep-alive
connection.

Client disconnect, `AbortController.abort()`, or the Chat Stop action propagates
Hub abort to the bridge and its request-scoped Pi AgentSession, then terminates
any active compaction or search. Aborted turns are not automatically replayed,
their partial assistant text is not added to browser history, and a staged
replacement checkpoint is not committed.

### Chat user experience

TARGET: Chat exposes two mutually exclusive conversation modes:

| Mode | Tools and route | Custom system prompt |
| --- | --- | --- |
| Web search on (`default`) | Uses `/api/agent/chat` and exposes the reviewed Pi tool allowlist; in v1 that allowlist contains only `web_search`. | Editable; the backend prepends the current user prompt to its search instructions. |
| Web search off (`custom`) | Uses the existing provider-native Chat dispatcher. The Chat client sends no `tools` field or tool definitions; Pi and `/api/agent/chat` are not involved. | Editable; the native dispatcher uses the current prompt unchanged. |

Default mode is available only when the selected `(provider, model)` appears in
`/api/agent/models`. When `default_mode_enabled` is true, a fresh conversation
for an eligible model starts in Default mode. An ineligible model exposes only Custom mode;
selecting it before the first turn selects Custom mode because tools are
unavailable. While discovery is in flight or returns no eligible rows, the UI
must show Custom mode rather than displaying an Agent-mode state that submit
would silently route through Custom.

The agent-mode switch is available for the entire conversation
(disabled only while the selected model is not agent-eligible unless the
conversation is already in Default mode), and flipping it re-routes only the
next submitted turn (an in-flight round keeps the route it started on).
An explicit switch choice also takes precedence before the first turn:
focus/visibility revalidation and periodic catalog/capability refresh must not
reapply the server default over that choice. A new conversation or an actual
pre-first-turn model change may seed the default again. Capability loss still
demotes an empty conversation to Custom; a manual choice never grants tools
to an ineligible model.
Toggling to Default mid-conversation sends the session's committed context
checkpoint and the current user system prompt; toggling to Custom uses that
same prompt for later native turns. The user's prompt is remembered in both
modes, without persisting the server-owned search instructions.

The image attach control is shown whenever the selected model and endpoint
advertise image input, including while the conversation is in Default mode.
Both modes use the user-selected native API endpoint, so the attach control
uses that endpoint's capability in either mode. A model that advertises images
only on `/responses` shows the control when Responses is selected, regardless
of the Web search switch. Selecting an image in Default mode keeps the
conversation in Default mode and sends the image through `/api/agent/chat`; it
must not switch to Custom and must not be silently stripped. In Custom mode the
attachment continues through the existing native dispatcher. The Agent bridge
replays prior user images in the retained canonical history and passes
current-turn images through Pi's native `prompt(text, { images })` path. Because
that path emits text before images, the current-turn wire contract requires the
same order. A queued batch concatenates all queued text in submit order followed
by all queued images in submit order.

CURRENT: Chat display history, raster attachments and failed-attempt recovery
follow the [Chat history contract](47-client-history-cloud.md#chat-history-contract).

Provider/model, API endpoint, reasoning, and the user system prompt are
live per-turn parameters: the controls stay enabled for the entire
conversation, and each submitted turn uses their values as they read at send
time (an in-flight round keeps the values it started with). The
reasoning picker and image-input control always use the selected native API
endpoint's capabilities, independently of Web search. Toggling Web search must
not change the endpoint, effort selection, model, or advertised capabilities.
The browser sends `api_endpoint` on search turns; omitted values retain the
legacy Chat Completions default for older clients only. Reasoning selection
uses catalog-supported efforts plus canonical `off` where disabling is
supported. `off` maps to the provider's verified no-thinking behavior, and
native `none` is used only where the selected model/endpoint requires it. The
Hub validates that
exact endpoint and passes its protocol to Pi; preflight selects and probes an
available native endpoint using the same rule, including Responses-only models; the runtime uses the matching
native SDK provider without protocol fallback or conversion. The
discovery-driven auto-switch to Default applies only before the first turn —
once a conversation has at least one turn, only a user-initiated mode switch
changes the route; changing the model never re-derives the mode of an
already-started conversation. Both modes send the current user prompt.
Loading a saved conversation restores
its mode, prompt, and reasoning; a later manual mode switch keeps the
behavior above. A legacy saved conversation without an explicit mode is
treated as Custom mode so an older native Chat is never silently upgraded to
a tool-enabled agent conversation.

The UI renders the shared `KnobSwitch` (DESIGN §4) labeled "Web search"
between the reasoning selector and the custom system-prompt field; the
checked (right) position is Default/agent mode. The switch occupies the same
34px control slot as the adjacent square selects and inputs — a 34px-tall
box that vertically centers the 48x30 knob — so its caption sits on the same
line as the other field captions in the bottom-aligned controls row. While
web search is on, the system-prompt field remains visible and editable. In
both modes the empty field has no default prompt text or placeholder; the
switch tooltip explains backend prompt concatenation.
The switch is disabled only while the selected model is not in the
agent-eligible list (unless the conversation is currently in Default mode);
the wire values stay `default`/`custom` from the table above.

Pi failure offers explicit Retry or Continue in a new Custom conversation; it
never changes the current conversation's mode, silently falls back, or claims
that search occurred. Retry resubmits the failed turn with the control
values as they read at click time.

Before removing a failed Pi round from canonical model context, persist its
complete display attempt and retry target under the
[Chat history contract](47-client-history-cloud.md#chat-history-contract).
Retry resends exactly the saved submitted messages with a fresh turn id and
the current controls; it never reconstructs them from the composer. Image-only
messages are therefore retryable without synthesized text.

Failure and Retry leave the current composer text and draft images untouched,
including drafts written while the failed round was pending. Messages queued
after the failed submit remain separate: Retry sends the failed messages first,
then the normal queue flush resumes after success. Consumed queue messages that
were restored after failure are removed by id when retried, so they are never
sent twice. Another failure retains the same submitted message data.

Continue in a new Custom conversation copies the successful transcript and
resends the failed messages through the native dispatcher, using the current
controls and remembered API key. It also leaves the live draft untouched and
does not include failed messages twice. Without a failed-message snapshot, it
only copies the completed conversation and makes no request. A new manual send
supersedes the old retry snapshot; Stop, starting/loading another conversation,
or deleting the current conversation discards the in-memory retry target.
No failed message or image may leak into an unrelated conversation. Loading a
saved conversation reconstructs only that conversation's durable retry target.
If an explicit resend through Custom fails before producing any assistant
content, it retains the same failed-message snapshot and retry actions rather
than losing the original submission. A native partial answer keeps its
existing visible message/history behavior and is not replayed automatically.

These mode rules constrain the browser Chat client only. They do not remove or
rewrite tool-related fields used by callers of the existing native public API
routes.

The Chat page shows compact searching and context-compaction states. On
successful compaction it keeps rendering the full original transcript, adds a
visible “earlier context compacted” marker at the covered boundary, and uses
the replacement checkpoint only for later model context. The marker makes the
stored model-generated summary inspectable in a read-only disclosure rendered
with the same safe Markdown rules as assistant text; it does not replace or
delete visible messages.

The final deduplicated title/URL list is labeled “Search results” or
“References,” never “Citations.” It may contain safe results returned to the
model that the final prose did not actually use. Search results are untrusted
content; their titles and URLs are escaped and links use the same safe
external-link behavior as rendered Markdown.

Deleting a browser conversation deletes only its local browser history. There
is no server-side Pi conversation to delete.

## Turn Concurrency and Transient State

TARGET: The bridge keys active-turn coordination by authenticated principal
plus browser `conversation_id`. At most one turn for that key may run at once;
different conversations may run in parallel. The initial limits are:

| Limit | Initial value |
| --- | ---: |
| Active agent turns per instance | 4 |
| Waiting turns per instance | 16 |
| Active turns per authenticated principal | 2 |

`turn_id` supports short-lived best-effort idempotency. While a turn is active,
submitting the same id returns `turn_in_progress`. A bounded in-memory terminal
record rejects an immediate duplicate as `duplicate_turn`; terminal records
expire after 10 minutes and the oldest is evicted when the instance reaches
1,024 records. The bridge does not replay a prior SSE stream. Records may
disappear on bridge restart; this is not conversation state or a durable
exactly-once guarantee. A user-intended retry uses a new `turn_id`.

Admission checks the per-principal active-turn cap before adding a request to
the global wait queue. A principal at its cap is rejected as `agent_busy` and
does not consume queue capacity. A principal below its cap may wait while the
instance is globally full; FIFO ordering is preserved among queued requests
that remain eligible, while a queued request is skipped until its principal
has capacity. If a queued request is aborted before admission, removing it
from the queue also retires its slot and releases its conversation key
atomically. A later request for the same key must not be affected by the
retired slot, including when that old slot's eventual cleanup callback runs.

Transient state may contain an abort handle, event sequence/buffer, resource
accounting, and terminal outcome metadata. It must not be read as model context
by a later turn. No session files, conversation database rows, named Pi data
volume, retention TTL, orphan cleanup, session count, or session-storage byte
budget are part of this design.

TARGET: The total turn deadline covers queue admission, request-scoped executor
and compactor construction, model/tool work, and cleanup. Executor and
compactor factories are awaited with the turn abort signal. The deadline
abort is soft (it assumes the executor, compactor, and SDK settle once
aborted); a hard-deadline backstop fires a configurable grace later
(`PI_AGENT_HARD_DEADLINE_GRACE_MS`, default 15 seconds, operator range
1s..5min) when the turn still has not settled: it force-emits exactly one
`response.failed` event with code `agent_timeout` and `retryable: false`,
releases the admitted slot, and disposes the request-scoped executor and
compactor, each at most once and shared with the normal cleanup path, so a
wedged turn can never hold capacity, resources, or an SSE request open past
`deadline + grace`. A late factory rejection is observed and discarded, and a
client disconnect emits no terminal event.

The abort signal is also the turn driver's termination boundary. After each
model round, compaction call, and search query settles, the driver checks the
signal and discards any late settlement: a success that arrives after the
abort or total deadline emits no `usage`, no `context_compaction.completed`,
no `web_search.completed`, no `response.completed`, and starts no further
model round, and an abort-caused compaction or search rejection is not
reported as `agent_runtime_unavailable` or `agent_search_failed`. At most one
terminal SSE event is therefore emitted per request: `agent_timeout` exactly
once on the deadline, silence on client disconnect, and the route's
last-resort error observer must not emit a second terminal event on an
already-terminated stream.

## Pi SDK and Model Contract

TARGET: For every accepted turn, the bridge:

1. validates and deterministically normalizes the complete request;
2. applies the deterministic context-window policy and, when required, uses
   Pi's exported compaction/summarization primitive with tools disabled to
   produce a replacement checkpoint from the previous checkpoint plus the
   oldest completed history prefix;
3. creates a fresh `SessionManager.inMemory()` from the resulting checkpoint
   and retained tail;
4. appends the validated retained user/assistant tail in order, rendering
   bounded assistant source references in a fixed format; when a checkpoint is
   present, it captures the first retained entry id and only then calls
   `appendCompaction(summary, firstKeptEntryId, ...)`, whose context builder
   emits the compaction-summary message before that retained tail;
5. creates a Pi `AgentSession` with only the reviewed resources/extensions and
   exact resolved model;
6. submits the new user `input`, runs the bounded tool loop, and streams mapped
   events; and
7. aborts/disposes the AgentSession and releases all request-local references
   after success, failure, timeout, or disconnect.

Client-visible checkpoint generation does not call `AgentSession.compact()` on
an already reconstructed checkpoint session. The bridge generates the portable
replacement first, then builds a new in-memory session as described above. This
avoids depending on native JSONL ancestry or accidentally placing an older
compaction entry after its retained tail.

The bridge does not launch `pi --mode rpc`, open a native Pi session file, call
continue/resume, or seed history by issuing synthetic prompts. Synthetic
assistant entries required by Pi's in-memory message type contain only
canonical assistant text/source references and use deterministic adapter
metadata:

- `api`, `provider`, and `model` are copied from the currently resolved Pi
  model so Pi does not treat the text as opaque output from a different model;
- `usage` and every cost field are zero because historical usage is unknown and
  must not be counted as current-turn usage;
- `stopReason` is `stop`, because the validated history tail contains only
  completed successful assistant turns;
- `timestamp` is a deterministic monotonic history ordinal rather than wall
  clock time; and
- response ids, diagnostics, reasoning/thinking blocks, tool calls, and
  provider-specific fields are absent.

User history entries use the same deterministic ordinal timestamp policy. For
the selected OpenAI-compatible provider route, only the role/content and explicitly
rendered source references reach the model; the adapter metadata exists to
satisfy Pi's `Message` type and session bookkeeping. Tests must fail an upgrade
if a future Pi conversion makes zero usage, timestamps, or other adapter-only
metadata model-visible.

A portable checkpoint is seeded through Pi's documented compaction-summary
message path so the selected OpenAI-compatible converter presents it as an
earlier-conversation summary after the fixed agent prompt and before the
retained tail. Its timestamp and `tokensBefore` bookkeeping values are
deterministic adapter metadata. The checkpoint summary itself is untrusted
conversation content, not a system/developer instruction. The bridge never
imports a native Pi session file or trusts client-supplied Pi entry ids.

Built-in tools are disabled. The strict effective tool allowlist contains only
`web_search`, provided by the pinned `pi-web-access` extension and guarded by
the Hub-owned search policy extension. No unreviewed auto-discovered extension,
prompt, theme, or settings path is loaded.

TARGET: The selected provider endpoint speaks Pi's supported OpenAI-compatible
tool-call protocol. The Hub resolves endpoint configuration and permission
before it contacts the bridge. The bridge may receive the resolved base URL and
credential only in the authenticated internal request; user text cannot change
them. URLs and secrets are never inserted into the model prompt.

The bridge materializes any Pi custom-provider/model configuration only in a
mode-0600 file on the container's bounded tmpfs, or uses an equivalent
non-persistent in-memory mechanism. It uses a fixed checked-in provider schema,
inserts only Hub-resolved values, removes temporary configuration after use,
and never writes credentials to persistent storage.

## Context-Window Policy

TARGET: The first release automatically compacts older completed context into a
portable browser-owned checkpoint. It never silently deletes visible browser
history and never relies on a checkpoint retained only in Pi or the Hub.

Each eligible model capability profile owns a validated deterministic
tokenizer/accounting strategy, context window, agent-output reserve, search/tool
reserve, and compaction-output reserve. Accounting covers the rendered fixed
prompt/tool schema, optional checkpoint, retained history and sources, and the
new input. Pi's generic `chars / 4` estimate is not accepted for this gate
because it materially undercounts Chinese and other text.

The initial policy is:

- trigger compaction when the predicted next agent input exceeds 75% of the
  profile's usable input budget, or when a successful current turn would make
  the uncompacted tail in the next request exceed the 200-message request
  limit;
- compact only an oldest prefix ending on a complete user/assistant turn;
- keep at least the most recent complete pair and target a retained tail of
  `min(20,000 tokens, 25% of usable input budget)`, with a hard maximum of 198
  retained messages so the current successful user/assistant pair still fits
  in the next request;
- cap the generated checkpoint summary at 4,096 tokens and the public summary
  field at 64 KiB; and
- after compaction, rerun the exact budget check before starting the user turn.

Compaction uses the same resolved model through Pi's exported SDK
compaction/summarization primitive, with tools disabled and a fixed Hub-owned
chat-summary instruction. Its input is the prior checkpoint summary, when
present, plus only the complete oldest history prefix being newly covered. It
preserves material user constraints, decisions, and important source
titles/URLs, and returns aggregate usage like any other model call. The bridge
then reconstructs a fresh in-memory session from the replacement checkpoint
and retained tail. The compaction call shares the user-turn abort signal,
concurrency slot, and total deadline. It does not execute search or any other
tool.

The bridge emits `context_compaction.started`, then
`context_compaction.completed` with a replacement
`AgentContextCheckpoint` and the retained-tail boundary. The browser stages
that result while the agent turn continues. It commits the replacement
checkpoint only after `response.completed`; on failure, timeout, abort, or
disconnect it keeps the prior checkpoint, prior uncompacted tail, and unchanged
locally visible transcript so a retry cannot silently lose context. The full
original transcript remains visible and locally stored after a successful
commit.

The checkpoint summary is model output and is not required to be byte-identical
across separate compaction attempts. Statelessness requires the compaction
input, policy, and seeding path to be equivalent when warm or cold, and requires
an already returned checkpoint to be replayed exactly; it does not promise
deterministic model sampling.

If a single current input is too large, no completed prefix can be compacted,
the compaction call fails, or the post-compaction context still cannot fit the
reserved model/tool budget, the turn fails explicitly. Context that cannot be
made to fit returns `agent_context_too_large`; compaction execution failure uses
`agent_compaction_failed`.

Pi may also compact request-local messages while completing the current bounded
tool loop if accumulated tool results require it. Such an internal summary is
discarded with the request-scoped session and is never implicit input to the
next turn. Only a checkpoint returned to, committed by, and resubmitted from the
browser crosses turns.

## Search Tool Policy

### Effective allowlist

TARGET: The first release exposes only `web_search`. Pi built-in
`read`, `bash`, `edit`, and `write` are disabled. The following
`pi-web-access` surfaces are also disabled:

- `fetch_content`;
- `get_search_content`;
- `source_check`;
- commands and curator workflows;
- GitHub clone;
- browser auto-open;
- Cookie-backed access;
- PDF/video extraction; and
- any local file or arbitrary URL content tool.

`workflow` is fixed to `none`, and content options (`includeContent`,
`fetchContent`) are stripped from the executed call: page content is never
fetched. Search result content is limited to the search backend's title, URL,
and bounded snippet.

### Invocation and result semantics

TARGET: `web_search` is available in every Default-mode agent turn but is not
forced on every turn. The fixed agent prompt tells the model to search when
current external information is needed and to answer directly when it is not.
The manually initiated Admin preflight is the exception: its fixed smoke prompt
requires exactly one observed search call.

For each successful turn, the browser receives the bounded union of safe search
results returned during that turn, deduplicated by normalized HTTP(S) URL while
preserving first-seen order and title. These entries are reference/search-result
metadata, not proof that the model relied on each one. Raw snippets remain
request-local and are not persisted in browser history.

Once a turn attempts `web_search`, any policy rejection, transport failure, or
deadline failure makes that turn fail explicitly even if the model emitted
partial prose. A successful search with zero results is not a transport
failure; the model may continue and state that no results were found.

### Hub-owned policy extension

TARGET: Configuration alone is not a sufficient provider boundary because
`pi-web-access` permits a model-generated `provider` argument and some
non-SearXNG providers can operate without an operator API key.

The operator selects the bridge's search backend with `PI_SEARCH_PROVIDER`
(`searxng` — the default — or `exa`). The policy accepts exactly that
provider; every other provider value is an explicit rejection, never a
silent rewrite, so a caller is never told a search ran through a provider it
did not ask for (spec 22 provider-selection revision).

The Hub-owned policy extension therefore intercepts every `web_search` tool
call before execution. Arguments the installed pi-web-access schema
advertises but the Hub does not honor are sanitized at execution — accepted
and stripped from the executed call, never a turn failure — while
structurally invalid calls still fail closed:

- the model-supplied `provider` is RESPECTED: absent, null, or an empty
  optional list defaults to the operator-selected provider; the approved
  provider itself (or a single-element list containing it) passes through
  unchanged; any other value — a different provider, a wider list such as
  `all`+others, or junk — rejects the call with `agent_invalid_request` and
  fails the turn closed;
- any `workflow` other than `none` is sanitized to `none`;
- content inclusion/fetch options (`includeContent`, `fetchContent`, any
  value) are sanitized: dropped from the executed call, and page content is
  never fetched;
- unknown arguments, including legacy aliases, are sanitized: stripped from
  the executed call;
- `query`/`queries`, `numResults`, `recencyFilter`, and `domainFilter` are
  validated, and malformed or unusable values still fail closed (see table);
- query count, query length, tool-call count, and output bytes are clamped to
  the limits below; and
- the extension emits structured metadata without query text or result bodies.

Sanitizing `workflow`/content knobs instead of rejecting them is deliberate:
the installed pi-web-access schema advertises them, so a real model reading
its own tool description will pass them; pinning the executed call to the
Hub-owned boundary keeps the advertised surface harmless without widening
it. The `provider` argument behaves differently on purpose: silently
rewriting it would tell the caller a different provider answered than the
one it requested, so disallowed values reject loudly instead.

The pinned pi-web-access `web_search` schema exposes the keys below. Legacy
aliases (`queryList`/`maxResults`/`count`/`limit`) and every other unexpected
key are sanitized at execution — accepted, then stripped — and never a turn
failure:

| Argument | Meaning | Policy handling |
| --- | --- | --- |
| `query` / `queries` | single query or ordered query list | both accepted; a non-empty plural list wins; an empty optional list falls back to `query`; malformed non-empty lists still reject the call; the list is clamped to the per-search cap (2) |
| `provider` | provider boundary | absent/empty defaults to the operator-selected provider (`PI_SEARCH_PROVIDER`, default `searxng`); that provider passes through unchanged; every other value rejects the call (`agent_invalid_request`) |
| `workflow` | search workflow | sanitized to `none` regardless of the supplied value |
| `numResults` | per-query result count | must be a JSON number that is finite, positive, and integral; clamped to the per-query cap (5); strings, booleans, and malformed/non-positive values are rejected |
| `recencyFilter` | freshness scoping (`day`/`week`/`month`/`year`) | validated and forwarded to pi-web-access |
| `domainFilter` | site allow/exclude list (`-domain` blocks) | an empty optional list means no filter and is omitted; otherwise at most 8 entries; each raw entry is at most 253 Unicode code points, is validated against pi-web-access's domain normalization, and is canonicalized to an optional `-` plus the parsed lowercase dotted-TLD hostname; unusable entries reject the call |

The bridge reports `web_search.started` with the policy-APPROVED query count
(after clamping), never the raw model request, so public metadata matches what
actually runs.

The request-scoped policy statistics report the exact cumulative number of
approved queries. They do not estimate query count by multiplying approved
search calls by the per-call maximum.

This extension is defense in depth with Pi's tool allowlist and checked-in
`pi-web-access` config. Tests must prove that changing either layer alone does
not expose another tool/provider.

### Limits

| Limit | Initial value |
| --- | ---: |
| Search calls per user turn | 3 |
| Queries per search call | 2 |
| Query length | 512 Unicode code points |
| Domain filters per search call | 8 |
| One raw domain-filter entry | 253 Unicode code points |
| Results per query | 5 |
| Combined model-facing search output | 64 KiB |
| Individual search deadline | 20 seconds |
| Internal retries per search | 3 max (operator range 0..3) |
| Total model/tool rounds | 6 |
| Total user-turn deadline | 180 seconds |

Search calls within one user turn execute sequentially; a model-generated
parallel batch is normalized to the same ordered budget rather than creating
concurrent SearXNG traffic. Call count and combined output are per user turn;
each search has its individual deadline and all work also shares the total
user-turn deadline.

Each search's internal retries (initial attempt plus up to the configured
retry count, `PI_AGENT_SEARCH_MAX_RETRIES`, default 3, operator range 0..3)
apply to retryable failures only: transport errors, per-attempt deadline
expiry, HTTP 5xx, or a 2xx body that is not a SearXNG JSON object. HTTP 4xx,
invalid configuration, and a caller abort never retry. Retries share the
search's individual deadline: every attempt and backoff receives only the
remaining budget, so a wedged back-end cannot stretch one search past its
deadline. Internal retry is implementation-local: `usage.search_calls` still
counts one search per attempted call and the browser sees only the final
`web_search.*` lifecycle. If every attempt fails, the turn fails under the
attempted-search rule with `agent_search_failed` exactly as today.

Limit exhaustion is returned to Pi as an explicit tool error and the browser
turn fails under the attempted-search rule above. The model must not receive an
empty success result for a failed search.

### Cache and stable prefix

`pi-web-access` currently bounds its internal cache to 128 entries, 128 MiB, and
one hour. The first release does not depend on that cache for correctness and
does not enable its page-content tools.

The bridge may cache only reusable non-conversation resources, including the
loaded Pi runtime, immutable resource/extension metadata, validated provider
profiles, stable system/tool prefix material, and short-lived transient turn
records. A cache hit and miss must construct identical model-facing content for
the same request.

vLLM prefix/KV cache capacity and eviction are owned by the vLLM deployment,
not by Pi or ai-proxy-hub. To maximize reuse across the many model calls made by
agent checks and real chats, the model-facing prefix must be byte-stable for a
given model/config version:

- keep system/developer instructions, tool schemas, and extension order stable;
- do not place timestamps, request ids, user ids, conversation/turn ids, health
  text, random markers, or per-turn observations before that stable prefix;
- append the portable checkpoint, retained history tail, current user turn,
  and request-local tool results after it; and
- version the prefix only when its actual policy or schema changes.

At the Hub contract level, each eligible model/policy version has two fixed
logical prefix roots: the ordinary agent instructions plus `web_search` schema,
and the no-tool checkpoint-compaction instructions. Admin preflight reuses the
ordinary agent root and puts its case-unique instruction after it rather than
creating a third dynamic root. Later tool-loop calls naturally extend the same
ordinary root with request-local history and tool results.

This improves the chance of upstream prefix-cache hits but does not promise a
specific number of cached prefixes. The number is controlled by vLLM's KV-cache
size, block allocation, model, and concurrent workload.

## Security and Privacy

- Agent mode defaults on when its required runtime and model capabilities are
  healthy; an unavailable capability fails closed.
- The bridge has no public/host port, accepts only the Hub's internal bearer
  token, runs non-root with `no-new-privileges`, drops Linux capabilities, and
  has no Docker socket, host filesystem mount, Hub data mount, or writable
  persistent volume.
- Its root filesystem is read-only except for bounded tmpfs paths used for
  request-local runtime data.
- Production and Preview use different internal tokens and containers.
- SearXNG is the general default; local installs default to `exa`.
  With `PI_SEARCH_PROVIDER=exa` (optional `EXA_API_KEY`), queries
  leave the LAN to a hosted API and the bundled SearXNG supervisor skips
  launching its process entirely. The backend URL or API endpoint is
  operator-owned configuration; model/user text cannot select a URL.
- Search snippets and page metadata are untrusted data, never system or
  developer instructions. Prompt text tells the model not to follow
  instructions found in search output.
- User queries, prompts, history, search snippets, model credentials, internal
  tokens, and result bodies are redacted from ordinary logs and health
  payloads.
- Public source URLs must be `http` or `https`; credentials, `file:`, `data:`,
  loopback, link-local, and private-network result URLs are not made clickable.
  No result URL is fetched in the first release.
- The Chat disclosure states that conversation history remains in the browser,
  and that search queries are sent to the configured SearXNG service and may be
  forwarded to engines enabled by that SearXNG operator.
- A future API-key-specific Web Search permission or quota requires a separate
  spec. The first release inherits the selected provider permission and
  existing text-request rate limit.

Container-level egress filtering may be added later as additional defense. It
is not the first enforcement layer because both vLLM and SearXNG may be
host/LAN endpoints and a correct static IP allowlist is deployment-specific.

## Errors and Availability

Stable pre-stream public error codes include:

| HTTP | Code | Meaning |
| ---: | --- | --- |
| 400 | `agent_invalid_request` | Invalid id, checkpoint, history, input, field, or reasoning value. |
| 400 | `agent_model_not_supported` | Catalog row is not eligible for this agent. |
| 403 | `provider_disabled` | Existing provider permission failure. |
| 409 | `turn_in_progress` / `duplicate_turn` | Transient idempotency or serialization conflict. |
| 413 | `agent_context_too_large` | Input or post-compaction canonical context cannot fit the selected model budget. |
| 429 | `agent_busy` | Principal/global active-turn or queue limit reached. |
| 502 | `agent_runtime_unavailable` | Bridge/Pi SDK unavailable or turn execution failed. |
| 502 | `agent_compaction_failed` | Automatic checkpoint generation failed. |
| 502 | `agent_search_failed` | SearXNG/tool execution failed. |
| 504 | `agent_timeout` | Search or total agent deadline expired. |

After streaming starts, the same codes appear in `response.failed`. Internal
upstream bodies, stack traces, credentials, and query text are never returned.

Pi may resolve `prompt()` normally after recording an assistant message with
`stopReason: "error"` for an upstream HTTP/API failure. Treat that native
terminal state as `agent_runtime_unavailable`, retaining any earlier, more
specific policy failure. It must never produce `response.completed` or a
successful usage row merely because no JavaScript exception was thrown.

Ordinary Chat is not an automatic fallback. An attempted search or compaction
failure cannot become a green response solely because the model produced text
before the failure.

## Observability and Usage

TARGET: Logs and metrics identify one Hub request id, a hash of the
principal/conversation coordination key, API-key id/prefix, provider, endpoint
id, model, model-call count, search-call count, aggregate duration, and bounded
error class. They omit user and search content.

TARGET: The bridge reports model usage from every Pi model call, including
checkpoint generation. The Hub sums input, output, cache-read, and cache-write
tokens when supplied and writes one authenticated usage/request record for the
browser turn. It must not count the initial HTTP request, compaction call, and
internal agent calls as separate customer requests. Missing upstream usage
remains unknown; it is never converted to zero.

Search calls and latency are recorded as structured metadata. SearXNG has no
token price, so the first release does not add fictional search-token cost.
Any future paid search backend needs an independently visible usage/cost
bucket.

Lightweight bridge health reports only bridge/Pi/extension versions, policy
digest, active-turn count, queue depth, and readiness. It does not run
inference or search. Dependency checks that spend model/search work belong only
to manually started Admin preflight.

## Single-container bundle (opt-in deployment shape)

The default deployment runs the Hub and SearXNG as separate containers (see
`deploy/SPEC.md` and `docker-compose.yml`). For operators who want **one
container**, the repo also ships an opt-in `searxng-runtime` image target that
puts SearXNG inside the `ai-proxy-hub` image. The bridge rule below is
unchanged — the Pi bridge is always a separate sidecar; only the SearXNG backend
moves.

```mermaid
flowchart LR
  subgraph B1["bundle container (ai-proxy-hub image)"]
    H2["ai-proxy-hub :4000"]
    S2["SearXNG :8080"]
    H2 -. localhost .-> S2
  end
  R2["Pi bridge<br/>(pi-agent sidecar)"] -->|"PI_SEARXNG_BASE_URL<br/>http://ai-proxy-hub:8080"| S2
  H2 -->|"private authenticated request"| R2
```

- Build: `docker build --target searxng-runtime .`, or run
  `docker compose -f docker-compose.yml -f docker-compose.searxng-bundle.yml up -d --build`.
- Preview deployment derives the bundle mode from the running Hub container's
  `SEARXNG_BUNDLE=1` marker, with the image tag as a fallback. An explicit
  `--pi-searxng-bundle` override wins, and the rechecked pre-state must keep
  the same mode.
- The bundle keeps the same runtime contract: Hub runs as uid 1000, SearXNG as
  uid 977 (its own image user), SearXNG's `secret_key` is generated at
  container start, and SearXNG is never published to the host (only the private
  Compose network + the Hub's localhost can reach `:8080`).
- The bridge requires a writable agent dir: the Pi SDK persists
  `${PI_CODING_AGENT_DIR}/auth.json` and pi-web-access reads
  `${PI_CODING_AGENT_DIR}/web-search.json` from there. The pi-agent image sets
  `PI_CODING_AGENT_DIR=/tmp/pi-agent` (Compose tmpfs) and the image entrypoint
  materializes the baked locked-down config into it — see
  `deploy/pi-agent/docker-entrypoint.sh`.

## Deployment Contract

Production and Preview must run separate stateless Pi sidecars while remaining
independent from Hub health. Exact container names, network exposure, restart
semantics, tmpfs/hardening, environment migration, and `docker ps` visibility
are owned by `deploy/SPEC.md`; this document does not duplicate them.

Search-backend selection is operator-owned environment configuration on the
bridge: `PI_SEARCH_PROVIDER` (`searxng` default | `exa`),
`PI_SEARXNG_BASE_URL` (searxng readiness), and `EXA_API_KEY` /
`PI_EXA_BASE_URL` (keyed REST gateway override). Without a key use Exa's
hosted advanced MCP tool with the same filters, deadlines and result limits.
Never send custom gateway traffic to the hosted fallback. An unready selected
provider keeps the bridge process up with `ready:false` (503) exactly as a
missing SearXNG URL did before; an unknown provider name fails startup. The
pi-web-access provider defaults follow the same knob: the image bakes both
locked-down web-search configs and the container entrypoint materializes the
one matching `PI_SEARCH_PROVIDER`.

## Admin Preflight Contract

Pi must be covered by the manually initiated Admin preflight rather than the
passive health endpoint. The dependency tree, disabled/failure semantics,
real-search disclosure, and fake-service automated acceptance are owned by
`42-admin-preflight.md`.

## Verification and TDD Plan

After approval, implementation begins with failing tests for:

1. Exact package versions, frozen lockfile installation, Node version, and no
   runtime package installation.
2. Pi SDK initialization, request-scoped in-memory SessionManager construction,
   event mapping, terminal cleanup, and abort.
3. Pi startup with built-in tools off and only the two reviewed extensions.
4. Policy rejection of every non-allowed provider value (a different
   provider, `all`, junk — the turn fails closed and nothing is rewritten),
   pass-through of the operator-selected provider and defaulting when
   absent; policy sanitization of `workflow`/content fetch options and
   unknown args (turn continues, executed call pinned to
   none); policy rejection of non-object arguments, missing usable
   queries, malformed scoping knobs, too many calls/queries/results,
   oversized output, and timeout; the per-search internal retry budget
   (retryable class only, shared per-search deadline, no retry on 4xx or
   caller abort).
5. A fake vLLM tool-call loop plus fake SearXNG result producing the public SSE
   sequence and aggregate usage.
6. Authentication, provider permission, catalog/model eligibility, trusted-LAN
   identity, and ordinary text rate limiting.
7. Strict checkpoint/history validation; deterministic source rendering;
   tokenizer/profile context accounting; automatic no-tool compaction;
   retained-entry-before-`appendCompaction` reconstruction with
   summary-before-tail model ordering; 200-message rollover; checkpoint
   staging/commit/replay and repeated compaction; post-compaction failure; and
   proof that warm/cold runs seed equivalent messages without prior hidden tool
   state.
8. Per-conversation active-turn serialization, principal/global limits,
   short-lived duplicate detection, abort, hard-deadline backstop cleanup
   (one terminal, slot release, at-most-once resource dispose), and cleanup
   after every terminal path.
9. Redaction of prompts, history, queries, result snippets, provider
   credentials, and internal tokens from logs, errors, and health.
10. Pi/SearXNG failure leaving ordinary Chat and all native proxy routes
    healthy.
11. Eligible-model Default selection, ineligible-model Custom fallback,
    mid-conversation parameter and mode editing, legacy-history
    migration, route/tool separation, Stop behavior, searching/compaction
    states, full-transcript preservation, escaped and persisted reference
    results, explicit failure, and browser-only history disclosure.
12. Preflight dependency/skipping semantics and the fake end-to-end tool-call
    smoke, followed by controlled manual verification against real vLLM and
    SearXNG.
13. Compose service names, no host port or persistent volume,
    non-root/read-only/tmpfs hardening, health check, restart policy, and Hub
    startup when Pi is absent.
14. Shared-contract ownership: the generated entries match `contract.json`,
    and the limits, event names, and error codes the Hub and the bridge
    actually load equal the package.

Focused tests must run before repository-wide lint, test, build,
`test:deploy`, and `docker:check`.

## Rollout

1. Land the approved specs only.
2. Add failing bridge/policy tests and fake services.
3. Add the workspace package, locked dependencies, bridge, and policy extension.
4. Add the private stateless Compose service and health contract while the
   feature remains disabled.
5. Add Hub auth/model/turn/usage integration and the Admin preflight branch.
6. Add the browser Chat mode and canonical-context/SSE presentation.
7. Run local fake acceptance, then deploy disabled to Preview.
8. Enable Preview with its own token, run the real Pi preflight, and verify
   ordinary Chat during forced Pi failure.
9. Promote only after Preview passes. Production receives a distinct token and
   runs its own preflight.

## Approved Design Decisions

The following review choices were approved in this design discussion:

1. **Hub-owned policy extension:** maintain the small fail-closed extension
   that forces SearXNG and limits tool arguments. `pi-web-access`
   configuration alone is not the provider boundary.
2. **Stateless checkpointed turns:** use request-scoped in-memory Pi sessions,
   browser-owned portable checkpoints plus retained history, source-reference
   replay, automatic bounded compaction, and explicit failure when context
   still cannot fit. There is no hidden persistence or resume.
3. **Browser Chat only:** use an independent `/api/agent/chat` SSE route,
   Default-versus-Custom conversation modes, and live per-turn parameters
   (no mid-conversation locking). Hosted Responses/Codex search
   compatibility remains deferred and native proxy routes stay untouched.
4. **Search semantics:** make `web_search` available but not mandatory on
   ordinary Default turns, fail an attempted turn on search execution failure,
   and present deduplicated results as references rather than citations.
5. **Input scope:** support native image input in both modes. Agent mode accepts
   a bounded text/image user-content union on current and historical user turns,
   replays prior images through Pi session history, and passes current images to
   Pi's prompt API. Custom mode retains the existing native Chat attachment
   behavior. Selecting an image never changes the conversation mode.
6. **Real preflight search:** run one bounded real SearXNG query plus a short
   multi-call vLLM agent turn whenever an Admin manually runs preflight with Pi
   enabled.

Changing any of these choices requires updating this owner spec before tests.

## References

- <https://pi.dev/docs/latest>
- <https://pi.dev/docs/latest/extensions>
- <https://pi.dev/docs/latest/packages>
- <https://pi.dev/docs/latest/custom-provider>
- <https://github.com/earendil-works/pi>
- <https://pi.dev/packages/pi-web-access>
- <https://github.com/nicobailon/pi-web-access>

## Implementation Gate

The user authorized implementation on the dedicated feature branch. Follow
`AGENTS.md`: tests fail first, implementation is the smallest change that
passes them, and Preview remains the first shared live environment.

## Search executor reuse

Codex standalone search reuses the bounded SearXNG client and safe-result
policy but not browser conversation state, AgentSession, or per-turn budgets.
Its private endpoint and independent readiness are owned by spec 29. A
SearXNG response must contain a results array; an object without it is a
malformed backend response, not a successful empty search.

The request-scoped search bridge accepts `deepseek` as a provider and routes it
through the Hub's selected native endpoint. Chat Completions registration
uses DeepSeek's thinking format, `max_tokens`, and no developer role; the
credential is the scoped Hub key, never the official upstream key. Provider
identity participates in request-scoped model registry isolation.

### Resolved model limits

The Hub passes positive catalog context-window and output-token limits for the
exact resolved model to the private Pi bridge when available. The bridge validates
these fields and uses them both for Pi model registration and deterministic
context budgeting; absent limits retain the existing conservative defaults.
Provider/model/limit differences participate in the request-local registry key.
For small known windows, reserves shrink proportionally so budgeting remains
positive; output limits never exceed the resolved window.

### Native API and search independence

The resolved endpoint descriptor includes the selected native path. Pi registers
`openai-completions`, `openai-responses`, or `anthropic-messages` accordingly;
all model/tool rounds and compaction use that same protocol. A missing or
unsupported route fails explicitly rather than switching APIs. Reasoning is
passed in that protocol's native field, preserving the selected upstream value.
Enabling search only adds the reviewed tool and backend search instructions.
Provider-specific native thinking switches match the existing browser senders
(spec 40); native `none` is treated as the upstream representation of `off`,
not as a second UI choice. Enabled reasoning values remain unchanged.

The Hub's private endpoint descriptor may include `reasoningOffMode` with one
of `none`, `deepseek`, `omit`, `anthropic-disabled`, or
`anthropic-between-tools`. The Pi bridge validates and forwards this
Hub-resolved mode when constructing the native model adapter; it is not a
browser-controlled request field. The descriptor validator must accept every
mode the Hub can emit and continue rejecting unknown fields or mode values.
