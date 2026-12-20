> Historical prototype review. The Split/Responsive/Integration/Themes
> Storybook paths mentioned below are retired. Use the three current stories in
> `README.md` to review the shipped app; this record does not verify them.

# Layout review — 2026-11-08

```text
01 Split (neutral blocks) ── geometry + topology UI ─┐
02 Responsive (one real view) ── bounded content ────┼─ 03 Integration (one mixed fixture)
                                                   └─ real workspace regression
```

## 01 Split

Each fixture was scrolled into view and its rendered rectangles inspected.
All six stay inside their frame; standard dividers are 1px, default #666.

| Case | Reviewed result |
| --- | --- |
| Left/right | Two equal 349.5px columns in 700px; keyboard resize updates ratio; closing sibling fills frame and keeps the block draft. |
| Top/bottom | Two equal 129.5px rows in 260px; horizontal divider spans width. |
| Nested | Full-height left column; two right rows; child divider stays within its parent. |
| Uneven | 20/80 columns (139.8/559.2px); narrow pane does not trigger mobile policy. |
| Deep | 12 repeated splits / 13 mounted blocks. Sub-pixel parents clamp divider spacing; no negative rectangles or outside dividers. Some leaves reach zero width: expected with unlimited splitting, not a mobile-mode trigger. |
| Mobile tabs | One visible block, other blocks retained; tabs persist at the frame bottom and selection changes the visible block. |

The existing workspace browser scenario also verifies real pointer resize,
upper/right directional drops and half-pane highlights, draft retention,
long-hold tab reorder/cancel and persistence. Pure tree tests cover all four edges.
A zero available divider axis cannot produce a NaN ratio during pointer movement.

## 02 Responsive

Each of these 30 cases was individually scrolled into view. DOM geometry,
computed visibility and local scroll reachability were checked, not only build
success. All pane close controls fit. Both chat composers fit below the close
control at mobile, narrow, tiny, short and desktop sizes.

| View | Mobile 320×360 | Narrow 180×240 | Tiny 96×120 | Short 320×96 | Micro 32×24 | Desktop 640×360 |
| --- | --- | --- | --- | --- | --- | --- |
| Rich | Input + local history | Mode icon + input kept | Mode icon; input + small history | 34px input; history yields | Close only | Title, mode, input and history |
| TUI | Input + local terminal | Mode icon + input kept | Mode icon; input + small terminal | 34px input; terminal yields | Close only | Title, mode, input and terminal |
| Sessions | Device select + scrolling list | Wrapped rows; drawer holds tags | Drawer button + scrolling list | Device/title/tags yield to list | Close only | Device rail + list |
| Kanban | Vertical device/status groups | Wrapped cards; vertical scroll | Same bounded vertical list | Compact vertical scroll | Close only | Wide board scrolls locally |
| Settings | Wrapped actions; local scroll | Compact cards; local scroll | Wrapped text/actions; local scroll | Cards locally scroll | Close only | Full cards; local scroll |

- Tiny Settings and Sessions overlays stay inside the view slot, below pane ×;
  their own close buttons remain accessible.
- Tiny Settings: filled both fields and registered a local preview device using
  the dialog's local scroll. Setup instructions follow the form, not vice versa.
- Short Rich: edited a draft and reset it without affecting another preview.
- Live Storybook Playground controls: changed Rich → Settings → TUI and checked
  the actual rendered component changed, not just its case caption.
- Responsive fixtures cannot split: they own one node, not topology.
- Micro has no content height after close chrome. A DOM input can still have
  intrinsic dimensions behind the clipped zero-height slot; it is not usable or
  claimed visible. This is the intentional close-first fallback.

## 03 Integration / verification

One Sessions + Rich + TUI fixture: at simulated 699px only the selected view is
visible with persistent tabs; at 700px all three return without pane-size gates.
Preview split/resize/close actions never invoke persisted layout APIs.
The production browser regression passes after extracting SplitWorkspace.

