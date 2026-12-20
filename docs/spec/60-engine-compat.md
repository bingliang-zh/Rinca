# Engine Compatibility Layer Spec

Status: Implemented by `deploy/engine-compat`. The layer is TypeScript, compiled
under the hub's own tsconfig conventions; `tensorfold-dsv41` declares
`/messages` with an empty tier list.

## Purpose

A native inference engine (Strata, TensorFold, vLLM, ...) exposes an
OpenAI/Anthropic-shaped HTTP API that is close to, but not equal to, what the
`self-host` provider contract in `docs/spec/20-target-self-host-vllm.md`
expects. The compatibility layer is a small standalone HTTP service hosted in
front of one engine so the hub only ever sees a conforming endpoint. It does not
serve inference, translate between protocols, or own any model state.

The layer has two modes. `strata` passes Strata's native Responses dialect
through. `tensorfold` translates Codex namespace/custom tools to the engine's
function schema. Both adapt native engine telemetry into the single metrics
contract below; engine-specific telemetry never reaches the Hub. Both modes preserve `web_search`
tool declarations (including `web_search_*` variants) and their options unchanged
when forwarding Responses requests; the engine remains responsible for accepting
and executing those tools. Profiles select one mode and declare only their
endpoint tiers and model facts.

```mermaid
flowchart LR
  A["Strata engine (rebecca)"] --> PA["engine-compat<br/>profile=strata"]
  B["TensorFold engine (spark)<br/>DSv4.1f or GLM-5.3, swapped"] --> PB["engine-compat<br/>profile selects the engine"]
  PA --> H["ai-proxy-hub<br/>self-host detection + forwarding"]
  PB --> H
```

The service's core value is that the hub's two detection requests,
`GET /openapi.json` and `GET /models`, are answered accurately. Everything else
is plumbing.

## Global Paths

One switch maps both public spellings to the single upstream spelling.

| Public path | Upstream | Behaviour |
| --- | --- | --- |
| `GET /openapi.json` | generated | Built in memory from the typed profile table. Never read from disk. |
| `GET /models`, `GET /v1/models` | `GET /v1/models` | Inject `max_model_len`, `input_modalities`, and per-endpoint image support; apply id rewrites. |
| `POST /messages`, `POST /v1/messages` | `POST /v1/messages` | Forwarded. Profile may inject `anthropic-version`. |
| `POST /chat/completions`, `POST /v1/chat/completions` | `POST /v1/chat/completions` | Forwarded. `reasoning_effort` passes through unchanged. |
| `POST /responses`, `POST /v1/responses` | `POST /v1/responses` | Codex Responses dialect adaptation when the profile enables it. |
| `GET /metrics` | sampled | Common versioned JSON metrics snapshot; no native engine format reaches the Hub. |
| `GET /health` | `GET /health` | Independent upstream health passthrough; never depends on metrics. Timeout maps to `503`. |
| anything else | — | `404` with an OpenAI-shaped error body. |

## Unified metrics contract

Every profile samples its engine independently of clients, immediately at startup
and every second thereafter, with bounded non-overlapping collection. Engine
format adaptation and rate calculation belong exclusively to compat. If a native
engine exposes telemetry on its health endpoint, compat may read it as an
internal telemetry source; compat's public health route never waits on metrics.

`GET /metrics` returns the latest successfully sampled JSON snapshot:

```json
{"version":1,"backend":"tensorfold","sampled_at":"2026-11-17T10:00:00.000Z",
 "phase":"decoding","running":1,"running_basis":"scheduler","queued":0,"capacity":4,
 "decode":{"tokens_per_second":50,"peak_60_seconds":72,"basis":"health-counter-window","measured_at":"2026-11-17T10:00:00.000Z"},
 "prefill":{"tokens_per_second":1000,"peak_60_seconds":1200,"basis":"completed-window-uncached","measured_at":"2026-11-17T09:59:58.000Z"}}
```

