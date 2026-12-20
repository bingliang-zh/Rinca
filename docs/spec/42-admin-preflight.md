# Admin Service Preflight Spec

The incident-derived live suite is documented in
[`deploy/e2e/README.md`](../../deploy/e2e/README.md). It runs only when Self-host
coverage is `full`. Existing runtime pings alone do not establish
native Harness task, artifact, control, compaction or replay correctness.

Status: Existing preflight and the Pi web-agent branch are implemented. The Pi
branch remains subject to the implementation gate in
`22-target-web-search-adapter.md`.

This document owns the Admin preflight behavior. Provider detection remains
owned by `12-target-provider-routing.md`; ComfyUI job semantics remain owned by
`21-target-comfyui.md`.

## Purpose and Safety Boundary

TARGET: Preflight is a manually initiated production-style diagnostic. It
tests the Hub from local storage through configured upstreams and, where
possible, through the Hub's authenticated public API. It is not a passive
health endpoint.

TARGET: The Dashboard must make the cost boundary clear: a full preflight can
perform short LLM inference, generate one low-quality image, ping ComfyUI, and,
when the Pi agent is enabled, run one real SearXNG-backed web search. It must
never run on page load, on a timer, or from the ordinary lightweight
Detect/Ping actions.

TARGET: Only an authenticated Admin session with a valid CSRF token can start
preflight. `POST /admin/api/preflight` atomically starts a singleton background
job and returns its SQL-backed snapshot immediately with HTTP 202. It does not
hold the triggering HTTP request open until diagnostics finish. At most one
Admin job may run. The CLI is an HTTP client of this same authenticated Admin
API, never a second worker or SQLite connection. It accepts `--base-url`
(default `http://127.0.0.1:${PORT:-4000}`) and an existing Admin session cookie
through `AI_PROXY_HUB_ADMIN_COOKIE`. It fetches the session CSRF token before
starting the job, then polls the same run until terminal. Redirects, HTTP errors,
and replacement by another run fail explicitly; credentials are never printed.
Trusted-LAN deployments use the existing trusted-LAN CSRF contract without a
cookie. The Docker wrapper forwards the cookie without a value in command-line
arguments. No offline fallback or independent diagnostic execution is supported.

TARGET: While the job is running, an authenticated Admin may cancel it with
CSRF-protected `POST /admin/api/preflight/cancel`. Cancellation atomically
changes the durable phase to `cancelled`, records a completion time and reason,
aborts the in-process probe signal, and returns the current snapshot. A
cancel request racing with completion is idempotent: it returns the already
terminal snapshot and never starts or cancels another run. Partial nodes remain
visible, and a cancelled run can be started again normally.

TARGET: Preflight may create a uniquely named temporary API key so real public
routes can be exercised. The key must be deleted in `finally`; ComfyUI rows owned by
that key are deleted through the existing foreign-key cascade. Existing API
keys and their provider settings must be unchanged after a run. Request-log
rows owned by the temporary key are diagnostic noise and must be removed during
the same cleanup so preflight does not alter customer-facing usage totals.

TARGET: The `provider.models-api` node compares the authenticated Codex-format
`models` envelope with the canonical `data` rows in the same response, using
[the format-only catalog contract](10-public-api.md). New model ids require no
registered metadata table. A fabricated effort/default/limit/modality, missing
or extra model, or malformed envelope fails; a genuinely empty catalog warns.
Preflight must never require runtime facts to match installer recommendations.

## Dependency Tree

TARGET: Results form a dependency tree rather than a flat checklist. Every
node contains:

- stable `id`, `group`, and human-readable `label`;
- optional `parentId` naming the prerequisite node;
- `status`, `reason`, and elapsed `durationMs` when complete.

TARGET: Complete node statuses are `pass`, `warning`, `fail`, or `skipped`.
The job phase may additionally be `cancelled`; cancellation does not invent
results for probes that did not finish.
`skipped` is neutral and does not change the report's overall status. Overall
status is fail when any node fails, otherwise warning when any node warns,
otherwise pass.

TARGET: A child that requires a failed, unavailable, or unconfigured parent
must not execute. It completes as `skipped` and names the prerequisite in its
reason. This rule applies recursively. Independent branches continue.