- Unit tests: 9 passed; tree tests 77 lines / 89 source lines, board tests
  18 / 29. No additional unit-test fixtures or scaffolding. The after-fix skill
  was loaded and its minimal-test/line-budget rules applied.
- Five focused browser function files passed (workspace, responsive, split,
  chat controls, mobile/theme). New scenarios were observed failing before fixes.
- Vite and static Storybook builds passed; optional Mermaid chunk-size warnings.
- Earlier screenshot notes incorrectly attributed the preview failure to
  corrupted capture pixels. PNG decoding, color samples and macOS Vision OCR
  confirm normal captured pixels/text. The assistant's image-preview transport
  returns raw image payloads instead of a usable rendered image. This cannot be
  repaired through application CSS and is **not pixel-perfect visual approval**.
- The replacement capture-to-review chain saves 57 native CSS-pixel PNGs and
  serves originals at `/__review/index.html`, independent of that transport.
  Browser decoding and OCR are checked separately from DOM geometry checks.
- Real touch hardware, OS keyboard/IME occlusion and production device APIs were
  not tested. Pointer-based hold/reorder and native-scroll cancellation were.

## Latest focused review

- Two split controls (one box per axis, four directional halves) replace H/V. A left insertion browser check keeps
  the old pane/draft on the right; pure tests cover all four directions.
- Both chat modes share bounded slash suggestions. Desktop, narrow, tiny and
  short checks verify no horizontal overflow, no overlap with input/close, local
  keyboard scrolling to the last option and execution. TUI input is transparent,
  square, monospace, with a separate green prompt; a single chrome icon switches
  modes without dropping drafts, including in short panes.
- Selects reserve a 24px trailing inset and an 8px chevron offset. Settings/device,
  pane-view and gallery selects share this contract.
- Mobile Kanban at 320px and 180px has no horizontal board overflow; every status
  group's cards fit horizontally. Collapse and session opening use real controls.
  Existing drag/order/device boundaries still use the same model and handlers.
- Settings has only Disconnect/Connect per known device. Reconnect retains all
  three entries and the same URL. No Remove action remains.
- Theme checks cover Light/Dark inheritance across views, preference after
  reload, live System changes, and draft retention. Storybook's Theme Comparison
  has ten real frames (five views in each theme), without multiplying topology
  fixtures. Markdown diagrams re-render using their effective color scheme.
- Computed foreground/background token contrast was measured in both theme
  stories: text/dim/muted/success/warning/error are at least 5.61:1 against the
  main light background and 6.29:1 against the main dark background. This is a
  token check, not a claim that every rendered element has a full WCAG audit.

## Preview repair (2026-11-08)

Reproduced an actual manager/layout failure before changing code:
`tests/preview.e2e.js` failed because the addon panel halved the comparison
canvas. At the acceptance window the iframe was 1084×353; after the manager
configuration fix it is 1084×653. The comparison now pairs each view at the same
vertical position in Light/Dark (x=24/392), with no horizontal page overflow.
The Settings fixture previously inherited the global selected value even when
its CSS theme was Light. Scoped ThemeProviders now own in-memory preferences;
selectors match the rendering and do not mutate storage or sibling fixtures.

Responsive rows wrap, retaining the exact pane sizes with per-card scrolling
only when a fixture is wider than the available browser width. The 320px review
page fits captured images and versions their URLs; originals open separately.
The 57 captures were regenerated after this repair. Browser checks passed:
preview regression (30 lines), responsive gallery, split gallery, mobile/theme
and chat controls. Nine existing unit tests, Vite build and Storybook build pass.
Unit budgets remain tree 77/89 and board 18/29; no unit tests were added.

These are browser geometry, interaction and screenshot-generation results.
The assistant image tool still returns an unrendered image payload, so this is
not a claim of pixel-by-pixel visual approval or a repair to that external tool.
