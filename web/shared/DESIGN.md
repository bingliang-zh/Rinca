# Design system — patterns & principles

Layout and component conventions for the hub. This file is the single design
source of truth and lives with the shared package (`@hub/shared`) because it
binds both SPAs: `@hub/app` (user) and `@hub/admin`. Parts that can be checked
mechanically are enforced by `scripts/lint-design.cjs` (runs as part of
`pnpm run lint`); the rest are review-time principles.

## 1. Canonical page template

In this section, `.page-body` names the shared `PageBody` layout role, not a
literal CSS class. The component owns `PageBody.module.css` and exposes
`data-page-body` as the page-level rhythm slot for both hosts. Its
`canvas` variant removes the padding and inner scrolling for the Workspace.

- Every page renders inside the shared layout: `topbar` (fixed) → optional
  `nav.tabs` (full-width, flush) → `.page-body`.
- `.page-body` is the single vertical scroll surface: `overflow-y: auto`,
  `padding: 16px 12px`, `width: 100%`, `margin: 0 auto`,
  `flex: 1; min-height: 0`. The shared `PageBody` receives one `isDocument`
  boolean. `true` applies the document width cap of 1300px; `false` leaves the
  page at the full available width. Pages do not set their own width caps.
- Pages must not introduce their own scroll surfaces, viewport-height claims, or
  width caps (no per-page `max-width` / narrow containers). A page may have at
  most one sanctioned second scroll surface (currently `.chat-messages` on the
  chat page).
- Dialogs are separate overlay surfaces. The API-key settings dialog keeps
  its title/actions fixed and scrolls `.settings-list` within the approved
  608px-wide, viewport-height-constrained modal.
- Level-1 vertical rhythm (the single spacing law for pages). Only the
  direct children of `.page-body` (level-1 children) take part in a page's
  vertical spacing, and the gaps between them belong to the page root, never
  to the sections:
  - Admin: `.page-body` is a single-column flex with `gap: 16px`, and every
    level-1 child is `flex: 0 0 auto` — fixed at its content height, never
    stretched or squeezed vertically (`.page-body` is the fixed-height scroll
    surface of `.content`, so shrinkable sections would be compressed into
    the viewport instead of scrolling). No level-1 child may carry
    `margin-top`/`margin-bottom` toward its siblings, including the shared
    `.section-header`, which admin renders at `margin: 0`.
  - When a level-1 grid stretches two cards to the taller one (e.g. the
    LLM-usage `.usage-analytics-grid`), each card pins its header row at
    content height and lets its content row absorb the surplus —
    `.usage-analytics-panel { grid-template-rows: max-content 1fr }`.
    Leaving the surplus to the auto header row is a defect: the row inflates,
    and the centered header (`.section-header { align-items: center }`)
    drags the h3 title off the card top. The design lint pins the row
    template (page rhythm). The surplus must stay live instead of pooling
    as a dead strip under the content: the daily-chart frame becomes
    `grid-template-rows: minmax(0, 1fr) auto` so the plot fills the room the
    legend keeps its own; the model-share pie seats itself in the middle of
    whatever height its box ends up with.
  - User app: the page's section headers own the rhythm instead — the shared
    `.section-header { margin: 20px 0 8px }` pattern, where the top margin
    opens the section and the bottom margin is the header-to-content
    micro-gap; content blocks under a header add no top margin of their own.
  - Nested content (level 2 and deeper) spaces itself freely (grid gaps,
    form flow); out-of-flow modal overlays never consume rhythm.
  - A doubled gap — page rhythm plus a self-margin between the same pair of
    siblings — is a defect. The design lint pins the admin `.page-body`
    flex-gap owner, the `flex: 0 0 auto` fixed-height invariant, and keeps
    the admin level-1 child list closed.
- The topbar h1 is single-line truncated:
  `white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0`.
  It never wraps, at any viewport width.

## 2. Width & height discipline

- Content must fill the page-body width: tables/grids/flex rows stretch with
  `flex: 1 1 …`, `minmax(0, 1fr)`, `width: 100%` — no fixed-pixel main containers.
  Wide screens must stay reasonable (distribute via flex-grow / grid tracks, do not
  center a fixed-width block).
- Height chains must be deterministic: `height: 100%` children only resolve when
  every ancestor has a determinate height. The shell uses dynamic viewport height
  (`height: 100vh; height: 100dvh; overflow: hidden`) on `.layout` (including
  `.layout.mobile`) so mobile browser chrome never pushes the sidebar footer or
  bottom chat composer off-screen, and `.layout.mobile .content` fills it via
  `flex: 1; min-height: 0; height: 100%` while `.layout.mobile .sidebar` pins to
  `top: 0; bottom: 0; height: auto`.
- `min-height: 100vh` on a flex ancestor makes percent heights indefinite and
  collapses flex children to content height — never use it instead of `height`.
- The viewport height exists exactly once, at `.layout { height: 100vh; height: 100dvh; overflow: hidden }`;
  components never claim `100vh`/`100dvh` themselves.

## 3. Responsive rules

- Single breakpoint: 768px. Below it: grids collapse to 1 column, the topbar wraps,
  tables scroll horizontally instead of reflowing.
- Security-relevant UI stays visible on mobile (the MODE badge keeps
  `display: inline-flex` below 768px — it is a deployment-mode indicator, not decoration).