TARGET: The background worker converts its internal `check-start` and `check`
events into SQL node upserts. Every committed state change increments a
monotonic `revision`. The SQL snapshot, not an in-memory event buffer or an
open browser request, is the authoritative job state.

### Failure finalization

TARGET: When an unexpected worker error terminates a run, atomically record
the failed job phase, completion time, and original error, and finalize its
remaining `running` nodes as `skipped` with an explicit interruption reason
and elapsed duration. Preserve completed node results. A failed run must not
appear to have active probes in the Admin view. Abort outstanding in-process
probes on this failure path; late events must not change a terminal snapshot.
Startup recovery must apply the same node finalization to interrupted runs.
This does not change the cancellation contract above.

TARGET: Verify Admin background jobs through the authenticated,
CSRF-protected Admin routes, not by starting another worker process against
the live database. A persisted lock error must not be described as database
corruption or as a currently held lock without independent evidence.

## Branches and Checks

TARGET: Core checks cover Admin session/CSRF context, SQLite integrity and
foreign keys, the self-cleaning API-key lifecycle, usage/pricing data shape,
settings storage, and built Admin/App assets.

TARGET: Account checks report OpenAI subscription and GitHub Copilot login
state. A disconnected optional account warns rather than fails.

TARGET: Copilot account and catalog checks remain visible without saved
credentials and report the unconfigured state. Verify and LLM probes are
skipped when no callable model is available. Persisted results remain visible
and retryable after credentials change.

TARGET: Every registered Extra provider has a preflight connectivity check,
including a read-only Breeze TTS health check. An unconfigured Extra provider
warns; a configured but unreachable provider fails. The provider-to-check
mapping is exhaustively typed so new registry entries cannot silently pass.

TARGET: Every LLM provider branch runs catalog detection first. Provider E2E
verification runs only when detection found a configured, available model. A
Self-host branch has one Detect child per configured endpoint and one Verify
child per available endpoint. Unavailable endpoints have skipped Verify
children rather than synthetic E2E failures.

TARGET: Starting preflight from the Dashboard first opens a configuration
dialog. Provider rows align their coverage controls alongside the labels on
wide screens and stack on narrow screens. On short screens the dialog content
scrolls independently so Cancel and Start stay reachable. Each LLM provider
independently selects `quick` or `full`. Defaults are
`full` for Self-host and `quick` for every other registered LLM provider.
The selected profiles are submitted with the authenticated preflight request
and recorded in the final report, including unconfigured providers. The retired
`extended` value is accepted only as a compatibility alias normalized to `full`,
so stored snapshots and older Admin clients keep working.

### Full incident-derived Agent E2E

TARGET: Quick keeps its representative route cases, default choices and
inference cost. Full runs the complete provider matrix and, only for Self-host,
also runs the shared live Agent suite serially after the existing checks. No
other provider's Full runs Agent cases; this does not authorize hosted fallback
for Agent cases. The UI explicitly explains the added cost and temporary
workspace writes. Stored snapshots and older clients that still send the
retired `extended` value are normalized to `full` and remain compatible.

TARGET: Self-host Full creates two uniquely named temporary API keys restricted to
Self-host. It waits at most three minutes for host supervision to provision
both owners through the authenticated `/api/v1/models` catalog. Readiness
requires real self-host models and agreement with the authorized catalog;
HTTP 502/503 during binding publication/runtime startup is retried; other
unexpected statuses fail.
Missing configuration, provisioning timeout or an empty self-host catalog fails
the prerequisite, skips dependent cases, and still cleans up the keys.
A valid initially empty bindings map is allowed: supervision must be able to
provision the first diagnostic owners without requiring an unrelated customer.

TARGET: The suite uses the same public Hub routes as the standalone runner,
never direct private runtime task calls or a Docker child process. It covers
native terminal SSE/gzip acceptance with real browser-origin request headers,
public search continuation and request
correlation, CSV attachment/tool/file/published download/replay, advertised
vision and image-only follow-up, same-session model switching, owner-local
manual compaction, website ZIP/assets/security/revision, cross-owner and path
isolation, Stop/recovery/reuse, and session-deletion capability revocation.
Each available self-host Harness model also runs four real file-based Goal
cases: original completion, four productive turns before reporting, rejected
proof followed by valid correction, and repeated unchanged observations across
continuations reaching the expected `blocked/no_progress`. The latter is a
passing negative case, not a completed Goal. Accepted proofs must reference a
successful persisted non-report tool result with a nonempty exact observation;
file bytes are verified independently. A rejected-report recovery must prove
that the deliberately invalid source was rejected, not merely any tool error.

