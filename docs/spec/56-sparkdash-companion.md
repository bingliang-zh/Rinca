# Engine Monitoring Slots and SparkDash-Inspired Device Cards

Status: Implemented and locally verified on 2026-10-26. Endpoint investigation
complete; no production deployment or service-control authorization.

This document owns inference-engine monitoring and its device-card slots in
the Admin Hardware Control Panel. Physical telemetry, topology, endpoint bindings,
hardware history, and scope resolution remain owned by
[`24-hardware-monitor.md`](./24-hardware-monitor.md). Request-observed
performance remains owned by [`30-usage-accounting.md`](./30-usage-accounting.md).

## Scope and Resolved Earlier Questions

TARGET: Implement a native Hub view inspired by SparkDash's card hierarchy,
not a SparkDash installation, iframe, copied stylesheet, or external-dashboard
catalog entry. Compose the cards with Hub MUI/Emotion primitives and existing
theme tokens, square surfaces, responsive layout, and accessible status text.

The earlier companion-service deployment questions are superseded for this
phase:

- Hub continues to own the existing Rebecca, Spark, and Spark 2 target records.
  There is no second fleet database or topology synchronization.
- No SparkDash service is deployed on Rebecca or elsewhere.
- Hub receives no SSH credentials. It reads narrowly scoped HTTP monitoring
  interfaces through each existing self-host endpoint's configured transport.
- Engine metric cards remain read-only; fixed service-profile selection is
  separately owned by [`24-hardware-monitor.md`](./24-hardware-monitor.md).
- Production deployment and production configuration changes are outside this
  local implementation approval.

## Inspected Endpoint Contracts

The following are observations, not addresses or model names to hard-code:

| Physical targets | Inspected service | Monitoring interface | Evidence |
| --- | --- | --- | --- |
| Rebecca | Strata 0.1.44.1; public compatibility listener `:8000`, native loopback `:8080` | JSON `GET /metrics`, including `engine`, `live`, and `totals` | Both listeners returned HTTP 200 on 2026-10-26. The deployed `serve/server.py` confirms the fields and their meaning. |
| Spark + Spark 2 | TensorFold V4.1, pinned commit `07aa02585f64cfb04c60a96de6554c0d4708ed46`; compatibility listener `:8888`, native `:8080` on Spark 2 | JSON `GET /health` and Prometheus `GET /metrics`; the historical compatibility sidecar forwarded both GET paths unchanged; the current common contract is specified below | Both listeners were stopped on 2026-10-26 and were not started for inspection. Deployment source, pinned engine source, and prior captured health samples establish the contract; live recovery still requires verification when the operator starts the service. |

The compatibility listeners publish `/v1/models` for model metadata. Monitoring
paths are siblings of `/v1`, not `/v1/metrics` or `/v1/health`. A configured URL
prefix is preserved when removing the terminal `/v1`.

Authoritative TensorFold source:

- [Pinned CUDA health counters](https://github.com/Elevatormusic/TensorFold/blob/07aa02585f64cfb04c60a96de6554c0d4708ed46/src/tensorfold/cuda/health.py)
- [Pinned Prometheus metrics and scheduler gauges](https://github.com/Elevatormusic/TensorFold/blob/07aa02585f64cfb04c60a96de6554c0d4708ed46/src/tensorfold/server/metrics.py)

Local inspection references: Rebecca
`/home/bl/Services/strata/serve/server.py`; Spark 2
`/home/bl/Services/tensorfold-dsv41/ops/openai-compat/compat_server.py`;
prior TensorFold `health-after.json` under its
`runs/20261022-full-context` directory. These contain no Hub implementation
dependency and are not copied wholesale into fixtures.

## Ownership, Collection, and Device Binding

TARGET: A dedicated read-only inference sampler operates independently of
the hardware-agent sampler:

1. Join the existing static target `endpoints` bindings to the live managed
   self-host registry by stable endpoint id.
2. Poll each bound, enabled endpoint once per five-second round, even when
   it belongs to both Spark targets. Never identify a device by display name,
   a model name, an IP substring, or the order of registry entries.
3. Derive the monitoring origin from that registry record and use only that
   endpoint's own upstream bearer key, when configured. Do not forward Hub
   Admin cookies, Hub API keys, or hardware-agent tokens.
4. Use a bounded three-second request timeout, no redirects, and a one-MiB
   response limit. One endpoint's failure does not delay or suppress another
   endpoint or the independent hardware samples.
5. Read and validate the common compat `/metrics` JSON contract in
   [engine-compat spec](60-engine-compat.md#unified-metrics-contract). Never
   classify or parse a native engine format or read `/health` for metrics.
6. Cache safe model metadata from `/v1/models` for at most sixty seconds.
   A metadata failure does not erase otherwise valid engine measurements.
7. Cache the received unified snapshot in bounded process memory. Rate
   derivation and 60-second peak windows belong to compat, not Hub.

TARGET: Extend the existing authenticated, `no-store`
`GET /admin/api/hardware/status` response with each target's ordered inference
slots. A slot exposes only endpoint id/name, all bound target ids, safe model
metadata, backend, collection timestamps, measurement state, sanitized error
code, running/queued/capacity, and the rate values plus their measurement
basis. URLs, credentials, raw payloads, request text, metric labels, and
upstream error bodies never appear in this response.

TARGET: A disabled endpoint remains visible in its bound slot as `Disabled`
and is not polled. A stopped endpoint remains visible as `Unavailable`, not
idle. Dangling bindings keep the existing topology semantics: they create no
slot for a nonexistent registry endpoint. A device with no binding shows
`No inference endpoint bound`.

TARGET: URL/key changes invalidate that endpoint's baselines and metadata.
Disabled/deleted/unbound endpoints are removed from the active sampler cache.
The same endpoint's data can appear on both Spark cards, explicitly labeled
`Shared endpoint · cluster-wide`; it is never treated as two independent
engines or summed into a fleet throughput.

### Proposed Feature Architecture

```mermaid
flowchart TB
  ui["Admin device cards<br/>one inference slot per bound endpoint"]
  api["Existing authenticated hardware status API<br/>safe normalized fields only"]
  bindings["Hardware endpoint bindings<br/>stable target ids"]
  registry["Existing self-host registry<br/>configured URL and upstream key"]
  sampler["Read-only inference sampler<br/>five-second cadence; bounded HTTP reads"]
  cache["Bounded in-memory measurements<br/>timestamps and per-endpoint baselines"]
  strata["Rebecca Strata compatibility listener<br/>JSON metrics and models"]
  compat["Engine compatibility listener<br/>one-second sampling and unified metrics"]
  tensorfold["Inference engine<br/>native telemetry"]
  hardware["Existing physical hardware sampler<br/>unchanged collection and history"]

  ui --> api
  api --> cache
  api --> hardware
  bindings --> sampler
  registry --> sampler
  sampler --> cache
  sampler --> strata
  sampler --> compat
  compat --> tensorfold
```

## Honest Measurement Semantics

TARGET: Engine measurements never replace or relabel the historical
request-observed Usage metrics. Device slots say `Engine metrics` and include
the measurement basis. Missing, unsupported, failed, stale, and idle are
different states; missing data is never filled with invented zeroes.

### Unified engine metrics

The compat contract owns native source selection, rate semantics, sample times,
and independent rolling 60-second peak windows. Hub only validates and displays
the returned values and their basis; absent values remain unknown.

## Device-Card Presentation and Freshness

Realtime device presentation defaults to Cards, with an accessible Cards/List
icon-only selector (grid/list icons, accessible names and hover hints). Device
cards omit the expandable hardware-details section. Only the selected layout is mounted. Realtime has no fleet summary strip;
its device layout stays visible for all legacy URL series values, including
`summary`. History and server-side summary data remain unchanged. Each card RAM and applicable GPU VRAM meter shows a smaller,
right-aligned percentage and used/total GiB caption above its bar. Missing
values remain unknown, and not-applicable VRAM meters remain hidden.

TARGET: Realtime gains a responsive, square device-card grid using the same
scope and target ordering as the existing Hardware Monitor:

```text
┌ Rebecca                            ● ┐
│ GPU ◕ 45%   CPU ◕ 50%   DISK ◕ 72%   │
│ RAM       45.3% · 58 / 128 GiB   68°C│
│     [━━━━━━━━━━━━━━━━━━━━━]       ┤ │
│ VRAM      79.2% · 19 / 24 GiB     ┤ │
│     [━━━━━━━━━━━━━━━━━━━━━]       ● │
│ Strata                         Fresh │
│ Model / running / queued             │
│ Prefill (tok/s)      Decode (tok/s)  │
│ — / 1000 / 1200      65 / — / 72     │
└──────────────────────────────────────┘
```

Rate tiles show `Prefill (tok/s)` on the left and `Decode (tok/s)` on the
right, each followed by three slash-separated values: realtime, last reading,
and the 60-second peak. Numeric values have no thousands separators and do not
repeat the unit. The peak uses the same accent color as the Decoding status.
Each value has its own hover and keyboard-focus tooltip named `Realtime`, `Last
reading`, or `60s peak`. The single current compat reading occupies the realtime position only while live; otherwise it occupies last reading. Missing
values are shown as em dashes, not inferred from another position. Stale peaks
are suppressed. Rate basis, unavailable-rate explanations, completed-window
measurement time, engine sample/attempt times and safe errors move into the card's top-right
hardware status circle tooltip, available on hover and keyboard focus. The
circle continues to encode hardware availability only; engine availability
remains separately visible in each slot and in the tooltip. A retained stale
reading is shown only as a last reading, never as a realtime value.

A compact vertical thermometer sits to the right of the entire RAM/VRAM block:
temperature above, a stem with branching ticks and a bulb below, with power
beneath it. It uses existing sensor warning/critical limits and fallback
presentation bands; missing temperature shows an unknown track and em dash,
never a fabricated zero. List and History visuals remain unchanged.

The card's activity row contains GPU, CPU, and DISK in three equal columns.
DISK uses the same 32px pie geometry, with the existing capacity color bands
instead of activity bands. Its visible reading is only the server-reported
storage utilization percentage; hover or keyboard focus reveals used/total
local filesystem capacity in one shared decimal unit (`B`, `KB`, `MB`, `GB`,
`TB`, or `PB`, selected from the total using powers of 1000). Card tooltips
follow the shared [design system](../../web/shared/DESIGN.md) surface and
document typography rules (§4 and §6), not MUI's default tooltip styling.
Missing readings remain an unknown disc and em dash, never zero. Reuse the existing per-target storage
summary without adding collection, aggregation, or polling behavior. List and
History storage presentation remain unchanged.


TARGET: The dense device breakdown remains available; the Realtime fleet
summary strip is removed. History and request-performance charts are
unchanged. No duplicated framework stylesheet, independent fleet selector,
inference-control button, or extra polling timer is added to the browser.

TARGET: The slot renders `x running · y queued`, with capacity appended only
when known. Unknown counts say `Running unknown` / `Queue unknown`, not zero.
Hardware availability and inference availability are independent: an online
device can have a stopped/unavailable engine.

TARGET: Each measurement carries its own last-success and last-attempt time.
Data older than fifteen seconds is stale. A failed refresh or stale cache may
retain last-seen metadata for diagnostics, but must not show stale
running/queued/rates as live or green. Current values become unknown with a
visible unavailable/stale state. On recovery the first sample is a new
baseline where needed. The browser keeps its existing hidden-document pause,
five-second status cadence, and superseded-response protection.

## Acceptance and TDD Plan

Approval received. Write failing tests before implementation covering:

- inspected Strata solo idle/reading/generating payloads and newer batch shapes;
- active-slot means vs sliding-window rates, unknown/malformed fields, and
  the absence of prompt content or raw request history in normalized output;
- TensorFold health live decode counters vs completion-only Prometheus totals,
  uncached completed-window prefill, phase-only activity, and queue aliases;
- first sample, engine restart, failed reads, recovery, long gaps, and
  zero-vs-unknown semantics;
- bound-endpoint deduplication, two Spark target slots sharing one sample,
  disabled/deleted bindings, URL/key changes, and independent failures;
- endpoint authentication, timeout, bounded responses, refused redirects,
  sanitized diagnostics, and unchanged hardware-agent token ownership;
- authenticated status exposure, scope-correct slot placement, safe data only,
  and unchanged hardware/history summaries;
- UI matching each engine to the correct device, cluster-wide labels,
  `running / queued`, idle/unavailable/stale/unknown rendering, and the
  completed-window prefill caption;
- desktop/mobile and light/dark browser inspection using realistic sanitized
  fixtures. Rebecca's live read-only endpoint can validate the adapter without
  issuing a generation request; TensorFold live recovery remains explicitly
  unverified until that service is started separately by the operator.

## Implementation and Verification Record

- Added the independent bounded HTTP sampler in `server/src/inferenceMonitor.ts`
  and joined its safe slots to the existing authenticated hardware status
  projection. Existing hardware collection, storage, history, and Usage remain
  unchanged.
- Added native MUI/Emotion cards in
  `web/admin/src/components/InferenceDeviceCard.tsx`. The existing Realtime
  response cadence supplies the cards; no browser-side engine requests,
  credentials, or extra polling interval are introduced.
- Regression coverage confirms incomplete TensorFold phase counters cannot
  authorize idle. Real localhost HTTP tests verify redirect refusal, the
  chunked response limit, and stalled-body timeout. A browser refresh error
  retains metadata but clears live counts and rates in the displayed slot.
- Passed server focused tests: 40 tests across `inferenceMonitor`,
  `hardwareMonitor`, and `hardwareMonitorRoute`; Admin full suite: 207 tests.
  Server and Admin builds and root lint passed. Admin build retains the
  existing large-chunk advisory.
- Rendered all 23 tracked/new-spec Mermaid blocks in a headless Mermaid
  runner. Generated diagrams and browser fixtures remain temporary artifacts.
- Browser fixtures verified healthy/shared slots, stopped-engine unknown
  counts, retained-response staleness, and History navigation. Responsive
  desktop/mobile and light/dark layout checks passed.
- Rebecca's sanitized live read-only payload parsed as Strata, idle, zero
  running/queued, one slot, and unavailable rates. TensorFold listeners were
  stopped: source and fixtures validate that adapter, but live recovery is
  **not verified**. No service was started and no generation was issued.
- No commit, push, release metadata change, or deployment was performed.

### Memory captions and layout selector follow-up

- Added RAM and applicable VRAM percentage/capacity captions above their bars,
  right-aligned at 10px using the existing metadata typography token.
- Default Cards and optional List are mutually exclusive mounted layouts.
- Regression verification: focused UI tests 19/19; full Admin tests 209/209;
  Admin build and root lint passed. Chrome DOM geometry verified captions
  above/right of bars at desktop and 390px widths, and both layout switches
  remove the inactive layout. Local demo remains explicitly fixture-labeled.

### Compact controls follow-up

- Replaced layout text with 16px grid/list SVG icons, retaining accessible
  names, hover hints, and selected state. Removed device hardware-details
  expansion entirely; dense List telemetry remains available.
- Verified 210 Admin tests, Admin build, root lint, and Chrome layout switching
  with icon-only buttons and no remaining device-card details elements.

### Realtime summary-strip removal

- Removed the fleet Load/CPU, Memory, Storage, Temperature, and Power strip.
  Device cards/List remain visible even with legacy `series=summary` URLs.
  History summary cards and server aggregates are unchanged.
- Verified 208 Admin tests, Admin build, root lint, and Chrome DOM checks for
  zero summary strips, three device cards, and functional List switching.

The device section has no visible title or explanatory subtitle; retain an
accessible section name and right-aligned icon-only layout controls.

### Compact rate tiles and vertical temperature follow-up

- Rate tiles now contain only labels and tok/s (or unknown). Moved rate basis,
  completed-window measurement time, engine sample/attempt times, and errors
  into the top-right hardware status circle's hover/focus tooltip. Hardware
  and engine availability remain independent; stale rate values stay hidden.
- Replaced the card temperature bar with a ticked vertical thermometer right
  of the combined memory block, retaining sensor thresholds, unknown states,
  temperature text and power. List and History visuals are unchanged.
- Verification: 210 full Admin tests, 20 focused Hardware Monitor tests,
  Admin build, root lint, desktop/390px Chrome geometry checks, and keyboard
  focus tooltip checks passed. The local review page uses labeled demo data.

The lower inference area has a fixed 248px border-box height across bound,
unbound and unavailable cards. Show one endpoint at a time. For multiple
endpoints place previous/next controls and a page count in the engine header,
not over the card edges. Retain selection by endpoint ID across samples and
fall back to the first remaining endpoint on removal. Hide controls for zero
or one page. Only omit explicitly stopped LLMs from a current service panel;
keep unknown, failed and unreachable endpoints diagnosable. Long content
within a page scrolls inside the area, not by growing the card. Keep its
bottom aligned across the card row.

Fixed-height verification: 211 Admin tests, Admin build and root lint passed;
Chrome measured all three lower panels at 248px with identical bottom edges
on desktop and retained 248px heights at a 390px viewport.

### Matrix live runtime verification (2026-10-27)

Matrix initially had no hardware topology. Created an independent three-target
runtime configuration using Matrix's existing endpoint registry ids and direct
agent-host credential registration. Its dedicated FRP visitor sidecar binds
only the Docker-host gateway, preserving agent loopback binds and existing
model services. Both agents and model engines were already running; no model
was started, stopped or reconfigured.

Repeated live Hub API reads verified all three hardware targets fresh, Rebecca
bound to Strata, and both Spark targets sharing the same fresh TensorFold slot.
This supplies the previously missing live TensorFold recovery evidence. Three
unauthenticated agent requests returned 401, and credential files are mode
0600. Hub and Pi Agent remained healthy; existing trusted-LAN access mode was
preserved. All 23 maintained Mermaid blocks rendered successfully. Browser
visual verification remains unavailable because the Matrix TLS certificate is
not trusted by the connected browser; no warning bypass was attempted.

### Flush device layout and appearance controls

The icon-only Cards/List controls share the full-width Realtime/History band,
outside its tablist semantics and outside the scrolling page body. They do
not reserve a separate row above devices. Keep the normal page gutter only.
All control states (default, selected, hover, focus, borders and icons) use
Admin CSS appearance tokens, never MUI's implicit light-palette colors.
