# Usage and Accounting Spec

## Request Log Schema

CURRENT: The request log is stored in the SQLite `requests` table defined by
`02-storage-db-schema.md`.

CURRENT: The `metadata` column is migrated with best-effort `ALTER TABLE` for
older databases. Request logging failures are caught and logged to stderr.

TARGET: Add provider-aware fields for LLM requests as defined by
`02-storage-db-schema.md`.

TARGET: Structured runtime diagnostics are owned by
`13-logging-protocol.md`. This file owns persistent request usage rows and
usage aggregation only.

TARGET: `provider` stays `NULL` for image/media rows in this tranche because
image routes are outside the LLM provider model.

## Logging Lifecycle

CURRENT: Successful text/image handlers log request rows after upstream
completion. Catch blocks log failed attempts with token counts 0 and status 0
when no upstream status exists.

CURRENT: `lastUsedAt` is updated after successful handler completion for text
and image requests, and after OpenAI stream finish. Auth failures do not update
`lastUsedAt`.

TARGET: All authenticated model-scoped provider requests for supported LLM
surfaces should be logged. `lastUsedAt` should update after successful
authentication when a concrete API handler is invoked, even if upstream fails.

TARGET: Authenticated image/media concrete handlers follow the same
`lastUsedAt` timing. They update after successful API-key authentication when
the concrete handler is invoked, even if Foundry configuration or upstream
forwarding fails. Auth failures do not update `lastUsedAt`.

TARGET: This intentionally changes current completion-time `lastUsedAt`
updates. Auth failures do not update `lastUsedAt`.

## Usage Extraction

CURRENT: Anthropic streaming usage is extracted from `message_start` and
`message_delta`. OpenAI usage is extracted by `extractOpenAIUsage()`, which
subtracts cached tokens from billable input and stores cached tokens separately.
DeepSeek's `prompt_cache_hit_tokens` and `prompt_cache_miss_tokens` are mapped
to the same two billing buckets.

CURRENT: If usage is missing from a stream, token buckets default to 0.

TARGET: Streaming passthrough should not modify chunks to force usage. Extract
usage only when available without changing the stream.

TARGET: Unknown token counts are stored as `NULL`, not `0`, according to the
request log schema in `02-storage-db-schema.md`.

TARGET: Reasoning/thinking request parameters are preserved in request
`metadata` as originally received. The normalized `reasoning_enabled` and
`reasoning_effort` columns are populated when the request exposes those values
or they can be derived from provider-specific parameters.

## Cost Calculation

CURRENT: `calcCost()` uses explicit `MODEL_PRICING` entries for known Claude,
GPT-5.4/5.5/5.6/6, DeepSeek v4, and image models. Unknown text models
contribute `0` rather than being assigned an estimated family price.

CURRENT: For token models, the derived cost is:

`(uncached input tokens × input rate + cached input tokens × cache-read rate + output tokens × output rate + cache-write tokens × cache-write rate) / 1,000,000`.

CURRENT: GPT-5.6 rates are `Sol $5/$0.50/$30`, `Terra $2/$0.20/$12`, and
`Luna $0.20/$0.02/$1.20` for input/cache-read/output per million tokens.
`sol-wm` shares the Sol rates as a proxy-specific model variant. DeepSeek v4
rates are `Flash $0.14/$0.0028/$0.28` and `Pro $0.435/$0.003625/$0.87` for
cache-miss/cache-hit/output per million tokens.

CURRENT: GPT-6 rates follow the official OpenAI model pages: Astra
`$10/$1/$50`, Sol `$2/$0.20/$10`, and Luna `$0.10/$0.01/$0.50` for
input/cache-read/output per million tokens. Each GPT-6 row also bills cache
writes at `1.25x` its uncached input rate. Sources:
`https://developers.openai.com/api/docs/models/gpt-6-astra`,
`https://developers.openai.com/api/docs/models/gpt-6-sol`, and
`https://developers.openai.com/api/docs/models/gpt-6-luna`.