TARGET: Every case emits a stable `service.agent-e2e.*` node with its prerequisite,
start event, bounded duration and sanitized result. Capability-dependent checks
skip rather than pretend to pass; a failed case skips its dependent descendants
while independent cases continue. Real upstream failures remain failures.
Per-request/case deadlines and Admin cancellation bound execution. No raw
model/tool content, key, internal capability or preview URL enters job results.
Browser rendering/iframe JavaScript, native-client discovery, large-catalog
OOM, forced 256k compaction and crash recovery remain outside this API suite.

TARGET: Cleanup uses a separate bounded signal after failure or cancellation:
delete only synthetic sessions, then delete diagnostic request rows and both
temporary keys in `finally`. Key revocation lets the normal supervisor remove
bindings and stop those owners; owner volumes follow existing retention policy.
Cleanup failure is visible as a failed node, never a silent pass. After Admin
cancellation the existing terminal SQL fence is preserved; a late cleanup failure
is additionally logged as a sanitized operational error instead of reopening
the cancelled job. Existing
customer keys, settings and workspaces remain untouched.
Self-host Full Agent E2E case nodes are retryable by running a fresh isolated suite up to the
target case, including its prerequisites and cleanup, and persisting only the
requested retry result; no stale workspace or credential is reused.

TARGET: Azure Chat Completions probes in both `quick` and `full` use
`max_completion_tokens`, consistent with the native diagnostic request
contract in `12-target-provider-routing.md#azure-verify-request-contract`.
This does not change public request passthrough or other native protocols.

TARGET: `quick` performs live scoped and unscoped route smoke checks for one
representative model on every wire API advertised by the provider. Each route
is exercised with a small non-streaming and streaming request. It does not
expand every model, every reasoning effort, or near-limit context.

Both `quick` and `full` also run one short self-host Responses model-switch
transcript probe when a self-host Responses model is available. The probe
prefers `qwen3.8-27b-nvfp4`, then another Qwen model, then the first
self-host Responses model. With one Qwen and one non-Qwen model available, it
still runs exactly one probe against the Qwen model; it does not assume two
available Qwen models or two available self-host endpoints. It uses the
unscoped Hub route, a short streaming request, and a small fixture containing a
leading developer instruction, historical assistant `input_text`, a tool
result, and the current user turn. Historical assistant content is represented
with the Responses request-side `input_text` block type; the response-side
`output_text` block is not valid when that transcript is sent back as input to
strict self-host Responses implementations. It is intentionally a single
lightweight compatibility check rather than a model/endpoint Cartesian product
or a context-load test.

TARGET: OpenAI Codex subscription probes keep their request small through the
prompt and exact-output instruction, but omit explicit output-token limit
fields on both Chat-Completions and Responses. The subscription backend is the
authority for model-specific request parameters, and models such as
`gpt-5.6-sol` reject `max_output_tokens`. This exception belongs only to
preflight request construction; ordinary Hub forwarding remains transparent.

TARGET: Representative OpenAI Codex route probes prefer `gpt-6-luna` with
reasoning `xhigh` when that model and effort are advertised, then fall back to
`gpt-5.6-luna`. Self-host
representative routes use the catalog's first/default model, which prefers
Qwen. Representative self-host efforts use each catalog row's
`default_reasoning_level`, yielding `xhigh` for Qwen and `xhigh` for DeepSeek
when advertised (DeepSeek keeps `max` as a supported effort, but its default
is `xhigh` so the TUI picker pre-selects a primary-menu value; see
`20-target-self-host-vllm.md`). If a preferred model or effort is absent,
preflight falls back deterministically to an advertised model/effort and never
invents an unsupported capability. Full coverage still tests every advertised
effort; these preferences select only the representative stream, near-limit,
and route-smoke cases.

TARGET: `full` tests every available model on every advertised wire API.
Self-host targets are built from each physical endpoint's unmerged model rows,
so two servers exposing the same model id are both exercised. Each wire-API
target runs:

- one small non-streaming baseline without a reasoning field;
- one small non-streaming request using a representative advertised effort;
- one small non-streaming off probe, described below, where the endpoint offers
  off;
- one small streaming request using a representative advertised effort, or no
  reasoning field when none is advertised.

The effort ladder is not a preflight concern. The tiers an endpoint serves are
declared by its compatibility layer and proven by that layer's declaration and
contract tests (`60-engine-compat.md`), so a run pings one effort rather than
repeating the matrix on a GPU.

The off probe is the one reasoning branch a declaration cannot prove, so it is
always live-verified: each wire API carries off in its own standard field
(`60-engine-compat.md`, "Standard Request Contract"), and an engine that
ignores that field still answers successfully. The probe therefore asserts both
halves: it sends that field, and a non-streaming response that still carries a
thinking artifact (`thinking` or `reasoning` content block, `reasoning_content`,
or a non-zero reasoning token count) fails the case. A target with no declared
off tier runs no off probe, because its request must carry no reasoning field.

Each logical model target runs exactly one additional non-streaming near-limit
request, rather than repeating the same large prefill on every advertised wire
API. A logical Self-host model target is identified by physical endpoint plus
model id; a subscription target is identified by provider plus model id. The
near-limit request prefers Responses, then falls back to Chat Completions and
finally Messages when the preferred API is not advertised. It uses that
wire API's cheapest advertised reasoning effort — the first (lowest) tier the
model advertises — and depends on that API's baseline. Cheap reasoning keeps
the expensive long-context prefill fast and keeps thinking tokens out of the
output budget (see `20-target-self-host-vllm.md`). When the model advertises
no reasoning, the long-context probes carry no reasoning field at all.

Reasoning, streaming, and context are intentionally not multiplied into a
Cartesian product. The suite proves each API capability while treating context
capacity as a property of the underlying model target and avoiding repeated
large-context prefill. Near-limit means a conservatively estimated request
near the catalog context window with a budget-aware output reserve. Its large
payload is a stable prefix and the run- and case-unique marker appears near the
end, so repeated diagnostics can reuse upstream prefix-cache blocks without
making two full prompts identical. This validates near-limit request acceptance
and response behavior; it is not a forced cold-prefill benchmark. Preflight
does not send medium-context, separate high-load, overflow, unsupported-effort,
fault-injection, or concurrency-stress cases.

TARGET: Near-limit and long-prefill probes set the wire API's output-token
field to the 512-token near-limit reserve (`max_output_tokens` for Responses,
`max_tokens` for self-host Chat Completions and Messages,
`max_completion_tokens` for subscription Chat Completions). Small native
Responses probes, including the model-switch transcript probe, also reserve
512 output tokens: reasoning may consume the entire old 16-token cap before
producing any answer. Other small probes retain the 16-token cap; subscription
Responses probes retain their documented omission of explicit output limits.
An incomplete Responses stream remains a failure, never a successful completion. Both near-limit case kinds subtract that
same 512 reserve from their window share when calculating the input target.
The larger reserve exists because these probes still carry a reasoning
field (the cheapest advertised tier) and even low-effort thinking consumes
some output tokens before producing the content anchor; vLLM v0.28.0 counts
thinking tokens against the output cap, so the
legacy 16-token cap left zero content room and turned every model-level probe
red with an empty anchor even though long-context ingestion worked. A probe
that still cannot echo the anchor under the 512 reserve is a genuine thinking
degeneration.

TARGET: Every near-limit prompt — direct near-limit cases and long-prefill
probes — ends with `Reply with exactly <anchor>`, where the anchor is the first
eight lowercase hex characters of the SHA-256 of the run nonce and case id, so
it is unique per preflight run and per case. After structural validation,
preflight extracts the model's text from the response (JSON and streaming
shapes for all three wire APIs) and compares it, with trailing punctuation and
whitespace stripped, against the anchor. A mismatch fails the case with a
reason naming the expected and received values. A pass therefore demonstrates
that the prompt tail — the instruction sits at the end of a
multi-hundred-thousand-token prompt — actually reached the model; a plain `OK`
would not prove tail ingestion.