Backend is display metadata; phase, running basis, and rate basis use the existing
Hub vocabulary. Before any valid reading, a missing measurement is null, not
zero. Compat retains the last valid value, basis and original `measured_at`
independently for decode and prefill when a later sample has no new reading.
A retained reading is historical, not a new measurement: its timestamp never
advances, and it is never reinserted into the rolling peak. It remains available
after the peak expires, until replaced by a newer valid reading or compat
restarts. Zero is a valid reading; invalid or older readings cannot overwrite
the last valid one. Each rate always has its own object. The
peak is the highest valid sampled value within the preceding 60 seconds, using a
monotonic clock. On a rate basis change, its previous window is discarded;
different semantic bases are never combined. Sample timestamps are UTC ISO 8601.
Windows are in-memory, reset on restart, and skip invalid samples. Poll intervals
may skip when an earlier collection is still in progress; never overlap or
fabricate catch-up samples. A failed collection yields 503 until recovery, not a
fresh-looking cached result. Live decode cannot be inferred from completion-only
generation counters. The Hub validates and presents this contract only, and must
not read engine-specific health, derive rates, compute peaks, or retain stale
measurements as current.

## One Instance Per Host

Engines on one host alternate on the same upstream port, so one permanent
instance is enough and switching models changes `COMPAT_PROFILE` alone. Starting
a second instance per model is what previously left an orphan container
restarting against the same listen port; that layout is not reintroduced.

## Profile Table

`COMPAT_PROFILE` selects one entry. The entry decides three things at once:
which routes are registered, which endpoints the openapi document declares, and
the effort enum for each declared endpoint. Adding an engine means adding one
entry, unless it needs a new dialect.

| Profile | `/responses` | `/chat/completions` | `/messages` | Namespace tools | Custom tools |
| --- | --- | --- | --- | --- | --- |
| `strata` | `none, low, medium, xhigh` | same | same | native | native |
| `tensorfold-dsv41` | all seven named tiers | same | declared, no tiers | rewrite | rewrite |
| `tensorfold-glm` | `none, low, high, max` | same | not declared | rewrite | rewrite |
| `tensorfold-qwen38` | `none, low, medium, xhigh` | same | same | rewrite | rewrite |

Model ids are not part of the table: the engine reports them, and the operator
declares their facts below.

Declaration rules:

- Declared tiers are the engine's truly distinct tiers, exposed verbatim. Other
  accepted spellings pass through untouched; the proxy never normalizes aliases.
- `[]` means "endpoint served, reasoning effort not controllable on it".
  `tensorfold-dsv41` uses this: `/messages` accepts the Anthropic effort field
  but ignores it, while Anthropic-native `thinking.budget_tokens` does work.
- An absent key means "endpoint not served", so the route is not registered and
  the document omits it. `tensorfold-glm` uses this: `/messages` ignores effort
  and rejects `thinking`.
- `none` is declared only where it is a real distinct tier. The frontend `off`
  maps to the standard field for the endpoint (see "Standard Request Contract");
  the proxy only forwards what the standard allows. Declaring `none` is
  therefore not what makes `off` selectable: every endpoint except an Anthropic
  model that cannot stop thinking offers `off`, and `none` never appears as a
  menu entry because `off` is its UI word.

## Standard Request Contract

The hub speaks the official request shape of each public API to a self-host
endpoint, and a profile consumes exactly that shape. Anything an engine cannot
consume is accommodated between the proxy and the engine, never by inventing a
hub-side vocabulary.

| Endpoint | Official contract | Effort | Off |
| --- | --- | --- | --- |
| `/responses` | OpenAPI 3.1, `openai/openai-openapi` | `reasoning.effort` | `reasoning: { "effort": "none" }` |
| `/chat/completions` | the same specification | `reasoning_effort` | `"reasoning_effort": "none"` |
| `/messages` | Anthropic Messages reference plus the SDK types generated from its internal specification | `output_config.effort` | `thinking: { "type": "disabled" }` |

