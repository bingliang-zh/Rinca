# Shared usage template + All-requests Stream column

## Scope

This document owns the shared usage layer:

1. The All-requests table renders a **Stream** column (`True`/`False`)
   between Status and Duration, in both the user app and the admin.
2. The usage page is ONE shared template (`UsageView` in `@hub/shared`)
   rendered by both SPAs (`web/app`, `web/admin`). The SPAs differ only
   by the props they pass; no usage feature may be implemented
   separately in either SPA. This document is the OWNER of the
   "shared usage layer" concept (see [Shared usage layer
   (公共层)](#shared-usage-layer-公共层)); `AGENTS.md` points here.
3. The Daily usage chart supports an admin-only per-model/per-key breakdown
   selector and a persisted metric selector shared with Model share. The
   request-performance section renders on **both** consumers: it has no
   model selector of its own and follows the page-level selectors.
4. The page-level Model selector identifies a model by its exact
   `provider / model` pair, in both the user app and Admin.

Boundaries:

- `30-usage-accounting.md` owns what a usage row contains and how cost
  is derived; this document only owns the presentation contract.
- `web/shared/DESIGN.md` §8/§9 own the visual conventions this template
  implements; this document owns the functional contract.

## All-requests Stream column

- Position: between **Status** and **Cost**/Duration — column order is
  Time, Model, Endpoint, Reasoning, Status, **Stream**, Cost, Duration.
- Cell renders the literals `True` / `False` (no icons, no commas,
  `white-space: nowrap` via `.usage-cell-stream`).
- The column is sortable like every other column header.
- The expanded inline detail shows Stream in the FIRST metric group,
  alongside Time, Status and Duration.
- Source of truth is the `stream` boolean already persisted on the
  request log (set when the proxy detects a streaming response); the
  template never re-derives it.

## Usage range and request health

- The shared period selector offers **Last 24 hours**, Last 7 days, Last 14
  days, Last 30 days, and Last 90 days. Last 24 hours is a rolling 24-hour
  window, represented by `days=1` in the existing server-side range contract.
- The Requests summary card uses the compact label `REQ / SR` and displays
  `totalRequests` and `successRate` inline as `totalRequests / successRate`,
  including failed rows. A request is successful only when its status is 2xx
  and its error field is empty; there is no separate success-rate row.
- Success-rate color is shared by both SPAs: green at or above 99%, amber from
  95% (inclusive) to below 99%, red below 95%, and muted gray when no rate is
  available. Token/cost aggregates and chart request series keep their
  existing success-only semantics.

## The shared template (`UsageView`)

### Architecture rule

- One template: `web/shared/src/usage/UsageView.tsx` (+ `types.ts`),
  exported from `@hub/shared` as `UsageView` with its full type surface
  (`UsageSurfaceSpec`, `UsageStrings`, `UsageLoaders`,
  `UsageKeyOption`, `UsageDailyBundle`, `UsageRecentRow`, …).
- The template is **props-only**: it performs no fetch, holds no
  consumer identifiers, and contains no user-facing string literals.
  Everything consumer-specific arrives through props — this is enforced
  by review and by the consumer tests below; the template file must
  stay free of i18n imports and hardcoded copy.
- The consumers render the SAME four sections (summary cards, Daily
  usage, Model share, request performance, All requests). The ONLY
  functional differences are:
  1. **`keys` prop** (optional): the admin passes every API key, which
     renders the global key selector and flows `keyId` into every
     loader scope. The user app omits it: no selector renders, and the
     backend scopes every call to the page's own bearer key. When present,
     the same prop enables the Daily usage `Per model` / `Per key`
     breakdown selector; the user app remains per-model only.
  2. **`loaders` transport**: the user app calls its bearer-auth
     `/api/usage/*` routes; the admin calls its session-cookie
     `/admin/api/stats/*` routes. The template only calls the contract.
- Every loader is REQUIRED (`UsageLoaders.perf` is not optional) and every
  `UsageStrings` block is required — the type system makes it
  compile-time impossible to wire one consumer without the perf section,
  the section captions, or any other template feature.
- The request-performance section has no model selector of its own: the
  template calls `perf` with the page-level scope (`days`, `model`,
  `provider`, `providerIsNull`, `keyId`, `surface`), so the section reuses
  the top model/range selectors exactly like every other section. A selected
  model always includes its provider identity; the All models option clears
  both model and provider.
- No other per-consumer branching is allowed: no `if (admin)`, no
  duplicate sections, no SPA-local usage styles or usage feature code.

### Loader contract (`UsageLoaders`)

| loader | user app (`/api/usage`, Bearer, scoped to the bearer key) | admin (`/admin/api/stats`, session cookie) |
| --- | --- | --- |
| `daily(scope)` | `/usage/daily` (returns `summary` + `series` + `byModel` + `byModelDaily`; `byKeyDaily` absent) | `/stats/daily` (returns `summary` + `series` + `byModel` + `byKey`; the admin groups `byModel`) |
| `models(scope)` | `/usage/models` | `/stats/models` → `providerModels[]` |
| `recent(scope & {limit, offset})` | `/usage/recent` | `/stats/recent` (new; same row shape as the app, paginated server-side) |
| `perf(scope)` | `/usage/perf` (same response shape as the admin; always scoped to the bearer key — no `keyId` dimension) | `/stats/perf` |

- The `daily` bundle is normalized in the consumer, not the template:
  one shape (`UsageDailyBundle`) no matter which endpoints produced it.
- The model-option loader consumes `providerModels`, an array of
  `{ provider: string | null, model: string }` pairs. The legacy `models`
  string array may remain in the endpoint response for older clients but is
  not used by this template.
- The selector labels each option as `provider / model`; a null provider is
  rendered with the localized `Unknown provider` label. The option value is
  the structured pair, not a concatenated model id, so provider ids or model
  ids containing separators cannot collide. The null-provider option remains
  distinct from every named provider and covers historical rows without a
  provider value.
- Selecting a pair filters every section and loader by that exact pair.
  Model share, per-model daily series, and performance groups also keep equal
  model ids from different providers separate when All models is selected.
  Server-side filtering, null-provider handling, and backward compatibility
  are owned by `30-usage-accounting.md`.
- `/admin/api/stats/recent` returns `{ rows: UsageRecentRow[], total }`
  with the exact row contract of the app's `recent` endpoint (a server
  route test, `server/tests/adminStatsRecentRoute.test.ts`, pins it).

The admin Daily usage chart has two selectors in its section header:
`Breakdown` (`Per model`, the default, or `Per key`) and `Chart metric`
(`Requests`, `Input tokens`, `Output tokens`, `Cache read`, or `Cost`).
The metric selector uses the same vocabulary as Model share. A per-key chart
uses the server-provided `byKey` rows and remains available when a single key
is selected.

### Section panels (layout contract)

- Every usage-page block is one uniform framed panel (`.usage-panel`,
  shared sheet): the two side-by-side sections (Daily usage, Model share)
  AND the full-width All requests list. Each panel is a grid — header row
  (`max-content`) then content row (`1fr`) — and the shared
  `.usage-sections` grid stretches both side-by-side panels to the taller
  one, so the columns read as equal-height blocks (below 1200px each panel
  sizes to its content). Inner frames dissolve inside a panel:
  `.chart-box`, `.usage-pie-box` and `.usage-table-wrap` go transparent
  and borderless within `.usage-panel` (the table wrap keeps its
  `overflow-x: auto` behavior).
- Panel heads share one form: `<div class="usage-panel-head">` wraps a
  single `<header class="usage-section-header">` row. Left
  `.usage-section-title` stacks the section title over the optional
  caption (`.usage-section-caption`, clamped to two lines with an ellipsis;
  full text in the `title` attribute). Right: the labeled square-select
  controls (`.usage-filter` column). Inside the head the title and the
  actions column split the row (`.usage-section-title` `flex: 1 1 0` with a
  200px min-width; actions `flex: 1.5 1 0`). Each `.usage-filter` stretches
  (`flex: 1 1 0`) but the
  selects keep compact FIXED widths — breakdown 130px, metric 140px — and
  right-align inside their column (`align-items: flex-end`; reset to
  stretch by the 768px mobile rules), i.e. the band is filled with no dead
  middle gap. `.usage-panel-body` fills the rest.
- Metric pickers are contractually identical in BOTH sections: one shared
  `Metric` label (`filters.metric` in `UsageStrings`, no per-section
  keys) and one option order — Cost → Requests → the remaining metrics —
  from the single `METRIC_OPTIONS` array.
- The Daily plot FILLS the panel content row (flex band over the 220px
  base band: floor 200px, cap 420px) so an equalized row reads as a taller
  chart, never dead space; Model share keeps its pie vertically centered in
  the equalized height.

### Consumer wiring

- **App** (`web/app/src/UsagePage.tsx`): `UsageView` with
  `surface="llm"`, app i18n strings resolved per language (including the
  required `sectionCaptions` and `perf` blocks),
  `formatDateTime` via the localized 24h formatter,
  `formatDay` per locale, `defaultDays={7}`,
  `storagePrefix="ai-proxy-hub.usage"`, no `keys`, `perf` wired to
  `/api/usage/perf`.
- **Admin** (`web/admin/src/pages/LLMCatalog.tsx`): `UsageView` under
  the LLM page's Usage band tab, `surface="llm"`, English string
  literals (the admin SPA is not localized),
  `formatLocalDateTime24` + `date.slice(5)`,
  `defaultDays={30}`, `storagePrefix="ai-proxy-hub.admin.usage"`,
  `keys` = every API key (display names through the existing
  visibility context), `perf` wired to `/admin/api/stats/perf`.

The Admin model selector uses the lightweight
`GET /admin/api/stats/models?days=n&surface=llm` projection rather than the
global `/admin/api/stats` report. The LLM daily response is allowed to render
before the optional performance series completes; performance data fills in
independently and must not delay the first usage view. Each performance
panel therefore shows a panel-level loading placeholder (shared `perf.loading`
copy with the standard spinner) while its fetch is in flight and only shows
the per-panel empty state once a response actually arrived with zero points —
a pending response must never render as "no data".

### i18n boundary

- The template holds NO copy. `UsageStrings` carries every
  consumer-facing string (filters, periods, sections, metrics, table
  headers, detail labels, pager, perf panels, loading/empty states), including
  the localized `unknownProvider` label;
  `cardHelp` is a function because the label is injected.
- The user app resolves `UsageStrings` from
  `web/app/src/i18n/dict.json` (`usage.*` keys, including
  `usage.col.stream`, the success-rate label, `usage.caption.*` (section
  subtitles) and `usage.perf.*` (request-performance section)), so new
  strings stay translatable through the i18n check in `pnpm lint`.
  When the template gains or changes any consumer-facing copy, BOTH
  consumers must ship it (app i18n keys in English AND Chinese, admin
  literals) in the same change set.
- The admin SPA is not localized: it passes English literals from one
  constant block (`ADMIN_STRINGS` in `LLMCatalog.tsx`).

### Ownership of styles

- ALL `usage-*` classes live in `web/shared/src/styles.css` (the
  "Usage template" section), including the 768px and 1200px
  breakpoints. Neither SPA stylesheet may define, override, or re-declare
  any `usage-*` rule; the admin perf-panel classes are
  `.usage-perf-grid` / `.usage-perf-panel` / `.usage-perf-e2e` in the
  shared sheet. (Guarded by `web/admin/src/styles.test.ts
  "shared usage template layout".`)
- The MUI square-control skins (`.square-menu-paper`, …) also moved to
  the shared sheet so both SPAs' `SquareSelect`/`SquareMenu` render
  identically.

### Persistence

- Persisted metric selectors keep the historical localStorage keys:
  the template names them `<storagePrefix>.pie-metric` /
  `<storagePrefix>.daily-metric` / `<storagePrefix>.daily-breakdown`, so
  the app's existing `ai-proxy-hub.usage.*` values survive the refactor and
  the admin gets independent `ai-proxy-hub.admin.usage.*` keys.

### Admin usage read performance

The admin daily and performance endpoints share a short-lived, bounded raw
success-row snapshot when their scopes match. This avoids scanning and
materializing the same request rows twice when the Usage page opens. The
snapshot expires after five seconds, is capped at four scopes, and is
dashboard-only: request logging and request forwarding do not depend on it.

## Shared usage layer (公共层)

The **shared usage layer** (公共层) is the full set of code that one usage
page is made of, and it exists in SEVERAL files across the repo:

| layer part | location |
| --- | --- |
| Template + types | `web/shared/src/usage/UsageView.tsx`, `types.ts` |
| Canonical EN copy | `web/shared/src/usage/defaults.ts` (`USAGE_STRINGS`) |
| Template styles | `usage-*` rules in `web/shared/src/styles.css` |
| Template components | `web/shared/src/components/` (`PerfScatter`, `DailyChart`, `UsagePie`, `SortableTable`, …) |
| User-app consumer | `web/app/src/UsagePage.tsx` + `web/app/src/i18n/dict.json` (`usage.*` keys, English AND Chinese) |
| Admin consumer | `web/admin/src/pages/LLMCatalog.tsx` (literals + export test pins) |
| User route family | `server/src/usage.ts` (`/api/usage/*`, bearer-key scoped, incl. `/perf`) |
| Admin route family | `server/src/admin.ts` (`/admin/api/stats/*`, session scoped) |
| Shared stats functions | `server/src/stats.ts` (`dailyUsageBundle`, `dailyPerf`, `perfPoints`, …) |
| Contract docs | this spec, `30-usage-accounting.md`, `10-public-api.md` |

Rule: a change to ANY part of this layer is a change to the WHOLE layer.
Before a usage-page change is done, every layer part it affects must be
updated in the SAME change set, and the result must be verified on BOTH
consumers (user app AND admin) — including i18n on both languages for the
app. A usage feature that only the admin or only the user app renders (or
that renders with missing captions/layout on one side) is not done;
one-sided changes are review-blockable. Copy ownership: the template's English copy belongs to the shared
layer — `defaults.ts` (`USAGE_STRINGS`) is the single source. The admin SPA
renders that object verbatim (it is not localized); the user app's i18n
dictionary must carry the SAME English values (plus Chinese), and
`web/app/src/i18n/dict.test.ts` fails on any drift. The only allowed
divergence is `usage.caption.daily` (the app has no key selector, so its
caption cannot mention key filters). A label that differs between the two
consumers without being on that allowlist (e.g. a `RANGE` vs `PERIOD`
filter name) is a shared-layer violation and review-blockable. This is why
`UsageLoaders.perf` and the `UsageStrings` copy are required by the type
system, and why the consumer tests below pin the wiring of BOTH consumers.

## Testing requirements

- App: `web/app/src/UsagePage.test.tsx` renders the template against
  mocked Bearer endpoints and pins the Stream column position
  (Status → Stream → Cost → Duration), independent row expansion, the
  error row's detail groups (including Error), the ABSENCE of the
  key selector, and the PRESENCE of the request-performance section
  (four scatter panels, no `.usage-filter-perf-model`), the section
  subtitles, provider/model option labels (including null-provider history),
  and the perf/daily/recent query-param parity (page-level scope).
- Admin: `web/admin/src/styles.test.ts` ("LLM usage & settings —
  request performance", "shared usage layer — both consumers wired",
  "shared usage template layout") pins the template wiring (`<UsageView`,
  keys prop, `api.recent`/`api.perf`, storage prefix, `defaultDays`), the
  absence of the perf-local model selector, the shared stream-cell
  rendering, the shared CSS ownership, and the absence of the old
  admin-local usage classes — and separately pins that the USER APP
  wires the same template (`/api/usage/perf`, `sectionCaptions`,
  `perf` copy) so a one-sided change cannot pass.
- `web/admin/src/usageKeySelector.test.tsx` additionally pins that the
  page-level provider/model selector rescope the `perf` loader (no
  perf-local selector), and that duplicate model ids remain distinct.
- Server: `server/tests/adminStatsRecentRoute.test.ts` pins
  `/admin/api/stats/recent` (auth, filters, pagination, row shape).
- The usage tests also pin the Last 24 hours option, the Requests card's
  total-count/success-rate rendering, and the shared success-rate tone classes.
- Any new consumer-facing behavior of the usage page must extend these
  suites; a change that adds feature code to either SPA instead of the
  template is review-blockable.

## Standalone search request presentation

Both consumers use the existing shared Endpoint column/details to distinguish
`/api/v1/alpha/search` and provider-scoped search from inference. The existing
nullable token display stays unknown for these rows. No consumer-specific
search UI is introduced. Accounting/outcomes remain owned by specs 29 and 30.

### DeepSeek official cost estimate

Usage estimates for requests whose recorded provider is `deepseek` use the
provider-specific current official USD token rates, rather than the legacy
model-name-only rates used by self-host and historical rows. On 2026-10-28,
`deepseek-flash` costs $0.30 input / $0.006 cache hit / $1.20 output per
million at peak, and half at off-peak; `deepseek-v4-pro` costs $1.32 / $0.044 /
$3.96 respectively, and half at off-peak. Peak is weekdays 01–04 and 06–10
UTC; the estimator does not track Chinese public holidays, so it can overstate
holiday costs. Server-side Search/Fetch charges are not included. The pricing page links to
DeepSeek official pricing and explains that the table's legacy DeepSeek row
is not the official-provider rate. Unknown
models have no known estimate, not another provider's price. The canonical
model remains attached to an alias-routed request for usage attribution.