- Controls degrade, not hide: below 768px a toolbar keeps only its minimal
  critical set (primary action + one entry point); fields that drop out
  re-render in a drawer/accordion under the bar — content is never hidden
  behind horizontal scroll. Reference: chat controls (gear + New,
  parameters drawer).

## 4. MUI component rules

- MUI primitives adopt the hub's square surface: radius 0, 1px `--border`,
  mono text, focus indicated by `border-color` only — no rounded corners,
  default MUI elevation, or box-shadow halos. The switch knob and status
  dots are mechanics, not surfaces, so they may be round.
- Pages compose the shared control modules (references:
  `web/shared/src/components/SquareControls.tsx` for the square surface,
  `web/shared/src/components/KnobSwitch.tsx` for switches) instead of restyling MUI per page.
  The control's root padding is the single inset source: nested inputs carry
  `padding: 0`, so nothing stacks on top of the root inset.
- Dropdown controls (`SquareSelect` and native `<select>`) have FIXED widths
  that never depend on the selected option's text or the option list: pin a
  call-site class (or wrapper) to a width sized for the longest known label
  and truncate overflow with ellipsis. The closed box must not reflow when
  the selection changes. References: `.usage-filter-*` (usage), `.gen-ctl`
  (image), `.chat-select-*` (chat), `.hardware-selector-bar select` (admin).
- Switches take one of two hub forms, chosen by how the state is drawn.
  **Two-position knob switches** — a knob travels between two glyphs
  (sun/moon, TXT/MD) — are the shared `KnobSwitch` primitive
  (`@hub/shared`); importing `@mui/material/Switch` anywhere else fails
  the design lint. Its geometry is defined in its CSS Module (default 48x30
  with a 24px round face, wide 56x34 with a 32px round label face): knob
  travel and the edge overhang are defined in the adjacent CSS Module
  from the documented root and knob sizes.
  **Single-glyph two-state toggles** — one monochrome icon that flips
  between two readings (the open/closed eye of the admin's API-key name
  visibility) — use the icon-button form: a native
  `<button type="button" role="switch" aria-checked>`, 30x30 circle,
  1px `--border-hi` border, `--panel-hi` fill, `currentColor` 16px SVG,
  accent color + border on hover, 2px accent outline on focus-visible.
  Native button semantics own click and keyboard activation; no MUI is
  imported, so the `no-native-switch` ban does not apply to that file.
  The icon-button form is defined by the owning app's own stylesheet.
- State direction is fixed: `checked` is the RIGHT-side state and the rest
  state sits on the left. Call sites name the checked state semantically
  (`isMD`, `isLightMode`) and convert at the boundary; `checkedSide` exists
  for pages that genuinely need the mirror.
- The whole component is the trigger, with exactly one toggle path per
  click: the hub wrapper span delegates clicks on the track (MUI v9
  forwards its event props to the switch base, so the track is otherwise
  dead), and knob-face clicks are delivered natively to MUI's invisible
  full-size checkbox (opacity 0, z-index 1 over the face), whose change
  runs the toggle. The wrapper must ignore clicks inside the switch base
  so the two paths never both fire. `cursor: pointer` on the track,
  focus ring on the knob face. Clickable area = visible area.

- A `KnobSwitch` accepts `disabled`: the switch stays visible and readable
  but never toggles — the input's disabled attribute kills the native
  checkbox path (the browser will not fire clicks on a disabled input) and
  the wrapper's delegated track handler becomes a no-op, with the switch
  base carrying MUI's `Mui-disabled` class and the wrapper styled for a
  default cursor. Use it when context locks
  the state (spec-22: the agent-mode switch once a session has turns).
- The track is a recessed slot, not a surface: neutral `--border` fill with
  a 1px `--border-hi` edge — never MUI's primary color, and the fill must
  be visibly legible against the `--panel` surface it sits on in both
  themes (measured, not assumed; `--panel-hi` and `--bg` both failed that
  test in dark mode).
- Icons: small monochrome SVG paths using `currentColor`; no emoji, no raster images.

## 5. Color semantics

- Status lamps (small `role="img"` dots — `provider-status-dot-*` and any
  other status-strip indicators) carry only a tone; they never render
  detail text inline on the strip. The lamp tone must reflect the
  underlying service, not merely whether monitoring can reach it: e.g.
  the ComfyUI lamp is amber "Engine unreachable" when the Ops agent is
  answering but the engine probes fail, never green "Ready". Secondary
  information (error strings, last-sample time) lives in the lamp's
  shared instant tooltip (hover/focus): the state label first, then the detail line
  after a newline, with the same information mirrored into `aria-label`.
- `--error` / `--danger` are reserved for real errors/failures. Non-error warnings
  use `--warning` (amber).
- The trusted-LAN mode badge is hazard tape: full-width 45° diagonal stripes
  (`repeating-linear-gradient(45deg, #0c0c0c … var(--warning) …)`), white text with a
  1px ink outline for legibility on both stripe phases, amber border. Consumers that
  do not define `--warning` fall back to `#c28b23`.
- Surfaces come from existing variables (`--bg`, `--panel`, `--panel-hi`, `--border*`);
  do not introduce new color surfaces ad hoc.

## 6. Typography

- Default for all UI components (controls, labels, tables, topbar, side badges,
  data) is `--mono`; `--sans` only appears where prose is meant to be read.