Anthropic publishes no OpenAPI document, so its normative machine-readable
contract is the SDK's `ThinkingConfigParam` union; `{ "type": "disabled" }` is a
member of that union. Omitting `thinking` is not off: the reference defines that
as "the model's own default", which differs per model.

Consequences:

- Off is a field the API being spoken already defines, never a vocabulary the
  hub invents, so each caller sends the off field of that API:
  `reasoning.effort` `"none"`, `reasoning_effort` `"none"`, or `thinking.type`
  `"disabled"`. A declared `none` tier states the same thing about one endpoint
  and never changes the wire shape. An endpoint that declares no tiers receives
  no reasoning field at all, which is what an uncontrolled endpoint means.
- A standard field the engine cannot consume is the proxy's problem. Where the
  profile declares no `/messages` tiers, the proxy drops `thinking: { "type":
  "disabled" }` before its engine and lets the engine keep its own default; a
  `thinking` value the engine does understand, such as a budget, passes through.
- Provider differences that are themselves official stay where the provider is
  selected. The Anthropic per-model table, including models whose off is
  `between_tools` and models that cannot turn thinking off, never reaches a
  `self-host` route.

## openapi Document

Generated in memory from the table above, one `requestBody` schema per declared
endpoint, using the field each protocol carries effort in:
`reasoning.effort`, `reasoning_effort`, `output_config.effort`. An endpoint with
no declared tiers omits the effort property instead of declaring an enum the
engine would ignore. Keeping the document derived from the same table as the
router removes the current failure mode where a disk file drifts from the code
(it currently declares two paths for three served ones, and one shared seven
value enum for all endpoints).

## Codex Responses Dialect

TensorFold implements the OpenAI-shaped Responses subset without Codex's tool
extensions, so those need a round trip. Strata implements both natively
(`serve/responses.py`) and keeps client-executed tool declarations native.
Both profiles drop hosted `web_search` and `web_search_*` declarations, including
search-only tool choices (falling back to `auto`); search execution belongs to
Codex and the standalone Hub endpoint in spec 29, never to compat.

```mermaid
sequenceDiagram
  participant H as hub
  participant P as compat proxy
  participant E as engine
  H->>P: POST /v1/responses (namespaces, custom tools, stream)
  P->>E: flattened function tools, custom tools as {input: string}
  E-->>P: SSE
  P-->>H: reverse rewrite at event boundaries
```

- Nested `namespace` tools flatten with `__` separators: `web.run` becomes
  `web__run`, and `outer.inner.patch` becomes `outer__inner__patch`. Plain
  function names stay unchanged. Names use ASCII letters/digits/underscore/hyphen; no artificial length
  limit is imposed (TensorFold accepts long flattened connector names). Invalid names and collisions
  return HTTP 400; compat never hashes, sanitizes or truncates names.
  Descriptions retain the full original qualified tool name. The return mapping,
  history and explicit/allowed tool choices all use this same flattening.
- `custom` tools become single-field functions, because a custom tool carries
  free-form text and no schema. Their format constraints remain in the function
  description, and custom calls/results round-trip in JSON and SSE.
- TensorFold receives Codex’s standalone `agent.goal_objective` context as a
  user-role text message in the original input position when it is encoded as a
  `function_call_output` without `call_id` and carries a string output. Compat
  preserves the goal text without fabricating a call or rewriting ordinary
  tool results. Strata receives the original item.
- Unsupported non-client-executable tool types are rejected with HTTP 400 before
  dispatch, never silently dropped or misrepresented as executable functions.
- The reverse rewrite runs on all three paths that carry output items:
  the non-streaming response, every `response.output_item.added`/`.done` event,
  and the full snapshot inside `response.completed`. Divergence between them
  shows up as stream and final result disagreeing.
- `response.function_call_arguments.delta` is swallowed for custom tools until
  `.done`, which emits the custom input delta and done events in order. Otherwise the
  wrapper's own `{"input": "` leaks into the streamed text.