TARGET: A near-limit case receives its catalog context window and calculated
input-token target as explicit planning values. The visible label includes
both values as `<target> / <window> tokens`, and request construction reuses
that same target value rather than independently recalculating it.

TARGET: When Self-host capability probes use direct endpoint routes, each
logical Self-host model target additionally runs one streaming long-prefill
probe through the Hub's unscoped route at 55% of the catalog context window.
Direct near-limit probes never cross the Hub's upstream wall, so this probe is
the regression check for the Hub first-byte budget. It reuses the near-limit
wire-API preference, representative reasoning effort, and twenty-minute
deadline. The probe runs in the same per-endpoint heavy-probe serialization
lane as the direct near-limit probe so two cold large prefills cannot overlap
on one physical endpoint.

TARGET: Near-limit requests use a twenty-minute total deadline and matching
request transport header/body timeouts;
the HTTP client's shorter defaults must not terminate a valid long prefill.
Transport failures include a bounded underlying cause name, code, and message
when available instead of persisting only a generic `fetch failed`.

TARGET: When Self-host capability probes use direct endpoint routes, each
logical Self-host model target additionally runs one streaming long-prefill
probe through the Hub's unscoped route at 55% of the catalog context window.
Direct near-limit probes never cross the Hub's upstream wall, so this probe is
the suite's realistic large-model check against the Hub first-byte budget
(2026-08-27 regression window). It reuses the near-limit wire-API preference,
representative reasoning effort, twenty-minute deadline, and content-anchor
validation, and it runs in the same per-endpoint heavy-probe serialization
lane as the direct near-limit probe so two cold large prefills never overlap
on one GPU.

TARGET: The long-prefill probe has a public-edge twin of identical size and
shape that targets the instance's public, Cloudflare-fronted origin instead of
loopback — the address real users reach. The public base resolves to
`https://PUBLIC_DOMAIN`, with an explicit `PREFLIGHT_PUBLIC_BASE_URL`
override, and when neither is configured the twin is reported as skipped with
that reason instead of failing or being silently dropped. The twin carries its
own case id and content anchor, so loopback and public results are reported
independently.

TARGET: Full Self-host capability requests target the selected physical
endpoint directly using its native wire API. Hub route behavior is tested
separately with the same lightweight scoped/unscoped smoke checks used by
`quick`; preflight must not add a public endpoint-selection override. OpenAI
Codex and GitHub Copilot capability requests continue through authenticated
Hub provider-scoped routes. Live route smoke is representative rather than a
duplicate of the complete capability matrix; exhaustive route selection is
covered by provider-resolver automated tests.

TARGET: Independent LLM targets execute concurrently without turning
preflight into a stress test. Only the GPU-heavy probes — the direct
near-limit probe and the Hub long-prefill probe — use one serialized lane per
physical Self-host endpoint, so two cold large prefills never overlap on one
GPU while different Self-host servers and providers make progress in parallel.
Light capability cases (baseline, reasoning, and stream probes) are not
lane-bound: they launch concurrently on the same endpoint or provider, gated
only by their baseline prerequisite (a child whose baseline did not pass is
skipped, and the dependency is resolved rather than snapshot-tested while the
baseline is still in flight) and by the public-Hub start-rate limiter for
non-direct routes. Each provider owns its public-Hub start-rate limiter;
different subscription providers may start requests concurrently, while
requests through the same subscription remain paced by that limiter. Route
smoke cases are independent lightweight probes that launch concurrently once
the provider's capability phase finishes, so route smoke starts as soon as
its capability cases finish rather than waiting for unrelated providers.
Self-host route smoke still waits for every physical Self-host capability
phase, preventing Full direct probes and route probes from competing for the
same backend.

TARGET: Azure's branch is:

```text
Azure image service
└── Ping: authenticated GET /models
    └── Generate: POST one minimal low-quality image through
        /api/image/gen
        └── Artifact: decode and validate a non-empty returned image
```

If Ping fails or Azure is unconfigured, Generate and Artifact are skipped.
The request uses one configured model, `n: 1`, `quality: low`, PNG output, and
the smallest supported square size exposed by the current API contract.

TARGET: ComfyUI's branch is:

```text
ComfyUI service
├── System stats: GET /system_stats
└── Queue status: GET /queue
```