- Document-type content (assistant/user chat text, manual prose, tooltips)
  defaults to `--sans` at body metrics (`--font-body` / `--lh-body`); code blocks
  and inline code inside it revert to `--mono`.
- All Hub hover/focus tooltips open on the first event, with no timer,
  fade, scale, or visibility transition. This applies to both SPAs, including
  status lights, icon controls, truncated labels, field help, and charts.
  Plain-text hints use `data-tooltip` and the shared `TooltipLayer`, mounted
  once at each SPA root. The layer portals outside scroll/overflow containers,
  clamps to the viewport, connects `aria-describedby`, closes on Escape,
  blur/leave, scrolling, or removal, and updates changing hint text.
  Native HTML `title` hover hints and direct MUI Tooltip imports are not
  allowed: their browser/library defaults introduce delays.
  Semantic titles (HTML document titles and iframe accessible names) remain
  unchanged. Rich field-help and chart layers retain their existing placement
  and content, but share the immediate-open rule.
- Document interiors are owned by the markdown renderer (react-markdown):
  typography for rendered elements lives in the `*.markdown` rules, not in
  per-page ad-hoc declarations. Chat chrome around the document (role labels,
  empty-state hint, TXT/MD control) stays mono.
- Status: chat surface complies. Manual / FAQ / changelog still render mostly
  mono (pre-markdown conversion) — adopt the `--sans` document default when
  those pages move to the MUI/MUI-markdown treatment.
- Document-page headings are explicitly styled, never left to UA section
  defaults: `.manual-page h3, .faq-page h3` is 14px/700 mono at
  `margin: 18px 0 8px`. A UA default block margin is a bug on these pages:
  stacked over the `.page-body` top padding it renders an unexplained gap at
  the very top of the page (root cause of the FAQ top-gap defect), so the
  first section title is pinned `margin-top: 0` — `.page-body` padding is the
  only top gap on every page.
- LLM pricing rows (App pricing page): exactly one row per model at the
  billed rate — no reference sub-rows and no time-based billing splits
  (those exist only in the server-side `MODEL_PRICING` billing table). The
  model cell pairs the model tag with an inline muted-mono label when the
  row cites a reference listing (`.pricing-ref-inline`, rendered as
  `{source} (reference)`): the provider is the first available OpenRouter
  route in the fixed preference order Cloudflare → DigitalOcean → Alibaba,
  GPT models having no such route and citing the OpenAI route instead
  (verified against the OpenRouter endpoints API). Model tags link to the
  model's OpenRouter page when a slug is mapped (`a.model-tag` in
  `styles.module.css`). The LLM section header states the reference-route rule on
  its first line and the per-1M-token unit note on its second. The pricing
  page is tabbed — LLM / IMG-GEN / COMFYUI via `SquareTabs` (§9), a direct
  `.content` child — with no meta band above the tabs.

## 7. Screen composition (full-height pages)

- A full-height page fills `.page-body` with `height: 100%` (it resolves only
  because the `.content { height: 100vh }` chain is determinate, §2) and
  composes itself as a flex column: header group (auto) → fillable middle →
  footer group (auto).
- Fill comes from flex construction, never from stacking `height: 100%`:
  - the middle child takes `flex: 1 1 <min-size>` (a determinate minimum) and
    passes the height down,
  - if the middle owns scrolling, wrap it in a frame (`overflow: hidden`)
    whose scroll carrier is `flex: 1 1 auto; min-height: 0; overflow-y: auto`
    with its own content padding; `height: 100%` never appears inside the chain.
- At most one additional scroll surface may exist per page beyond `.page-body`,
  and it must be such a documented middle (currently `.chat-messages` on the
  chat page); the design lint keeps the
  scroll-surface list closed.
- Setting rows (model, size, count, quality, …): a small uppercase mono
  `--muted` label, the control RIGHT, one flex row. The label hugs the
  control’s left edge with a fixed 12px gap (`margin-left: auto`); when the
  row cannot fit, the control wraps to its own line below the label — so
  nothing ever overflows the viewport horizontally. The control sits in a
  right-packed gate (`.gen-ctl`); the wrapper itself is the sizing unit —
  `flex: 0 1 240px; max-width: 240px; min-width: 120px` — and the control
  fills it (`width: 100%`), so every row control (dropdown, input, chip
  gate) renders at the same width: 240px on wide lines, squeezed to
  120px on narrow ones; it never stretches full-width.
  Free-text fields (prompt) keep the caption above, control filling below.
  Never inline between other controls. The image page’s advanced rows
  collapse behind a ghost toggle; reference images (always the first row),
  model / size / count stay visible, and while the toggle is open the prompt
  gives up its fill grow for a compact minimum, so the rows have room in the
  same viewport.
- Field help tooltips (shared `?` pattern): the right edge stays pinned to
  the `?` button and the box grows LEFTWARD below the caption; width is
  `max-content` clamped to `min(320px, 70vw)`. Never re-anchor a gen-row
  tooltip to grow rightward (e.g. `left: 0` on the caption row): caption
  rows are right-packed, so a rightward-growing tooltip crosses the column's
  right edge and creates horizontal page overflow. Leftward growth is safe — unreachable overflow on the left never
  creates a scrollbar, and the `70vw` clamp keeps the box on-screen down to
  320px viewports (regression fixed 2026-08-25).