- Only complete events are rewritten; bytes are forwarded as soon as an event
  terminator arrives.

## Non-Goals

- Reasoning replay payloads. Per hub policy, non-`openai-codex` models drop
  `reasoning` input items and `encrypted_content` before dispatch
  (`server/src/selfHostContentCompat.ts`), so no engine here mints or decodes an
  encrypted-reasoning envelope.
- Protocol conversion between Messages, Chat Completions, and Responses. See
  `AGENTS.md` section 1.
- Context windows and image support are operator-declared through env, because
  engines do not report them.

## Environment Contract

Model facts have no defaults. Engines do not report them, and a wrong value
silently misroutes requests, so each profile reads its own prefixed variables
and refuses to start when a required one is missing or when the engine reports
an id that is not declared. A model swap therefore changes `COMPAT_PROFILE`
while every prefixed block stays in the same env file; the swap script ships the
same blocks so a host that is provisioned by a service manager stays correct.

| Variable | Meaning |
| --- | --- |
| `COMPAT_PROFILE` | Profile id. |
| `UPSTREAM_HOST`, `UPSTREAM_PORT` | Engine address; constant across a host swap. |
| `LISTEN_HOST`, `LISTEN_PORT` | Address the hub dials. |
| `HEALTH_TIMEOUT_MS` | Upstream timeout for the `/health` and `/metrics` telemetry reads, default `2500`. |
| `<PREFIX>_MODEL_CONTEXT_LENGTHS` | Required JSON map, advertised id to `max_model_len`. Missing or empty refuses to start. |
| `<PREFIX>_IMAGE_INPUT_MODEL_IDS` | Required JSON list of ids that accept image input. `[]` is a valid declaration; absent refuses to start. |
| `<PREFIX>_MODEL_ID_REWRITES` | Optional JSON map, verbose upstream id to advertised id. |

`<PREFIX>` comes from the profile: `STRATA`, `DSV41`, `GLM`. See
[`deploy/engine-compat/engine-compat.env.example`](../../deploy/engine-compat/engine-compat.env.example).

## Spark production image-input invariant

The production Spark profiles `tensorfold-dsv41` and `tensorfold-glm` must
start with Vision enabled and advertise their served model IDs as image-capable.
Their service launchers must fail closed rather than start a text-only engine
when Vision is disabled. The DS configuration must persist `VISION=1`, and the
GLM managed configuration must explicitly set it. A switch or supervised
restart must preserve these settings and recreate the corresponding compat
profile. The switcher must refuse to advertise either Spark profile unless its
running rank-0 container includes `--vision`; it checks before replacing the
existing compatibility container. Deployment acceptance must verify real image
input on every advertised endpoint; catalog metadata alone is not proof of
vision support. Exercise both profiles through the production hardware switch
and after a service restart.
Do not reduce memory safety thresholds or silently disable Vision as recovery.
For the operational procedure, see the
[Spark Vision runbook](../../deploy/engine-compat/SPARK-VISION-RUNBOOK.md).

## Validation

Four layers, each catching a different class of mistake:

| Layer | Gate | Catches |
| --- | --- | --- |
| Compile time | `compat.ts` imports the hub's `ModelEndpointPath`, and the profile table plus the openapi generator live in that file | A tier declared on an endpoint the hub does not know, or a field the hub contract does not have |
| Layer unit tests | `deploy/engine-compat/compat.test.ts` | Namespace and custom-tool translation, the three streaming paths, the id rewrite, refusing to advertise an undeclared model |
| Hub contract tests | `server/tests/engineCompatContract.test.ts` | The generated document and advertisement run through the real detection path and the real harness thinking-level rules, so thinking levels and thinking-off mode must equal the declared table |
| Deployment smoke | `deploy/engine-compat/README.md` | The running instance points at the active engine, uses the matching profile, answers `200`, and no second instance competes for the listen port |

Compile time and the contract tests together mean a profile cannot ship unless
the hub reads it the way the table declares it.