TARGET: GPT-6.1 Sol is billed at `$2/$0.10/$10` for
input/cache-read/output per million tokens, with cache writes at `$2.50`.
For prompts above 272K tokens, input, cached-input, and cache-write charges
are multiplied by 2 and output charges by 1.5 for the entire request.
Pricing source: `https://developers.openai.com/api/docs/models/gpt-6.1-sol`.

TARGET: Do not invent pricing for unknown models or providers. `self-host`
token counts may be tracked even when no explicit pricing rule exists.

CURRENT: Azure's official OpenAI pricing page lists GPT-Image Global prices per
million modality tokens (verified 2026-09-30 at
`https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/`):

| Model | Text input | Cached text input | Image input | Cached image input | Text output | Image output |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gpt-image-2` | $5 | $1.25 | $8 | $2 | N/A | $30 |
| `gpt-image-1.5` | $5 | $1.25 | $8 | $2 | $10 | $32 |

All rates are USD per 1M tokens. Only models deployed in the configured Foundry
resource are cataloged (`gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`,
`gpt-image-2`, `gpt-image-1.5`); non-deployed marketable IDs such as
`gpt-image-1` and `gpt-image-1-mini` are not cataloged. Custom deployment IDs
`gpt-image-2.5-flare` and `gpt-image-2.5-sunburst` do not have a verified
public rate in that catalog and must remain unavailable until an authoritative
price is confirmed.

TARGET: For GPT Image requests, retain only numeric token usage details
reported by the upstream (`input_tokens_details.text_tokens`,
`input_tokens_details.image_tokens`, `output_tokens_details.text_tokens`, and
`output_tokens_details.image_tokens`) in request metadata. Never persist the
prompt, image bytes, credentials, or raw upstream body in request logs.
Continue recording generated image count in the existing output-count field.
Derive image cost from the model-specific Azure rates and a complete upstream
token breakdown. If that breakdown or the model's price is unavailable, the
request contributes $0 rather than an estimated per-image charge. This permits
historical totals to be recalculated from stored numeric usage facts.

TARGET: Remove retired `gpt-image-2-1` from current selectable and public
pricing catalogs. Preserve its historical request rows, but retain a
historical cost rule only if its source can be verified; unknown prices are
unavailable, not guessed.

CURRENT: No authoritative `gpt-image-2-1` rate was verified. Its old request
rows and image counts remain queryable, but their calculated cost is $0 rather
than the previous unsupported per-image estimate.

TARGET: Request logging does not store cost as authoritative data. It stores raw
usage facts, routing fields, model/provider, and reasoning columns. Usage and
admin APIs derive cost at query/report time from those raw facts and the current
pricing rules.

TARGET: Unknown pricing derives cost as `0` for totals. The raw request data
remains available so pricing rules can be added later and historical reports can
be recalculated without rewriting request rows.

CURRENT: `qwen3.6` is a self-hosted family with a temporary public price of
`$0` for input, output, and cache buckets. Discovered variants such as
`qwen3.6-27b-fp8-mtp` resolve to the same family entry.

TARGET: Derived cost calculation may use normalized reasoning columns such as
`reasoning_enabled` and `reasoning_effort` when model pricing depends on
reasoning mode.

```mermaid
flowchart TD
  Q["Authenticated request"] --> F["Forward to provider or media upstream"]
  F --> X["Extract usage when upstream exposes it"]
  X --> R["Store raw request facts"]
  R --> D["Derive cost at query/report time"]
  D --> A["User usage and admin stats APIs"]

  X -. "missing usage" .-> N["Store NULL token fields"]
  N --> R
  D -. "unknown pricing" .-> Z["Contribute 0 to cost totals"]
  Z --> A