Both checks are independent, retryable, read-only nodes and perform no prompt
submission, upload, or render.
System stats confirms the configured service responds successfully. Queue
status requires a JSON object with `queue_running` and `queue_pending` arrays
and reports their counts; task details are not included. If ComfyUI is
unconfigured, both nodes warn. If it is configured but unreachable, both nodes
fail independently so the results distinguish basic service reachability from
the queue endpoint. Workflow execution and artifact validation belong to the
native ComfyUI workspace, not the Hub's preflight. `/object_info` is excluded
because its response may be large and is not needed for a lightweight check.

TARGET: Azure AI Speech has an independent connectivity node in `Extra
services`; it is not an LLM provider profile and does not synthesize billable
speech during preflight:

```text
Azure AI Speech
└── Ping: POST /sts/v1.0/issueToken
```

An unconfigured Speech service reports a warning. A configured service must
return a non-empty authentication token for the node to pass; token contents
must never be included in the result or logs. The node supports retry without
rerunning other checks.

TARGET: Every configured Extra Service has an independent, retryable, bounded
connectivity check. Breeze TTS uses its validated `/health` endpoint and
ComfyUI Ops uses authenticated `/v1/status`; unconfigured optional services
warn and configured failures fail without suppressing independent branches.
Neither credentials nor response bodies are included in diagnostic reasons.

TARGET: Agent workspace has a separate configuration node, one host-supervision
node, and exactly one retryable node per configured runtime, distinct from the
Pi web-search bridge. An absent runtime configuration warns; malformed bindings
or missing persistent signing secret fail. Each runtime node merges the two
halves of "this owner can work" into one result: its container state from the
host supervisor's per-owner report, and its authorized catalog read through
`/api/v1/models`. A stopped container fails without consulting the catalog; an
unavailable or empty catalog fails; a supervisor that has not reported warns,
because the container state is then unknown. Without host supervision the
operator owns the lifecycle and only the catalog is claimed. No node discloses
tokens, URLs, or response bodies, creates sessions, or runs tools.

TARGET: The required Pi web-agent capability branch is:

```text
Pi web agent · Health
└── pi-web-access and policy registration
    └── SDK initialization and model availability
        └── web_search tool-call smoke
```

This branch lives in `Extra services`; Pi is an agent execution layer rather
than an LLM provider. It always runs in the default preflight. Missing or
unhealthy capability is a `fail`, not an optional-feature warning. Detailed
policy, model eligibility, search limits, and success semantics are owned by
`22-target-web-search-adapter.md`.

Health requires a successful HTTP response from the lightweight Pi bridge
`GET /health` endpoint with `ok: true` and `ready: true`. This step does no
model or search work. Version metadata is informational and is not required
or compared by preflight.
Registration verifies the effective tool allowlist and Hub policy digest.
SDK initialization creates and disposes a request-scoped in-memory
SessionManager/AgentSession and proves the first available Agent-compatible
model in preflight order can be configured without sending a prompt or
creating persistent state. The order is the first eligible self-host model in
catalog order; if none exists, the first eligible hosted-provider model is
selected through its Hub provider route. OpenAI Codex prefers
`gpt-5.6-luna` when advertised, but any discovered model with the callable
Chat Completions route is valid. Hosted-provider probes use a short-lived
preflight API key and exercise the same provider-agnostic public contract. A
self-host selection that resolves back through the Hub relay (a paired device)
authenticates with that same preflight key; a direct device endpoint carries
its own data token instead.

The final smoke sends one very short instruction that requires exactly one
`web_search` call through real SearXNG. It passes only after preflight observes
the tool start, tool completion, at least one safe HTTP(S) source, model
continuation, and aggregate usage shape. Model text that merely claims it
searched is not evidence. This check has its own bounded agent/search deadlines
and must not inherit the twenty-minute near-limit timeout.

When the required agent capability is not configured, Health fails and all
descendants are skipped. An unavailable bridge, version or policy mismatch,
SDK/model failure, or failed real search fails its node and skips dependent
descendants. Other preflight branches continue.

## Dashboard Presentation

TARGET: `Run preflight` lives in Dashboard, never in the global top bar. Before
the first run the panel stays compact. During a run it renders one group root
per branch and streams descendants into a visible tree with connector rails.