- Reference images are a chip gate (`.refs-box`): one removable chip per
  selected file plus a dashed add chip feeding the hidden multi-file input.
  The selection is an array end to end (`image` / `image[]`); the gate is a
  standard clamped row control, never a status-text row.
- Empty state: fills the scroll carrier it describes, centers both axes,
  single mono `--muted` caption; no graphics.
- Floating controls (view/display toggles) anchor to their nearest containing
  frame (a corner of it), never to the viewport; the chosen mode persists in
  localStorage.
- Toolbars / footers: a single flex row — auxiliary group left, primary
  action right (`justify-content: space-between`).
- Image pricing is a horizontally scrollable model table in USD per 1M
  modality tokens (text/image input and output); deployment rows with
  unverified prices render N/A, never as free or a guessed per-image amount.
- Composers (free-text input + submit button): a toolbar row per the above;
  Enter submits, Shift+Enter inserts a newline, and submission is guarded
  against IME composition.
- Reference implementations:
  - chat page — parameter controls → messages frame → composer; its mobile
    degradation follows §3 and its controls follow §4.
  - image and TTS workspaces — mobile-first flow: compact preview first, then
    the control column. At 769px up the control column fills the available
    `.page-body` height (`preview ≤45% | main rest`); the prompt/text area
    expands into the remaining height. The Image preview stays top-aligned,
    content-sized and height-capped so square/landscape results never create
    a tall empty card. The TTS preview also stays compact and top-aligned:
    an inactive player at rest, then a player with the submitted transcript
    and result actions. Content may grow beyond the viewport, with
    `.page-body` as the only vertical scroll surface. Mobile panels return
    to natural content height. The image preview's inset matches `.page-body`
    (16px 12px), and its image is a full-surface zoom trigger (whole image,
    `cursor: zoom-in`).
    The TTS blocks do not repeat the topbar's page heading or add decorative
    status badges. Its ordinary parameters use the Image page's vertical
    right-packed setting rows, not a two-column grid; only multiline free-text
    fields use a full-width caption-above layout.

## 8. Data display (usage page)

- **Loading state lives in the title bar, never in the page body.** A data
  refresh must not reflow the layout, so there is no "loading…" placeholder
  inside the page (the former `.usage-loading` body row is gone). `UsageView`
  reports its scoped-bundle fetch through the GLOBAL page-loading context
  (`PageLoadingProvider` / `usePageLoading`, `@hub/shared`; mounted once per
  SPA), and the shared Layout renders ONE standard MUI `CircularProgress
  size="small"` in the title row (the shared Layout module topbar loading class, tinted `--accent`) —
  immediately right of the `[ADMIN]` area tag in the admin, right of the
  title in the app — whenever the flag is set. `UsageView` clears the flag
  on unmount, so navigating away always resets the indicator. Any future
  data-fetching page reports the same way: one global context, one reusable
  title-bar slot — no per-page spinner markup, no per-view prop chains.
- Inline row stays minimal: time, model, endpoint, reasoning effort, status, stream,
  cost, duration — everything else goes to the detail panel. The Stream column
  sits between Status and Cost, renders the literals `True` / `False` (sortable;
  `.usage-cell-stream` keeps it on one line), and reappears in the FIRST detail
  group next to Time / Status / Duration.
- The detail expands inline as a two-column grid (`repeat(2, minmax(0, 1fr))`),
  groups in a fixed order with hairline dividers, label/value adjacent.
- Times render 24h via the shared formatter (no AM/PM locale strings in tables).
- Metrics (ttft, duration, decode/prefill tps) are computed backend-only from raw
  timestamps + token counts; the frontend renders API values and never computes them.
- Page-level selectors (period, model) sit above the summary cards and scope
  every data source on the page — cards, daily chart, by-model pie, request
  list; the window start is derived server-side from `days`. The selector row
  is one horizontal, wrapping flex line (`.usage-filters`); each control is a
  label above its square select (`.usage-filter` column), and below 768px every
  filter grows to full width. Panels never restack the selectors into a new row.
- "Model share" (by model) renders as the shared pure-SVG pie
  (`UsagePie`, `@hub/shared`) — filled wedges anchored at the center, a true
  pie (no ring hole) — with a metric selector (requests / input / output /
  cache read / cost; default cost). The metric choice persists
  in localStorage and survives surface switches: on unpriced surfaces the cost
  option is disabled and only the *effective* metric falls back to requests,
  never the persisted choice. The selector only switches the PIE SHARE;
  hovering a slice lists ALL of that model's metrics (requests, input,
  output, cache read, cost) through the row-based `tip` callback — a single
  string, or a string array rendered as multi-line pop-out rows — independently
  of the selected metric. The section always renders once a scope is
  loaded, falling back to an empty state when the scope has no successful
  rows.
- Chart hover pop-outs are INSTANT: the first pointer event over a chart
  shape shows the shared fixed-position pop-out (`ChartTipLayer`:
  `position: fixed`, `pointer-events: none`, mono 11px, follows the cursor;
  styles owned by `ChartTip.module.css`)
  with no delay and no fade. Native SVG `<title>` tooltips are banned on
  chart shapes — the browser's ~1s pop delay breaks the instant standard;
  the design lint enforces. Charts themselves stay STATIC: no entrance
  animation, no growing bars or sweeping slices, no staggering — the
  instant hover pop-out is the only motion a chart may have.
