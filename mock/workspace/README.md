# Agent workspace mock (React)

React + Vite workspace for previewing App and Admin components and fixtures.
Device controls and chat responses are mocks, not live Pi or Codex connections.

## Storybook screenshot tests

For the planned migration and screenshot scope criteria, see the
[single-runner design](../../docs/TESTING.md#storybook-single-runner-design-planned).
The commands below describe the current implementation.

Each `storybook-addon-vis` capture compares against a committed PNG under
`__visual__/linux/__baselines__/<file>/<name>`. Elements and viewports use
pixelmatch with the same color threshold (0.1), anti-alias detection
(`includeAA: false`) and area-based budget (16–32 pixels). Size changes fail.
The container exports actuals, diffs, and Vis review images for local inspection
on any host. Native Storybook remains the interactive preview; use the Docker
command, not the local Vis panel, for canonical comparisons. No account,
upload, or cloud comparison is required.


Stories tagged `test` run in the Storybook component-test project. Their `play`
functions prepare and capture screenshot states. Preview-only stories use `!test`.
`test:sb:ui` also captures each tested story after play and
compares it with its committed golden; failed plays, console errors, missing
and obsolete goldens fail the run. On failure it prints the directory containing
the rendered page screenshots for review.
Existing multi-state Vis snapshots are retained in addition to these per-story
goldens. Compare the captured files, not a second render of the same story.

See the [root Storybook command reference](../../README.md#storybook-commands)
for local UI checks, AI review, builds, and snapshot updates.

Existing screenshot failures remain visible. Never update a reference merely to
make the suite pass. Capture before/after PNGs with the same browser, viewport,
appearance, UI state and fonts, then inspect differences. Screenshot update
commands are explicit and must only be used after reviewing the new rendering.

For original-vs-refactor page captures, use a unique ignored directory under
`.vitest-attachments/css-parity/<agent>/<case>/before` and `after`. Capture
actual App/Admin routes with deterministic API fixtures, and keep browser,
viewport, theme, UI state, and font setup identical. The `before` side must be
built from the untouched original source (baseline commit `7080cef` when no
pre-change capture exists); never use a candidate screenshot as its own
baseline. Give both directories the same PNG filenames, then compare each pair
with `python3 mock/workspace/tests/compare-pixels.py <before> <after>`. Equality
means exact RGBA pixels and dimensions; inspect and explain every difference.
Do not check in generated full-size page captures or replace committed
Storybook references to silence differences.

## Shipped in the app

The prototype is no longer a separate bundle. `web/app/src/fleet/` is the
shipped implementation: it renders at `/app/workspace` as an app route, reads
and writes the pane tree at `/api/fleet/workspaces/:id/pane-tree` with the Bearer API key,
and follows the app's light/dark appearance. Its sessions, Kanban and devices
panes read the hub's own agent APIs, so nothing there is a sample row; the mock
rows live only in this directory. The shipped workspace has no settings pane:
the devices view is the entry point, and the theme selector the mock's Settings
pane carries is app-level chrome there.

### Fleet stories

- **Devices**: interactive device states and session flow.
- **Workspace**: workspace switching and actions.
- **Device connection**: loading and disconnected visual mocks.
- **Devices and Sessions**: cross-pane interactions and device ordering.
- **Chat**: chat modes, command menus and model picker.
- **Layout**, **Pane Header**, **Pane Views**: pane layout and controls.

Storybook uses an in-memory agent adapter; it does not connect to a real gateway.

Storybook now imports the shipped components directly. The older standalone
prototype remains for historical layout tooling; it is not a second acceptance
surface and changes there do not update the shipped app.

From the repository root:

```sh
node mock/mock-server.mjs
# In another terminal:
cd mock/workspace
pnpm --filter agent-workspace-mock dev --host 127.0.0.1 --strictPort
```

Open http://127.0.0.1:5175. Vite proxies layout APIs to port 8377.
The explicit pnpm flag avoids auto-installing the parent monorepo before a
standalone script on pnpm versions that enable dependency verification.

```sh
pnpm --config.verify-deps-before-run=false test
pnpm --config.verify-deps-before-run=false build
```

`tests/workspace.e2e.js` is a Playwright MCP `browser_run_code_unsafe` function
file: pass its absolute path as `filename` with both local servers running.
It exercises real pointer interactions, responsive state retention, persistence,
kanban device boundaries, and failed load/save recovery. It restores the previous
layout data, closes its dedicated emulation tab and returns to the original page.
Acceptance must use a fresh, non-emulated tab so the CSS viewport matches the
real browser window.

`src/tree.js` owns pure layout operations and rectangle calculation. The shell
renders panes as stable keyed siblings so directional moves never remount views.
Drag a header grip to any side of another pane; the highlighted half previews
the move. Two split controls (one box per axis) shade the half you click: left or right
in the vertical box, top or bottom in the horizontal box; the halves stay separate buttons
for keyboard and screen-reader users. No viewport-size gates.
Dividers are fixed at 1px. Only browser width below 700px switches to one pane
with always-visible bottom tabs; split count/depth, pane sizes and browser height
never trigger that switch or block splitting. Hold a tab for 350ms, then drag to reorder; edge
scrolling supports overflowing tabs. Reordering persists without changing split
ratios, the selected pane or its draft. A quick swipe still scrolls normally.
The active pane carries a 1px frame drawn by an overlay pseudo element, so it
includes the top edge and stays continuous where the 1px dividers meet it; an
inset shadow would have painted under the opaque header. The session title bar
is hidden by default and expands as an overlay when the pointer enters a 12px
probe strip at the top of the view, so revealing it never reflows the transcript.
`useStoredLayout` serializes debounced writes and exposes retryable failures.
Kanban panes share one normalized store. Rich/TUI share mock session data;
per-pane drafts stay independent. See `DESIGN.md` for interfaces and transitions. Markdown is sanitized; Mermaid loads
only when a response contains a diagram (its optional chunks remain large).

## Storybook catalog

```sh
pnpm --filter agent-workspace-mock storybook
```

Open http://127.0.0.1:6006. The sidebar mirrors the product navigation:

- **Shared Components**: reusable UI used by both surfaces. Double Confirm Dialog
  is an interactive instance of the shipped component.
- **Admin**: product navigation labels, currently with a Hardware Control Panel / Mode Switch
  example. Its mode change is in-memory only.
- **App**: product navigation labels, currently with Fleet stories grouped into Workspace,
  Devices, Devices and Sessions, Pane Header, Pane Views, Layout, and Chat.
  **Fleet / Shared connection** starts with a populated workspace whose live connection is down.
  The reconnect and disconnect controls drive the shipped Fleet page through an in-memory transport.
  **Next retry in …** counts down to the Fleet client's scheduled attempt.
  **Simulate reconnect** restores mock availability without changing the countdown.
  The overlay clears when the workspace subscription is ready.

The Admin and App **Catalog / Overview** pages list navigation entries without
stories as “no stories yet”; they are not implemented previews. Keep these lists
in sync with `web/admin/src/Layout.tsx` and `web/app/src/Layout.tsx` when those
navigation menus change. Add future cases under the matching catalog label,
not under a separate Regression or Acceptance top-level tree. The Storybook
contains real components with in-memory data; it does not control devices or
connect to a real Hub.

Useful entry points:

- [App / Fleet / Layout / Hub Shell Shares One Border Language](http://127.0.0.1:6006/?path=/story/app-fleet-layout--hub-shell-shares-one-border-language)
- [App / Fleet / Devices / Playground](http://127.0.0.1:6006/?path=/story/app-fleet-devices--playground)
- [App / Fleet / Chat / Command Menus / Rich Suggestions](http://127.0.0.1:6006/?path=/story/app-fleet-chat-command-menus--rich-suggestions)
- [App / Fleet / Chat / Command Menus / Rich Model Picker](http://127.0.0.1:6006/?path=/story/app-fleet-chat-command-menus--rich-model-picker)
- [App / Fleet / Chat / Command Menus / TUI Suggestions](http://127.0.0.1:6006/?path=/story/app-fleet-chat-command-menus--tui-suggestions)
- [App / Fleet / Chat / Command Menus / TUI Model Picker](http://127.0.0.1:6006/?path=/story/app-fleet-chat-command-menus--tui-model-picker)
- [App / Fleet / Chat / Model Picker / Long Model List](http://127.0.0.1:6006/?path=/story/app-fleet-chat-model-picker--long-model-list)
- [Admin / Hardware Control Panel / Mode Switch](http://127.0.0.1:6006/?path=/story/admin-hardware-control-panel-mode-switch--switch-confirmation)
- [Shared Components / Double Confirm Dialog](http://127.0.0.1:6006/?path=/story/shared-components-double-confirm-dialog--anchored-confirmation)

The Command Menus stories open the shipped slash suggestions and model picker
automatically in Rich and TUI modes.
Changing story titles changes Storybook URLs; legacy Workspace URLs no longer
resolve. Capture scripts use the new IDs.

## Acceptance tests (Storybook)

Storybook `play()` functions prepare interaction states and the screenshot
checks compare both the intermediate states and the finished page. No separate
server or browser install is needed for the pixel suite.

```sh
pnpm storybook          # native development preview, no Docker needed
pnpm test:sb:ui         # pixel regression in the canonical Linux container
pnpm --filter agent-workspace-mock typecheck
pnpm --filter agent-workspace-mock build-storybook
```

`test:sb:ui` uses a pinned Playwright image on `linux/amd64`. On macOS, start
Docker Desktop for this command; keep day-to-day Storybook and HMR
native. The first run pulls the image and installs dependencies. Later runs
reuse Docker layers. On Apple Silicon, the engine must translate amd64
through Rosetta (QEMU can build the pinned image but crashes when Chromium
starts): in Docker Desktop choose the Apple Virtualization Framework
machine type with "Use Rosetta for x86/amd64 emulation" enabled — the
default `docker-vmm` engine falls back to QEMU regardless of the Rosetta
toggle. The test container inherits the Desktop VM resources (the validated
reference sizing is at least 4 CPUs / 6 GB). The runner checks Chromium
startup before running snapshots; it does
not fall back to ARM or change the references.
Use `pnpm test:sb:ui --vis src/Example.stories.tsx` for a quick comparison of
one story's intermediate snapshots. The test container uses fixed loopback
ports and needs neither network access nor the development Storybook server.

Golden files live under `__visual__/linux/`. Raw results and diffs are exported
under the repository's `.runtime/storybook-ui/run.*`; the runner prints the
exact path. The suite is opt-in via `test:sb:ui` or `test:all`.

A failed pixel comparison can only be classified as text rasterization noise
when the screenshot has reviewed DOM metadata for that exact golden, the
visible text and element geometry/paint still agree, and the changed pixels
are confined to text with bounded local shape differences. For a second
reviewed Chromium paint that exceeds the local shape bound, require an exact
match to its decoded RGBA digest in addition to the golden digest, DOM signature
and text regions. Outside text only neutral one-level rounding is permitted for
that exact paint. Never learn digests from a failed run automatically. A missing
or stale metadata entry never grants tolerance. Both the raw screenshots and the
original diff remain available for review. No AI review is used by this gate.
To refresh a metadata entry without touching the PNGs, use
`STORYBOOK_RECORD_TEXT_RASTER=1 pnpm test:sb:ui --vis <story file>`
(or omit `--vis` to include page captures). Only byte-equal decoded pixels
produce a candidate under `run.*/page/text-raster/`. Review the affected states
and copy their records, keyed by `key`, into `text-raster-goldens.json` beside
`__baselines__/`. Do not import every candidate from a full run automatically.

### App Chat and Session Flow pixel regression

Both cases are part of `pnpm test:sb:ui`. They compare
the real App Chat page at 1100×700 (empty and draft states), and the real
workspace at a fixed 1100×650 viewport (1000×520 canvas), English fixture, and
dark/light appearances, both before and after creating a session. The session
case also verifies the create/delete flow. Both use the shared
[comparison policy](#storybook-screenshot-tests).
The run fails if a reference is missing; each comparison also writes a diff and
a review image in the run's exported artifacts.

Never compare a native macOS screenshot to a Linux golden or automatically
update references in CI. When an intentional change is approved, inspect the
actual and diff first, then record only the affected interaction snapshots:

```sh
pnpm test:sb:ui --create-missing-vis src/Example.stories.tsx
pnpm test:sb:ui --update-vis src/Example.stories.tsx
```

The first mode only creates previously missing references; the second updates
references for the selected stories. Review the changed PNGs alongside the
code, then run `pnpm test:sb:ui` without update flags.

`src/WorkspacePreview.tsx` wraps the real App; `src/storybookFixtures.js` is
its in-memory API boundary. It restores fetch, closes event streams and restores
its runtime-selection key on unmount. Fixture requests cannot fall through to a
real Hub. Installer commands displayed in mocks are examples; do not run them.

## Legacy standalone gallery

`http://127.0.0.1:5175/__layouts` and its prototype components remain because
the standalone Vite entry still consumes them. Their fixtures are historical
tools, not current Storybook stories. `LAYOUT_REVIEW.md` records past checks,
not acceptance of the current app. `tests/capture-layouts.js` captures current
Storybook scenes; `tests/render-captures.mjs` groups older PNGs as Legacy.

## Storybook AI test

See the [root Storybook command reference](../../README.md#storybook-commands)
for entry points. The full run compares screenshots for test-tagged stories and
asks the model to review title/source alignment and category organization. The
AI receives story source, not screenshots, rendered output or interaction
results. The AI reviewer uses two execution slots. Each story gets at most three attempts: a
request error, invalid JSON, `fail`, or `inconclusive` retries only that story. A
`pass` on any attempt ends the retries and counts as success; only exhausted
stories count as failures. The category review retries request and output errors,
but a non-passing category verdict still fails the run. Up to six additional calls
wait in a FIFO queue; further calls reject with `LLM_BUSY`. Missing screenshot plays
or goldens for test-tagged stories and unavailable AI also fail the run.
The separate pixel check does not call the model. The final
summary reports elapsed time, Responses calls and reported token usage.

The default Hub is `https://ai.example.invalid`; set `STORYBOOK_AI_ENDPOINT` to
change it. For the default Hub, the script reads `~/.codex/bl.token` when
`STORYBOOK_AI_API_KEY` is not set; a custom endpoint only receives an explicitly
provided `STORYBOOK_AI_API_KEY`. The default AI and full commands pin
GLM-5.3-Flash-EXL3 at `high`. To use a different model, invoke the runner directly from the repository root:

```sh
node mock/workspace/scripts/storybook-ai-test.mjs --ai-only --model <id> --effort <level>
pnpm test:sb:ai --resume-log /path/to/review.log
```

An explicitly selected model never falls back to a different model. Resuming
skips stories marked `AI PASS` in the log and reruns the category review. Story
source files and category metadata are sent to the selected Hub; run this only
with content appropriate for that endpoint. The runner starts its own preview
on a free port unless `STORYBOOK_URL` selects a running Storybook.

Finished-page goldens live under `__visual__/linux/__baselines__/__page__/`.
Review and explicitly create or replace them with `pnpm test:sb:ui --update-goldens`,
which refreshes both the page goldens and the interaction-state Vis snapshots
in one pass; a normal run never updates references. Add `--create-missing-vis`
after `--update-goldens` to create missing intermediate references in the same
run, for example when adding a new story.