TARGET: Clicking `Run preflight` opens the profile dialog and does not start
network inference until the Admin confirms. While a run is active the action
is disabled. The dialog explains that Full includes near-limit context work and,
for Self-host, live Agent E2E using two disposable owner workspaces. It also states that the Extra services branch performs one real SearXNG query
and a short multi-call agent turn with external network traffic. Pi
verification is included in both `quick` and `full`; its bounded branch does
not change with the LLM matrix profile.

TARGET: The profile dialog owns the current coverage draft. Its initial values
are `full` for Self-host and `quick` for the other current providers. It lists
every provider visible in Dashboard, with an independent profile choice and the
same provider name. Starting a run sends a profile for each visible provider.
An unknown provider returned by a newer server is reported in the dialog and
prevents starting instead of being silently ignored. Frontend and backend
preflight provider defaults are exhaustive records tied to the canonical
server Provider type, so adding a provider without updating them fails the
TypeScript build. A provider omitted from a successful diagnostics response
is a failed detection, not an implicit pass.
Restored
job snapshots use `profiles` to render the historical run/report only; loading
or receiving a snapshot must not overwrite the draft or a selection the Admin
has already made in the open dialog.

TARGET: Dashboard displays the current job's start time while it is running and
after it reaches a terminal state.

TARGET: While a run is active, Dashboard displays a Cancel action without a
second confirmation dialog. After cancellation it clearly labels the run
Cancelled, preserves partial nodes and counts, and allows Run again.

TARGET: After a run starts, the detail tree is expanded and the header exposes
an explicit `Hide details` / `Show details` control. Collapsing hides the tree,
runner, error, and final footer while preserving the overall state and run
controls in the header. Starting or rerunning preflight always expands details
so live progress cannot begin invisibly. The control must expose its expanded
state and controlled region to assistive technology.

TARGET: Running nodes have a pulsing Admin-accent indicator. Completed nodes
use green, yellow, red, or neutral skipped lights. Hovering or focusing a light
shows the reason. Long labels and reasons must not collide with state or action
controls at narrow widths.

TARGET: A completed failed node exposes an accessible `Retry` action. Retrying
re-runs only that node, preserves the other completed nodes and their results,
and streams the node through the same running/completed WebSocket snapshots.
Agent E2E retry uses the fresh prerequisite prefix and cleanup defined above;
only the requested result is replaced.
The action is disabled while any preflight job is running and requires the
normal Admin CSRF boundary.

TARGET: A tree node with descendants has an accessible expand/collapse control.
New and running branches stay expanded. When the final report arrives,
completed subtrees containing only pass or skipped results collapse
automatically, while any subtree containing a warning or failure stays open.
A manual choice takes precedence until the next run. Diagnostic row labels use
the compact data type scale so a Full matrix remains scannable.

TARGET: Each top-level group header is also an accessible disclosure. A group
stays expanded while any of its known nodes is running and automatically
collapses as soon as none is running, including Core and Accounts while later
groups continue. New live work reopens the group unless the Admin has manually
chosen its state. The collapsed header keeps a compact summary ordered as pass
count, fail count, then total `x nodes`; warning/skipped state remains visible
through the group status light and is available in the expanded details.

TARGET: The final footer reports pass, attention, fail, and skipped counts plus
elapsed time. A rerun clears the old tree before new progress is displayed.

TARGET: A running node snapshot includes the node's start time (the persisted
node update timestamp from `check-start`). The tree renders elapsed time for
running nodes, updating while the job is active, rather than the opaque
`LIVE` label. Completed nodes continue to render their measured `durationMs`.

## Singleton Background Job

TARGET: SQLite stores exactly one current Admin preflight job and its current
nodes. Starting a job uses one `BEGIN IMMEDIATE` transaction to verify that the
singleton is not running, delete the prior node results, assign a new random
`run_id`, store profiles/start time, clear terminal fields, set `running`, and
increment `revision`. Two concurrent trigger requests therefore cannot both
acquire the job.

TARGET: A trigger received while the singleton is `running` returns HTTP 409
with code `preflight_already_running` and the existing snapshot. The server
does not use a time-based lock steal: Full runs may be legitimately long, and
expiring a lease could permit two paid diagnostics to overlap. Every worker
write is fenced by the current `run_id`, so callbacks from an obsolete worker
cannot modify a newer job.