- The daily chart draws y-axis gridline labels plus de-collided x-axis day
  ticks (local short dates, formatted through the consumer's `dateLabel` prop —
  the usage template passes its `formatDay`), and its bars are stacked per
  model in the same rank-ordered colors as the pie. Its empty-state text is a
  prop (`emptyLabel`), keeping the component string-free like the rest of the
  template (shared `colorFor` map; missing per-model data
  degrades to plain bars). Axis labels are HTML gutter spans beside the plot
  (mono, 11px, `--muted`), the same convention as the app usage chart; the plot
  SVG is geometry-only — never render SVG `<text>` inside a
  `preserveAspectRatio="none"` viewBox, the stretching breaks the mono metrics.
  A persisted metric selector scopes the chart across requests, input tokens,
  output tokens, cache read, and cost; on unpriced surfaces the effective
  chart metric is requests while the persisted choice is kept. The admin
  additionally selects whether stacks are per model (default) or per key; the
  user app remains per model because it has no global key list.
- At wide viewports (>= 1200px) the daily chart and model share sections sit
  side by side; below that they stack — one shared `.usage-sections` grid
  (`1fr 1fr`, 20px column gap) at >= 1200px, stacked below, serving BOTH SPAs'
  usage pages.
- Each section is a uniform framed panel (`.usage-panel`, shared sheet): the
  two side-by-side sections AND the full-width All-requests list are the same
  block — one border, one padding, header row on top, content row below. So
  the page is a stack of identical frames (summary cards, section panels,
  request list); nothing floats unframed. The grid row stretches both
  side-by-side panels to the TALLER one (the same "content row absorbs the
  surplus" rule as the perf panels) — the 1fr content row so both columns
  read as equal-height blocks, fixing the old ragged right edge where the
  shorter column's inner frame ended high. The inner chart and pie-box
  / `.usage-table-wrap` frames dissolve INSIDE a panel (transparent, no
  border/padding) — only horizontal scroll survives on the table wrap.
  Panel heads share one form: a single header row (`.usage-section-header`
  inside `.usage-panel-head`) — left `.usage-section-title` (section title
  plus the optional caption clamped to two lines, ellipsis when longer,
  full text in the `title` tooltip), right the labeled square-select
  controls; `.usage-panel-body` then fills the remaining panel height, so
  both columns' heads and bodies align. Within the head the title
  (`flex: 1 1 0`, 200px min) and the filter column (`flex: 1.5 1 0`) split
  the row; the selects keep compact fixed widths (breakdown 130px, metric
  140px) and right-align inside their stretched columns, so the band has
  no dead middle gap. Both metric pickers share one `Metric` label and the options
  list Cost → Requests → the rest.
- Chart frames inside the shared template's request-performance panels
  (`.usage-perf-panel`): the plot frame height is a closed band, not a
  fill-to-any-height. the Usage performance chart-grid slot carries
  `height: 100%; min-height: 220px; max-height: 280px` — the panels stay
  content-sized, sibling panels equalize through the grid
  row, and nothing may stretch a chart frame past 280px. The band is load-
  bearing, not cosmetic: the daily plot `<svg>` is geometry-only with
  `preserveAspectRatio="none"` over a per-day-slot viewBox (7 days =
  `168x220`); wherever the `height: 100%` chain fails to resolve, the svg
  falls back to that viewBox's aspect ratio and — for short ranges, whose
  viewBox is NARROWER than the plot — balloons to ~1.3x the plot width
  (168:220). The band makes the frame determinate in both cases. The same
  band caps the request-performance line charts (they share the frame); the
  pixel-exact `PerfLineChart` measurement simply lands inside it.
- The usage page is the shared template (§9, `UsageView`): BOTH SPAs render
  the identical page — summary cards, Daily usage, Model share,
  request-performance line charts, All requests. The admin hosts it as the
  `Usage` band tab of `LLM usage & settings` (next to `Settings` → Provider
  details); the user app hosts it as its Usage page. Swapping tabs changes
  which level-1 children render — no nested wrapper, so the §1 rhythm law
  stays intact.
- The consumers' ONLY functional difference is the optional `keys` prop (the
  admin passes every API key → the global key selector renders and every
  loader scope carries `keyId`; the user app omits it → no selector, the
  backend scopes every call to the page's own bearer key). All four loaders —
  including `perf` — are required: the app wires it against
  `/api/usage/perf`, the admin against `/admin/api/stats/perf`, and the
  request-performance section renders on BOTH consumers. No other per-consumer
  branching, usage feature code, or `usage-*` styles may live in either SPA
  (spec 46).
- Throughput/latency line charts (`PerfLineChart`, §9) reuse the §8 frame
  (`chart-box` → `chart-grid`: y gutter + plot + x row). The plot is
  pixel-exact: a `ResizeObserver` on the plot div drives an `<svg>` whose
  `viewBox` equals the measured CSS pixels, so stroke widths and dot radii
  never stretch; nothing renders before the first measurement. The plot
  node only exists while the frame renders, so the measurement effect is
  bound to that flip: empty state ⇒ unmounted plot, cleared size, no
  observer; a reappearing frame re-runs the effect and re-attaches to the
  live node — a detached node is never observed (a model selection that
  empties one chart must not strand its svg when data returns). Each model is
  one line: center-of-slot x positions, y from the scaled value, filled dot
  + transparent widened hit target at data days, **hollow (fill: none) dot
  on the baseline** where that model has no data that day, and paths that
  BREAK (never a false straight segment) across missing days. The shared
  instant `ChartTipLayer` pop-out serves every dot (value line, `no data`
  for hollow dots). Y gutter: 5 mono 11px labels top→0 over the same
  max-value scale as the plot; x row: de-collided day ticks like
  `DailyChart` (`date.slice(5)`).
- "All requests" paginates 20 per page with the shared Google-style `Pager`
  (`@hub/shared`): centered row, prev/next with chevron labels, number window
  (every page when there are 7 or fewer; otherwise first, current plus/minus
  2, last, with ellipsis gaps). The current page renders as a SOLID ACCENT
  CHIP (`background: var(--accent)`, `color: var(--on-accent)`, bold) — the
  shared "active face" convention, chosen because accent-colored text on the
  accent itself is not reliably legible across the preset accents. The page
  resets to 1 on period/model/surface change, and detail rows expand
  independently (any number may be open).

## 9. @hub/shared — the common package (single source)

Both SPAs (`web/app`, `web/admin`) consume common design assets from the
`@hub/shared` workspace package (`web/shared`) and must not fork them:

- `web/shared/DESIGN.md` — this document: the design source of truth for both
  apps.
- `web/shared/src/styles.module.css` — imported at both SPAs' CSS entry: theme tokens
  (`:root` dark defaults; the app re-tints per appearance; each SPA overrides
  `--accent`: user app cool white via cycled presets, admin fixed pink), font
  tokens (`--mono` / `--sans` and every `--font-*` / `--lh-*`, §6), the square
  surface, the topbar/tabs/page-body layout, the hazard-tape mode badge, the
  MUI square-control skins (`.square-menu-paper` family, §4), and remaining
  shared styles not yet migrated to component or feature CSS Modules. The
  shared Usage template owns its feature styles in `usage/UsageView.module.css`;
  shared chart frames use `components/ChartFrame.module.css` and expose data
  slots for Usage layout; no SPA defines or overrides Usage presentation.
  `UsagePie.module.css` owns the pie's internal
  presentation, while UsageView owns its surrounding layout and the
  `data-usage-pie-empty` layout slot. `Button` owns its visual styles in
  the adjacent
  `Button.module.css`; consumers use the `data-ui-button` slot only for
  surrounding layout, not to change its visual variants. `Pager` similarly
  owns its styles in `Pager.module.css`, with `data-usage-pager` identifying
  the pager as a layout slot inside the shared usage panel. `Modal` owns
  its overlay and dialog styles in `Modal.module.css` and portals its viewport-wide
  overlay to `document.body`, outside clipping and stacking contexts of callers
  such as split panes. `data-modal`,
  `data-modal-overlay`, and `data-modal-actions` expose stable layout slots
  for the exceptional Admin settings and job-detail layouts.
  `DoubleConfirmDialog` owns its fixed presentation in the adjacent Module;
  MUI continues to provide positioning, focus, and button interactions.
  `SortableTable.module.css` owns sortable headers and detail-toggle
  presentation; `detail-toggle` remains a layout hook for existing consumers.
- Use `TextCopy` for a standalone read-only command field. Its Copy button
  sits at the right inside the field border, not in the dialog footer or on a
  separate row. Copy the original text without visual wrapping; when clipboard
  access fails, select the text for manual copying. Callers supply labels.
- Components (`web/shared/src/components/`): `Layout` (topbar → tabs →
  page-body shell), `Button`, `TextCopy`, `Modal`, `Chart` (`DailyChart`, `KEY_PALETTE`,
  `fmtNum` / `fmtCost`), `SortableTable` (`UsageByModelTable`, `DetailToggle`,
  `compare` / `nextSort`), `KnobSwitch` (§4), `UsagePie` (+ `PIE_PALETTE`, §8),
  `PerfLineChart` (+ `PerfStatsPoint` / `DailyPerfRow` types, §8), `Pager` (+ `pageItems`, §8),
  `SquareTabs` (the shared band tab bar, below — the one tab component in the
  repo), `SquareControls` (MUI-on-surface skin: `SquareSelect`
  / `SquareTextField` / `SquareTextArea` + chat/attachment extras, §4; the
  Select, text fields, textareas, RenameField, and AttachmentRemove own their presentation in
  `SquareControls.module.css`), and
  the usage template — `UsageView` (`web/shared/src/usage/`, below).
- Utilities: `time.ts` (`formatLocalDateTime24`), `usageFormat.ts`
  (`fmtCompact`, the dense 1.2k/3.4M form).
- App-local by design: the appearance/accent cycler (`web/app/src/theme.ts`,
  user identity), the i18n dictionary, and chat/image page internals.
- Localization boundary: shared components never import app i18n —
  consumer-localized text (empty labels, prev/next, tooltips) is passed as
  props (`UsagePie.emptyLabel/ariaLabel/tip`, `Pager.prevLabel/nextLabel`).
  `UsageView` extends this to a whole page: it holds NO user-facing strings —
  every piece of copy arrives through `UsageStrings`, time rendering through
  the consumer `formatDateTime` / `formatDay` props (the app resolves per
  language from `dict.json`; the admin SPA passes English literals), and
  persisted selector state is namespaced by a consumer `storagePrefix`.

### SquareTabs — the shared band tab bar

The square/mono tab convention, ONE component for both SPAs: `SquareTabs`
in `components/SquareTabs.tsx`, with hashed styles in the adjacent
`SquareTabs.module.css` as the single source for its geometry. Stable `.square-tabs`
and `.tab` hooks remain for documented consumer layout and browser test selectors. Both SPAs import it from
`@hub/shared` (the app's former MUI `SquareTabs` fork is deleted). Never
restyle band tabs from an SPA stylesheet and never spin up a second tab
component (`scripts/lint-design.cjs` R9 enforces both).

- **Placement** — the tab bar renders as a **direct child of `.content`**,
  a sibling of `.page-body` in a fragment return
  (`<><SquareTabs … /><div className="page-body">…</div></>`). It sits
  between the topbar and the page body, spans the full content width, and
  owns its `0 16px` gutter. It must **not** be a level-1 child of
  `.page-body`: the page body's `16px 12px` gutter would double up, insetting
  the tabs 28px from the content edge and breaking visual parity.
  Canonical examples: the app Chat / Usage / Image / Pricing pages; the admin
  LLM page (`LLMCatalog.tsx`).
- The band `.square-tabs`: `flex: 0 0 auto`, panel background,
  `padding: 0 16px`, 1px `var(--border)` bottom edge, `overflow: hidden`.
- Each tab `.tab`: flat button, `padding: 10px 18px`, mono
  (`--font-button`, weight 600, uppercase, `letter-spacing: 0.1em`,
  `line-height: 15px` → a 35px tab / 36px band). Inactive `var(--muted)`;
  hover `var(--text-dim)`; active `var(--text)`. No pill, no background
  shift on hover/active.
- Indicator: **2px `var(--accent)`** bar (`.tab::after`) on the bottom edge
  of the ACTIVE tab only — its bottom sits on the band's inner edge (above
  the 1px border), extending 2px up. Never 1px, never full-band.
- Focus: keyboard focus-visible gets a 1px `var(--accent)` outline, offset
  2px. `SquareTabs` keeps a roving `tabindex` (active tab = 0) and selects
  with ArrowLeft/ArrowRight/Home/End (MUI-Tabs-style behavior).
- Structure + ARIA come from `SquareTabs` (`tablist`/`tab` roles,
  `aria-selected` + `data-active`); the SPA passes only `idPrefix`, `tabs`,
  `value`, `onChange`, `ariaLabel` (+ optional page-local class).

### UsageView — the shared usage page template

One template, two consumers — the rule that ends the app/admin usage-page
fork (spec `docs/spec/46-usage-shared-template.md`):

- `UsageView` (`web/shared/src/usage/UsageView.tsx` + `types.ts`, exported
  from `@hub/shared`) renders the entire usage page: page-level selectors,
  summary cards, Daily usage chart, Model share pie, request-performance
  line charts, and the All-requests table with its paginated, expandable
  rows (§8). It performs no fetch and holds no strings — it is pure layout
  driven by the props below, so there is no per-consumer feature branch in
  the file.
- **`loaders` (`UsageLoaders`)** — all data access, wired to the
  consumer's backend: the user app resolves `daily` from its bearer-auth
  `/api/usage/{summary,daily,models,recent}` routes; the
  admin resolves it from its session-cookie `/admin/api/stats/{daily,recent}`
  (reducing its own scoped totals into the same `UsageDailyBundle`).
  `models` and `recent` are both backends; `perf` is required too — the admin
  wires `/admin/api/stats/perf`, the user app wires `/api/usage/perf`, so
  the request-performance section renders on both consumers.
- **`keys` (`UsageKeyOption[]`, optional)** — the one functional switch
  between the consumers: present (admin) → the global key selector renders
  and `keyId` flows into every loader scope; absent (user app) → no
  selector renders and the backend scopes every call to the page's own
  key. Nothing else may differ.
- **`surfaceSpec`** — which summary cards the surface needs and whether
  money is derivable (card layout is the only surface branch).
- **`strings` / `formatDateTime` / `formatDay` / `storagePrefix` /
  `defaultDays`** — consumer-localized time rendering, the localStorage
  namespace for persisted metric choices (so both SPAs keep independent
  values), and the first-render period (app 7 days, admin 30). Copy is the
  shared layer's: the canonical English strings live in
  `web/shared/src/usage/defaults.ts` (`USAGE_STRINGS`). The admin renders
  that object verbatim; the user app resolves the same English values from
  its i18n dictionary per language (with Chinese translations), and the app's
  `usage.*` English values MUST stay equal to the canonical copy — enforced
  by the parity test in `web/app/src/i18n/dict.test.ts` (spec 46 owns the
  rule and the one allowed divergence).
- **Loading state is not a prop.** `UsageView` publishes its scoped-bundle
  fetch state through the global page-loading context (§8, loading state);
  each SPA only mounts `PageLoadingProvider` and renders the title-bar
  spinner — the two consumers stay prop-identical, and no loading copy
  remains on `UsageStrings`.
- **Consumer wiring** — app: `web/app/src/UsagePage.tsx` (no `keys`; all
  four loaders wired, `perf` against `/api/usage/perf`); admin: the Usage
  band tab of
  `web/admin/src/pages/LLMCatalog.tsx` (`keys` = every API key through the
  name-visibility context, `perf` against `/admin/api/stats/perf`). An SPA file that adds usage
  feature code, a usage selector, or an `usage-*` style rule in either SPA is a
  spec-46 violation; the Usage template styles belong to `UsageView.module.css`.
  The admin's `styles.test.ts` and the app's `UsagePage.test.tsx` pin the contract.

Adding a reusable control: ship it in `@hub/shared` (component + adjacent
CSS Module + `index.ts` export), document it here, and consume it from
both SPAs. Never keep a second copy inside an SPA.

## 10. Copy & i18n

- Single source of truth: flat-keyed `web/app/src/i18n/dict.json`; no user-facing
  strings inline in components (enforced by the i18n lint). Pure technical tokens
  (N/A, API, v, EN, …) are allowed.
- Admin tolerates a minimal set of hardcoded strings (MODE / TRUSTED LAN) —
  but NOT the shared usage page: its English copy is owned by the shared layer
  (`web/shared/src/usage/defaults.ts`), and the app's `usage.*` English values
  must match it (parity test in `web/app/src/i18n/dict.test.ts`; the only
  allowed divergence is `usage.caption.daily`, spec 46).

## 11. Process

- One requirement = one commit.
- Verify with the local docker build + puppeteer screenshots before committing:
  dark, light, 375px mobile, and the admin view.

## 12. History panels (one shared base)

- Chat, Image, and TTS History render through the single base in
  `web/app/src/HistoryPanel.tsx`. Their shared history interaction, terminology,
  and action contract are owned by
  [`docs/spec/49-workspace-history-template.md`](../../docs/spec/49-workspace-history-template.md).
- The base owns:
  - `HistoryPanel` owns the section, empty state, and list frame. It renders no History title/count toolbar or
    bulk-delete control.
  - Empty state: the empty History section fills `.page-body`
    (`min-height: 100%`) and centers the caption on both axes — the same
    rule as the chat transcript’s empty state. It is the page’s only
    content, so the fill is a direct child of the scroll carrier.
  - `HistoryItem` owns one row: an optional `leading` slot (such as thumbnails), a `body`
    and an `actions` row, bottom-anchored in the row.
  - `HistoryPanel.module.css` owns the frame and row styles;
    `HistoryTypography.module.css` provides reusable title and metadata styles.
    Catalogs must not re-declare frame styles or rebuild the frame markup.
- Chat, Image, and TTS use the same History spacing, typography, borders,
  backgrounds, responsive row layout, and action styling. TTS may customize
  only its entry content; it must not add a TTS-specific History skin or
  override the shared History frame styles.
- A feature plugs in only its entry content and media-specific leading
  preview. Supported actions use the shared vocabulary and relative order
  defined in spec 49; Chat reuses `RenameField`, whose presentation lives in
  `SquareControls.module.css`. All three reuse the shared
  `ConfirmDialog` for destructive actions. The panel shell, empty state,
  list, and action vocabulary are not reimplemented per feature.
- Row-scoped Delete confirms through the shared modal (`ConfirmDialog.tsx`);
  browser `confirm()` is not used for history mutations.
- The design lint (history-base) enforces the import + `<HistoryPanel` +
  `<HistoryItem` usage in Chat, Image, and TTS History and rejects own frame
  markup.
- The shared fullscreen pager (`ImageLightbox.tsx`) is the single zoom surface
  for images: the image-page preview column and every image history set use
  the same component, with prev/next paging, a counter and a bottom
  thumbnail strip when a set has more than one image.
- History thumbnails must distinguish a missing/unreadable image from a
  successful preview; never use a lone punctuation mark as the only visual
  fallback. While a lazy history thumbnail loads, show MUI LinearProgress
  along the thumbnail's bottom edge. The Image tab's preview stage uses a
  bounded 4:3 canvas with `object-fit: contain`, keeping landscape and square
  output centered without cropping while avoiding a giant horizontal image
  panel.

## 13. Landing hero (dominant launcher)

When a page's primary action is "leave the hub to a native surface" (the
ComfyUI launcher is the reference), the page leads with a landing hero instead
of a peer section card, so the destination is the first thing a returning
user sees:

- The hero is a level-1 section: eyebrow → headline → one-line sub → primary
  CTA, text left / CTA anchored to the far right on desktop, stacked (CTA
  full width) below 640px.
- The headline is the only place a user-app landing surface may use
  `--font-number` (24px, mono, 700) — explicitly sanctioned by the type-token
  table in spec 41, whose "stat values" mapping names the same token.
  Everything else on the page stays at `--font-section` and under. No second
  oversized display size; no hero styling outside an explicitly
  `*-hero` class family.
- The hero may carry a maximum whisper-level background signal (a 4% accent
  wash toward the bottom edge). No glows, no gradients beyond the wash, no
  decorative graphics: the hub square surface still owns the room.
- Each hero CTA carries a small `currentColor` external-link SVG glyph after
  its label — the standard "leaves the hub" affordance; the CTA text never
  changes for the glyph.
- Rhythm: the hero is a level-1 child and takes no extra top margin
  (`.page-body` padding is the only top gap, §1); the next level-1 section
  keeps the standard `margin-top` gap between sections.