```

## User Usage API

Both user and admin perf endpoints accept `view=points` to omit `rows` and
`dates` when only scatter data is needed. The default still includes daily
statistics. The shared UI requests points only; the stride and cap are unchanged.
Dashboard, models, daily and points-only reads run on a single worker with
its own read-only SQLite connection and bounded queue. The default full perf
route retains its raw contract. `requests` is the only source of truth. Usage
caching adds no schema objects, disk writes or persistent statistics.

After HTTP startup the worker warms six-hour UTC partitions newest first,
yielding between reads. Within one WAL snapshot, it folds new rowids into
resident groups, including late arrivals, and recomputes evicted partitions
and partial window edges from raw facts. Non-append mutations must call
`invalidateRequestHistory`; commits on other connections invalidate via the
writer's `data_version`. Local date, key, provider, model, surface membership
and reasoning stay distinct. Pricing is applied per request. Restart clears
all state. LRU budgets cover serialized entries (24 MiB partitions and 8 MiB
scope-specific five-second results), not transient query memory or worker RSS.
Scatter samples hydrate selected raw requests only, never summary averages.

CURRENT:

- `GET /api/usage/summary` returns `{ summary, byModel }` scoped to the key.
- `GET /api/usage/daily?days=n&model=<optional-model>` returns contiguous daily rows and the
  additive `summary`, `byModel`, and `byModelDaily` fields used by the user
  usage page's first paint.
- `GET /api/usage/recent?limit=n` returns latest rows including errors.

CURRENT: Every user usage route accepts a `days` selector (1..365, default 30)
and an optional `model` selector. The window start is always derived
server-side from the current time (clients never send epochs). The selectors
apply to every data source on the usage page — summary cards, by-model
aggregates, the daily series, and the request list — so all four always
reflect the same scope.

CURRENT: The usage summary also reports `totalRequests` and `successRate` for
the same scope. `totalRequests` includes every logged request, while a request
counts as successful only when its status is 2xx and its error field is empty;
this keeps streaming failures that committed a 200 response from being
reported as successful. `successRate` is `null` when the scope has no logged
requests. The existing token/cost aggregates remain success-only and retain
their established `requests` field.

CURRENT: `GET /api/usage/models?days=n[&surface=...]` returns
`{ models: string[] }` — the distinct models inside the scoped window (all
statuses, since the request list shows errors) — for the model filter
dropdown.

TARGET: Keep `models` as the legacy string projection and add
`providerModels: Array<{ provider: string | null; model: string }>` to the
response. The new projection lists distinct exact provider/model pairs in
the same date and surface scope, including requests of every status. A
`provider: null` row is retained as an explicit unknown-provider option for
historical records; do not infer its provider from the model id, metadata, or
other requests.

TARGET: Usage filters accept an optional `provider` and `providerIsNull=1`
alongside the existing `model`. `providerIsNull=1` selects rows whose
provider is SQL `NULL`; it cannot be combined with `provider`. Omitting both
provider parameters preserves the legacy model-only behavior (the model
matches across providers), and omitting `model` preserves all-model behavior.
The shared page selector always supplies the selected model and its provider
identity, using `providerIsNull=1` for a null-provider option, so a selected
pair matches only that exact provider/model pair. Provider-only filtering is
also valid and matches that provider across models.

TARGET: Apply the same provider/model filtering semantics consistently to
all user usage reads (`summary`, `daily`, `recent`, and
`perf`) and the corresponding admin stats reads, with existing date,
surface, API-key, pagination, and success/error rules unchanged. Group model
aggregates and performance series by exact provider/model pair so equal model
ids from different providers are not merged. Rows with a null provider form
their own group. Every model aggregate row, daily model series row, performance
summary row, and performance scatter point exposes `provider` (nullable)
alongside `model` so consumers can preserve and label that identity.

CURRENT: `GET /api/usage/recent` also accepts `offset` (page size via
`limit`, capped at 200) and responds with `{ rows, total, limit, offset,
days }`. `total` counts exactly the rows the page query returns (success and
error alike). Without `days` the whole history is listed and paginated.

CURRENT: Each `/api/usage/recent` row keeps the established `durationMs`
field and also returns read-time performance fields:

- `duration`: end-to-end server-observed duration in seconds.
- `ttft`: request start to first model-output SSE frame in seconds.
- `decode`: first to last model-output SSE frame in seconds; when the last
  frame is unavailable after output began, request completion bounds the
  window.
- `prefillTps`: `(inputTokens + cacheReadTokens) / ttft` — the average/
  equivalent prefill rate over the observed START→first-token window. The
  window also contains proxy pre-forward work, engine queue wait, and
  network latency, and the numerator counts cached tokens the engine does
  not recompute, so the value is always ≤ the engine's true prefill speed.
  Consumers must render it with a small-text caveat (e.g. "(≤ actual)"),
  never as an engine rate.
- `decodeTps`: `outputTokens / decode`.
- `metricsAvailable`: whether the row has the new completion timestamp.

The four derived numeric fields are `NULL` whenever required timestamps or
token counts are unavailable, and token-window fields are `NULL` for
non-streaming rows. Legacy rows derive `duration` from `durationMs`, retain
`durationMs`, and report `metricsAvailable: false`. Raw `end_ts_ms`,
`first_token_ts_ms`, and `last_token_ts_ms` values are never exposed by this
API.

CURRENT: Model-output frame detection includes text, reasoning/thinking, and
tool/function argument deltas for native Anthropic Messages, OpenAI
Chat-Completions, and OpenAI Responses streams. On the Responses surface
this covers both the raw-reasoning channel
(`response.reasoning_text.delta`, what a native vLLM `/v1/responses` stream
carries when no reasoning summary is requested) and the summary channel
(`response.reasoning_summary_text.delta`). Missing the raw channel made
thinking-only Responses rows lose their first/last token timestamps, which
none of the performance fields can derive. Lifecycle, role-only, usage,
empty-delta, and terminal frames do not advance the token window. Timestamps
represent server-observed network-chunk arrival; multiple complete SSE frames
arriving in one chunk may therefore share a timestamp.

CURRENT: Every performance field is a proxy-observed measurement, distinct
from upstream engine measurements. `ttft` additionally includes proxy
pre-forwarding work, engine queue wait, and network latency.
`decode`/`decodeTps` span first-to-last token-advancing frames observed at
the proxy, which is close to but not the engine's per-request decode time.
`prefillTps` (physical prompt ÷ TTFT) is exposed as the average/equivalent
rate it is: its numerator counts cached tokens that a prefix-caching engine
does not recompute and its window mixes in queue wait and network, so it is
always ≤ the engine's true prefill speed — comparable between requests and
models for relative trends, misleading as an absolute engine number. Time to
first token is exposed directly alongside it; the consumer UI shows the ratio
with a small-text "(≤ actual)"-style caveat next to TTFT and never as a bare
"engine prefill rate". The pair must not be presented without the caveat.
Engine-side per-request timings (vLLM `request_prefill_time`,
`request_decode_time`, TTFT) remain the reference for engine throughput and
are not exposed by this API.

CURRENT: Media surface filters include both current `/api/image/` and `/api/comfyui/`
request paths and historical `/api/extra/images/` and `/api/extra/comfyui/`
paths, without restoring the retired endpoints.

TARGET: All three usage routes accept `surface=llm|img-gen|comfyui` and
filter by the stable `public_path` prefix. The user app presents these as
separate usage tabs; omitting `surface` preserves the all-surfaces behavior.

CURRENT: Summary and model aggregates include only `status BETWEEN 200 AND
299`. Recent usage includes errors.

CURRENT: `recent()` infers endpoint as `images` when `model` starts with
`gpt-image`, otherwise `messages`.

TARGET: Usage APIs must use `public_path` or a stable endpoint field from
request logs. Do not infer endpoint solely from model id.

TARGET: `/api/usage` continues to read local ai-proxy-hub logs. It should
aggregate across providers and later support provider filters. It must not
proxy provider-native `/usage`.

TARGET: `GET /api/pricing` returns the public pricing catalog used by the
App Pricing page. It exposes current LLM token and image modality-token prices, while
unpriced media such as ComfyUI is explicitly marked unavailable rather than being
represented as a zero-dollar plan.

TARGET: The App LLM token pricing table renders a numeric token rate of `0` as
`Free` (or the localized equivalent) for human readability. The API response
and cost calculation continue to use numeric `0`.

TARGET: Usage responses add provider and endpoint/public-path fields together
with the request-log migration, not before.

## Admin Stats API

CURRENT: `/admin/api/stats` returns global model totals, grand total, per-key
model totals, and `pricingTable`. `/admin/api/stats/daily` returns daily totals
with optional model/key filters, a scoped summary including `totalRequests` and
`successRate`, and `dailyByKey` when no key is selected.

CURRENT: `GET /api/usage/perf?days&model` is the user-app mirror of the
admin perf route: the same contract (daily (day, model) sample summaries +
raw per-request scatter points, success-only scope, dense `dates`) scoped
to the bearer key instead of an explicit `keyId` — the shared usage
template renders the request-performance section from it on both
consumers (spec `46-usage-shared-template.md`).

CURRENT: `GET /admin/api/stats/perf?days&model&keyId` scopes successful
requests to the last `days` calendar days and, per (local date, model) cell,
returns `{ avg, p95, p99 }` (linear-interpolated percentiles, numpy type 7)
over: `ttft` seconds (start → first output token, streaming rows only),
`prefill` tokens/s ((input + cache-read) ÷ TTFT — average/equivalent,
lower-bounded by queue wait; same scope as ttft), `decode` tokens/s
(output ÷ first→last-token window, streaming rows only), and `e2e` seconds
(end − start, all rows). A cell is `null` when the window
has no successful request carrying that metric (legacy rows, non-streaming
requests, missing usage). The response also returns the dense `dates` list
and the distinct `models` in scope so charts can mark missing (day, model)
cells explicitly instead of guessing. The response ALSO carries the
raw per-request scatter series for the same scope: `fromMs`/`toMs`
(rolling window edges, ms epoch) and `points` — one entry per successful
request `{ ts (ms), model, ttft, prefill, decode, burst (boolean), e2e }`
(same per-metric null rules, raw single-request values, time-sorted; see
the tokens/s display paragraph below for the `burst` flag). When the in-window
success count exceeds the cap (`PERF_POINT_CAP`, 4000), the server exposes
a deterministic uniform time-stride subset of that size — first and last
raw points preserved, values never altered — and the response also carries
`sampled: true` plus `total` (the pre-sampling in-window count); at or under
the cap, `sampled: false` and `total === points.length`. Sampling selects
raw request points; it is not aggregation — every rendered dot remains one
real request with its measured values, and the shared template labels the
thinned state in the section caption.

CURRENT: Both rate scatters (prefill, decode) are uncapped and use literal
measured values — the former 500 tokens/s decode DISPLAY cap was removed; a
flagged burst renders at its raw measured rate and may stretch the y scale
by design. A burst is a point the server flags via
`point.burst: true` — a successful streaming request that reported output
tokens but whose observed first→last-token window `decode` is shorter than
`BURST_WINDOW_SECONDS` (0.1) or was never resolved at all (no
output-advancing frame was observed, so the window collapses to the
completion instant). Such a window is too short to measure the engine's
real decode time: upstream buffering can flush an entire short response in
a single ~1 ms frame, producing rates in the tens of thousands of tokens/s
(observable in production: a 35-token burst measured at 35 000 t/s). The
point's measured `decode`/`prefill` value rides on the wire unchanged and
is also what gets drawn.

The shared scatter renders rate points as follows: (1) the y scale is sized
from the raw measured values; (2) every point draws at its literal value;
(3) flagged-burst decode points are drawn HOLLOW (a stroke ring in the model
color) to separate them from measured-rate dots, while non-flagged points
stay solid; (4) the hover reports the measured value plainly (no cap marker
exists). Non-rate metrics (ttft, e2e) are never hollowed. The server flag
(`burst: boolean` on each `PerfPoint`) is backward-compatible: older
clients ignore it and draw every dot solid at its literal value.

CURRENT: The prefill and decode panels are labelled ESTIMATED — the panel
titles carry an "(estimated)" suffix (Chinese: "（推断）") and each header
renders the shared `usage-card-help` info affordance whose hover/focus
 tooltip explains why: the hub only observes the proxied stream and has no
engine-side telemetry, so the rates are inferred from proxy-side stream
timing (prefill = input + cache-read tokens ÷ time to first output token,
decode = output tokens ÷ first→last output-token window) and are subject
to queue wait, buffering, and network effects. The copy lives in
`UsagePerfPanelStrings.estimatedHelp` (optional; only the two rate panels
provide it), canonical in `web/shared/src/usage/defaults.ts` with the app
dictionary in parity per the shared-copy parity test. TTFT and E2E panels
are direct measurements and carry no estimated label.

CURRENT: Admin usage charts render linear y-axes with INTEGER tick values — The admin usage tab
renders these charts as per-request SCATTER (one dot per request, x =
request time, never aggregated across days, no stat picker); the
aggregated cell summaries above remain in the response for consumers and
are not rendered. The dense `dates` list covers
EVERY calendar day the rolling `now − days` window intersects (oldest →
newest): always `days + 1` slots, head and tail partial. A `days`-day
window therefore renders `days + 1` day slots — the head day's partial
rows (and, for days = 1, the whole previous-calendar half) are charted
instead of silently dropped. (Prior contract: a fixed `days` slots
kept the head-day rows off-axis, and days = 1 collapsed to a single
today slot that dropped the previous day entirely.)

CURRENT: Admin usage charts render linear y-axes with INTEGER tick values —
the axis step snaps to the 1/2/5 mantissa family and is rounded up to the
next whole number, so a 4-division axis labels 0, step, 2·step, 3·step,
4·step. No fractional axis values (no "53.25", no "$1.37"); values below
one unit of the axis (e.g. daily cost under $0.25) scale against whole
dollar ticks rather than decimal ticks. Tooltip values keep full precision.

TARGET: Admin stats should be able to group or filter by provider after request
logs carry provider. Provider diagnostics are owned by
`13-logging-protocol.md` and exposed through `/admin/api/providers`, not public
`/api/v1/models`.

TARGET: The admin usage selector uses the same exact provider/model identity
and filter semantics as the user usage selector. The lightweight
`GET /admin/api/stats/models` response retains its existing `models` field and
adds the same `providerModels` projection as `/api/usage/models`. Admin
daily, recent, and performance reads apply the selected pair consistently;
the API-key filter remains an independent scope dimension.

TARGET: Admin dashboards sum derived cost values. Unknown pricing contributes
`0` to cost totals while requests and tokens are still counted.

## Codex standalone search accounting

Search requests are recorded separately from inference, under the standalone
search public route, with unknown/null token counts. Search metadata and
outcomes are owned by spec 29. No client thread ID joins separate LLM requests;
private bridge calls are not additional customer requests. Existing token/cost
aggregates receive no invented search token usage.

### Provider-aware model pricing diagnostics

Model breakdowns expose the same provider-specific pricing table used to derive
costs, so identically named official and self-hosted models remain distinct.
An unknown DeepSeek official model has no assumed price: its breakdown price is
null and its cost remains zero. Record a structured warning when a successful
DeepSeek official request with token usage has no known price, without logging
credentials or request content. Operators can then update the pricing table.