TARGET: The supported deployment has one active Hub runtime over its SQLite
data directory. On process startup, a persisted `running` job is changed to
`failed` with a restart-interruption reason before new triggers are accepted;
the old process no longer exists, so releasing that lock cannot create a
second worker. Individual provider calls retain bounded timeouts so a live
process does not silently abandon the singleton lock.

TARGET: A successfully constructed report changes the job to `completed`
whether the report status is pass, warning, or fail. A suite-level exception
changes it to `failed` and preserves all partial nodes plus the error. CLI and
Dashboard starts share this singleton, server-owned cancellation, SQL progress,
and report. A CLI disconnect does not cancel the server job.

TARGET: Cancellation is fenced by `run_id` like every other worker write. A
late report or failure from the aborted worker cannot overwrite the
`cancelled` snapshot or a newer run.

TARGET: `GET /admin/api/preflight` requires Admin authentication, is read-only
and CSRF-exempt, returns the current SQL-derived snapshot, and uses
`Cache-Control: no-store`.

TARGET: `/admin/api/preflight/ws` is an authenticated, same-origin, read-only
WebSocket. On connection it sends the full current snapshot. While connected,
the WebSocket layer watches the SQL `revision` and sends a new full snapshot
after each committed change; it owns only connection bookkeeping and no
preflight state. It rejects client data frames. Ping/pong detects dead
connections.

Matrix's HTTPS and HTTP AI routes must preserve WebSocket upgrade headers
while clearing ordinary HTTP connection headers, using the maintained
`deploy/caddy/Caddyfile.matrix.example`. The local deployment script installs
only the exact AI host routes, validates Caddy before reload, and preserves
other sites. Acceptance requires an actual public-edge WebSocket snapshot,
not just HTTP 200 from the SPA fallback. Trusted-LAN retains its explicit
authentication exception; cross-origin WebSockets are still rejected.

TARGET: Dashboard opens the WebSocket on load and rebuilds the UI entirely from
each snapshot. A refresh or reconnect therefore restores running, partial,
completed, or failed state without replaying events. On socket loss it fetches
the GET snapshot once and reconnects with bounded backoff; it does not start a
new job. The POST response and WebSocket snapshots use the same shape.

## Automated Acceptance

TARGET: Unit/route tests cover tree parent relationships, skipped-child
semantics, status aggregation, streamed `check-start`/`check` progress,
per-target LLM lane concurrency, shared Hub request pacing, temporary key
cleanup, ComfyUI success/failure/timeout branches, output validation, and
Azure artifact validation without calling paid or LAN services. ComfyUI
coverage must also prove that each submission receives the requested unique
noise seed and that a cached sampler result fails the Generate node.

TARGET: Regression coverage proves the preferred model/effort selection,
OpenAI Codex omission of explicit output-token limits, atomic rejection of two
concurrent starts, `run_id` fencing, restart recovery, progress persistence
across a DB reopen, authenticated WebSocket snapshots, start-time display, and
Dashboard restoration from a running or completed snapshot.

TARGET: Pi preflight tests use fake vLLM and fake SearXNG services. They cover
disabled warning/skips, enabled dependency failures, exact version/policy
validation, SDK initialization and request-scoped cleanup, proof of a real tool
lifecycle rather than model-authored text, safe-source validation, aggregate
usage, and redaction of the query/result body. Automated tests do not require
public internet, LAN services, or paid APIs.

TARGET: Local Docker acceptance runs the real preflight. Environmental DNS or
upstream failures remain visible as red prerequisite nodes with skipped E2E
descendants; acceptance must not rewrite those failures into green results.

## Codex standalone search branch

The Extra-services branch is independent of Pi agent SDK/model checks:
Readiness → Authorized Responses model → Real search smoke. It runs in the
manually initiated preflight and supports node retry. Readiness calls private
`/search/health` without search/inference; discovery uses the authenticated
public model catalog; smoke calls the provider-scoped standalone search API
with one bounded query and requires a safe result URL in the output, not just
a capability notice. A short-lived probe key is cleaned up after every run.
Failures skip descendants and never disable native provider routes. The wire,
privacy, budget, and subset contracts are owned by spec 29.
