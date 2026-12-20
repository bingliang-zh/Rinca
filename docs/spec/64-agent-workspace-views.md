# Agent Workspace — Views, Chat Modes & Split Shell

Status: prototyping (mocks in `mock/`).
Implementation boundaries and transition review: [prototype design](../../mock/workspace/DESIGN.md).
Related: [spec 55 agent workspace](55-agent-workspace.md).
Gateway integration and device pairing are being redesigned; older Gateway
references below describe the legacy implementation, not the target contract.

## Mobile-first constraint (global)

Split panes get small, so **300px pane width is the design baseline for every
view** — not a degraded fallback. Design order: 300px → 700px → full width.
No horizontal page scroll at 300px; dense controls collapse (drawer, dropdown,
tab switcher) rather than truncate. Below 700px, or whenever the saved tree minimum width or height exceeds the
actual shell bounds, the shell falls back to one selected pane. The saved tree
and pane instances remain unchanged; sufficient space automatically restores
the split layout. Mode selection measures the shell, not the remaining content
after switcher chrome, so it cannot oscillate at the height boundary.

## View inventory

Six basic view types. Every view must be embeddable as a pane in the split
shell and usable standalone.

### 1. Kanban (swimlane)

Shipped as the Kanban view; the name says what it is, and the view id matches
it.

- Machine rows × status columns (`todo / in progress / done`), vertical
  dividers only — no boxed columns.
- Drag machine rows via the grip handle; collapse a device row to its heading;
  click a card to open its session.
- Drag opacity: floating 0.5, placeholder 0.25.
- Columns are automatic; the view stores no card placement. With the optional
  device-local Pi Kanban agent, running Pi sessions go to In progress, idle
  sessions whose last assistant reply reports completed work go to Finished,
  and all others (including waiting for approval, confirmation or input) go to
  Todo / Pending. Missing classifications fall back to live chat activity if
  known, otherwise Todo / Pending. Manual card placement remains prototype-only;
  device order is shared with Devices.
  **Status rules superseded** by [spec 66 fleet kanban truth](66-fleet-kanban-truth.md):
  the device gateway resolves a three-value enum (lease-backed `running`,
  fingerprint-backed stored `todo`/`done`), live chat watching no longer moves
  cards, and manual placement becomes a first-class device-local write with
  the In-progress column read-only.
- Shipped board headings use localized dictionary entries: `Todo / Pending`
  and `In progress` in English, `待处理` and `进行中` in Chinese. Headings and
  accessible column labels use the same translations. Card badges reflect the
  board status; session lists and chat titles retain runtime status labels.
  Todo / Pending uses the primary text token (white in dark appearance, dark in
  light appearance for contrast); In progress uses semantic warning yellow,
  shared by running session labels, card tags and the running spinner.
  Completed is green. Text remains visible so color is not the only cue.
- Shipped swimlanes read the authorized device registry and query each online
  runtime with its explicit `X-Runtime-Id`; do not merge session identities across
  runtimes. Offline devices retain their named lane with an offline hint; an
  individual read failure shows retry in that lane without hiding healthy lanes.
  Do not display count markers in status headings or device groups. Device rows
  can collapse locally; collapsed rows show only their device heading and status.
  The three localized status headings appear once in one sticky top header; no
  device row repeats them, including collapsed rows. Wide lanes align beneath
  these columns. Narrow panes retain three compact columns below the same header
  with the device heading above its row; card status labels remain accessible.
- Opening a card binds its owning runtime to the initiating leaf only. Other
  leaves, including their sessions and navigation histories, remain unchanged.
  Read-only board aggregation never changes any leaf's runtime.
- At pane widths up to 520px, the device rail becomes a row heading; three status
  cells stay aligned with the single sticky header, with wrapping card text. Wide
  panes retain a left device rail. Only natural dividers are used.

### Shared device order

- Kanban and Devices consume one workspace-level order store. Persist `{ ids: string[] }`
  at owner-authenticated `GET/PUT /api/fleet/devices-order` in the existing
  `fleet_device_order` SQLite table. This preference is shared across the key's
  workspaces. See [Fleet storage](02-storage-db-schema.md#fleet-storage-and-inventory)
  for migration and ownership.
  All views and panes update together; reload retains the saved order. This also
  orders the managed Hub lane. It never changes the gateway's default device.
- Apply saved IDs only to the current authorized registry; ignore removed or
  unknown IDs, deduplicate, and append new devices in registry order. Never change
  device ownership, registration timestamps, or sessions when reordering.
- Both views expose the same small drag handle, independent of rename/collapse
  and session actions. Mouse drag and touch/pen pointer capture insert before or
  after a target row; unrelated/external drags and cancelled gestures do nothing.
- Handles are keyboard-focusable. Up/Down moves one position; Home/End moves to
  the first/last position. Preserve focus, provide localized instructions and a
  live position announcement. Handles are disabled until order loads. Failed
  reads never overwrite saved order; failed writes keep the local order with a
  localized retry action. Writes are serialized so older saves cannot win.

### 2. Devices

- Shipped: the workspace entry point. With no bound runtime and no restored
  session leaves, the workspace
  renders Devices full-bleed; the stored tree remains untouched. Reserve the
  body for devices, not setup forms or session counts. The sole primary action
  is **+ Connect**, opening a small, viewport-centered dialog, never an inline
  settings panel clipped to a narrow pane.
- The dialog has one short instruction, one copyable Hub-hosted installer
  command and a close control. A compact macOS / Linux versus Windows switch
  selects Bash or PowerShell; switching clears the previous copy confirmation.
  There is no Hub URL field, tunnel setup or operator checklist. Opening or
  copying the command does not imply a connected device. Native modal behavior
  handles Escape, focus containment and return to the + Connect button;
  clipboard failure retains a selectable command with a manual-copy hint. See
  [spec 61](61-hub-device-gateway.md#installation-and-uninstallation) for installer behavior.
- An online device whose Gateway revision differs from the Hub's served
  revision shows a small inline `gateway update available` marker on its card
  (warning glyph plus bilingual label); the marker signals a layout mismatch,
  not a newer release — the device's layout can even be ahead of this Hub's.
  Offline devices and up-to-date
  gateways show nothing. Clicking it reuses the same dialog component in an
  upgrade variant: the same platform switch and copy flow present a short
  instruction and the platform's Gateway-only update command instead of the
  installer: `hub-fleet-gateway upgrade --origin` on macOS/Linux, and re-running
  `connect.ps1` on Windows, which has no `hub-fleet-gateway` command. The dialog opens viewport-centered above the
  board (never clipped to the card) and returns focus to the marker; split
  panes and the Hub chrome must stay visible behind its backdrop.
- Prototype-only (the mock's Settings pane): device list with name, URL, online
  state, last seen and kind; connect, disconnect and rename; the color theme
  selector.
- Mobile-first: stacked cards, not a wide table.

### 3. Session list

- Left rail: device selector (single device or all).
- Rows: title, status, tags; tags include favorite and named groups; filter by
  tag. Fleet displays the title from Pi; use Pi’s native `/name` command to change it.
- Each session row has a separate Delete action; it must not open the chat.
  A compact shared DoubleConfirmDialog anchored to Delete names the session in the confirmation title (`Delete session: "<name>"?`); its width and spacing stay small even on narrow screens.
  It contains one confirmation button; outside click or Escape dismisses it
  without deleting. Pending deletion disables dismissal and repeat submits.
  API failures stay in the dialog for retry. Success removes the session from Sessions and Kanban, clears
  every pane referring to it back to Sessions (without changing split geometry),
  discards those chat drafts and stops their watches in the current workspace.
  Deletion uses the [Pi Gateway session API](62-hub-fleet-gateway-api-protocol.md#session-操作);
  deletion can be permanent when system Trash is unavailable.
- Narrow session panes keep device headings, session titles, status and Delete inside the pane; long headings and titles truncate without widening it. Rows remain usable and scroll vertically, including around 100–240px.
- Mobile: device selector collapses to a top dropdown; tag filter to a drawer.

### 4. Chat — rich mode

- The history layout uses a workspace-specific class, never the shared
  `.chat-content` message-body class. Transcript bodies retain intrinsic height;
  paragraphs, code and consecutive messages cannot collapse or overlap. History
  scrolls locally while the composer remains within the pane, including narrow
  and short panes. Rich and TUI retain one shared command interaction owner.
- Codex-desktop-like: markdown (code blocks with copy, tables, lists) and
  mermaid diagrams rendered inline.
- `/` command palette (model, think, device, new, compact, status, export…).
- Status light driven by pi RPC state (`isStreaming`, `agent_settled`).
- Workspace rich chat uses square-cornered bubbles. The user bubble border uses
  the active accent, and its background mixes 12% of that accent into the same
  themed panel surface used (untinted) by the assistant. One formula applies to
  every accent in light and dark appearance, including queued user bubbles.
  Below 900px of pane width, user bubbles align right and assistant bubbles
  align left. At 900px and above, both align left in chronological order.
  Pending user bubbles use the same edge and width cap as delivered user
  bubbles; the queue group does not indent them. Cap bubble width so long
  replies remain readable. Base the breakpoint on the pane, not the browser viewport. Hide
  visible role labels without removing their accessible text; retain streaming
  status. Do not add avatars or change the TUI or shared Agent page transcript
  appearance.
- Rich chat shows Pi thinking and tool activity in chronological, collapsible
  sections. Active sections open as updates arrive; each output has a bounded,
  scrollable preview rather than expanding the conversation indefinitely. Finished
  sections remain available to reopen. Gateway snapshots carry bounded thinking,
  tool calls, and tool output, including partial tool updates when Pi emits them.
- While the session is streaming, messages typed into the running Pi but not yet
  delivered — visible to the chat snapshot as the `queued` steering and follow-up
  lists — render in the transcript as pending user bubbles, with a short muted
  queue label below each bubble, aligned to the same edge. The label does not
  overlay the message body or use a badge background, border, or status dot.
  Pending bubbles disappear once Pi consumes them and the real user message appears.
  TUI mode shows the same pending lines in terminal style.
- The Rich Chat composer has a single-line session status bar directly above
  the input, separate from each message’s status. On narrow panes prioritize
  the current activity and elapsed time, then the model and reasoning level,
  over usage figures and secondary status notes. Token and context usage is
  shown inline to the left of the model, with a small gap. TUI mode does not
  render this bar.

### 5. Chat — TUI mode

- Terminal-styled detail view: monospace, ANSI-style coloring, shows the raw
  pipeline: tool calls with exit codes and durations, thinking token counts,
  raw `get_state` JSON, model switches, compaction events.
- Same session data as rich mode, different renderer. A per-session preference
  chooses the default renderer. The renderer switch is presentation-only and is
  outside leaf navigation history.

### 6. Split shell (Ghostty-like)

- The whole workspace is a recursive binary tree: split nodes carry a
  direction (`h`/`v`) and a ratio; leaves are panes. A pane renders exactly
  one React view component (legacy standalone HTML mocks remain for comparison).
- Drag dividers to resize; per-pane header: view-type dropdown, split
  horizontal/vertical, close.
- A split preserves the existing leaf and opens a fresh Devices leaf. Any view
  type is reachable from any pane via the dropdown.
- Clicking a kanban card opens that session in the currently focused pane.
- Each named workspace tree is persisted server-side with guarded transactions
  so the workspace reopens as left; see Named Fleet workspaces.
- Responsive mode depends on the measured workspace width:
  below 700px, show a single-pane switcher with bottom tabs; at 700px or above,
  retain desktop splits. Pane count, tree depth, pane dimensions and browser
  height never change the mode or block another split.

## Ghostty-style rearrangement

Directional rearrangement follows Ghostty's hover drag handles and split drop
zones. The responsive bottom tab strip is specific to this web workspace:

- Each pane header has a `···` grip, visible on hover. Dragging it onto another
  pane moves the existing pane to the target's top, bottom, left or right.
  Like Ghostty, normalized distance to the nearest edge selects one of four
  triangular hit regions (ties prefer left, right, top, bottom in that order).
  Highlight the corresponding half of the target throughout drag hover before drop with a plain translucent fill; there is no
  center swap zone. Remove the source, collapse its old parent, then insert a
  50/50 split at the destination, atomically. Focus follows the moved pane.
- Self, unknown, external and cancelled drops do not mutate the tree. Clear
  previews on leave/end/drop. Cross-window/tab tear-out is out of scope.
- Only the single-pane fallback exposes a bottom, always-visible tab strip
  when there are multiple panes. Tabs select the visible pane and scroll locally
  when numerous; no hover or extra tap is needed. The strip occupies a footer
  outside the pane root, whose available height shrinks accordingly. Respect the bottom safe area.
  A desktop viewport has no global selector or hover bar, even with many splits.
- The workspace is a single React app (`mock/workspace/`, Vite); panes render
  view components directly — no iframes — so splitting, moving and tab
  switches never lose view state. Layout APIs are proxied to the mock server.

### Reference implementation

The [Ghostty macOS split view](https://github.com/ghostty-org/ghostty/blob/main/macos/Sources/Features/Splits/TerminalSplitTreeView.swift)
owns the four directional regions and half-pane preview. Its
[controller](https://github.com/ghostty-org/ghostty/blob/main/macos/Sources/Features/Terminal/BaseTerminalController.swift)
removes then inserts the same surface; creation has no viewport-size gate. Its
[divider view](https://github.com/ghostty-org/ghostty/blob/main/macos/Sources/Features/Splits/SplitView.swift)
keeps a 10pt resize floor. This web prototype uses only its browser-width breakpoint and a per-split
15–85% ratio guard, not recursive pane-size floors or terminal-cell dimensions.

### Divider and mobile tab ordering

Divider thickness and layout gap are fixed at 1px; the temporary preview slider
is removed. Geometry and resize pointer math share this value; gap size does not affect
the responsive breakpoint.

In the bottom fallback strip, hold a tab for 350ms to begin reordering. Normal
tap selects; movement over 8px before activation cancels the hold and permits
native horizontal scrolling. Active dragging shows the source and insertion
marker, prevents native touch panning/context menus, and scrolls near either edge.
Release inside the strip commits one insertion before/after the target midpoint.
Release outside, pointer cancellation, lost capture, Escape or unmount cancels.
A long press must not generate an accidental tab selection on release.

Tab reorder permutes existing leaf identities into the tree's existing leaf
slots. Split directions, ratios and active pane identity stay unchanged; desktop
positions reflect the new order. One update uses the existing layout API, with
no new schema or separate ordering store. Drafts/history survive, and saved
view/session ordering survives reload. Mouse hold uses the same gesture.

## Prototype regression contract

- Pane instances remain mounted when splitting, closing siblings, moving, or
  crossing the browser-width breakpoint. Existing drafts, history, filters, and
  scroll positions survive; new panes copy context, not transient input.
- Each pane fills its assigned rectangle. H creates a left/right pair, V a
  top/bottom pair, initially 50/50. Buttons are enabled regardless of viewport
  size, including fallback mode; the new pane starts as a fresh Devices leaf.
  The source stays selected. There is no recursive minimum pane width/height.
  Geometry follows stored ratios without growing ancestors to fit descendants;
  resizing retains only the per-split 15–85% ratio guard.
  Dividers are highlighted at rest, brighten on hover/drag, and support pointer
  cancellation and keyboard resizing. Repeated splits must survive reload;
  normalization must not silently discard branches beyond eight levels.
- Rich/TUI headers and composers never shrink out of their pane. Message logs
  own overflow when there is sufficient room for fixed controls. Arbitrarily
  small splits may clip content but must not force a mode switch. Browser acceptance
  uses a fresh, non-emulated tab, not a test viewport taller than the real window.
- The final pane cannot be closed. Clicking pane content or a mobile tab updates
  focus; opening a session uses that live focus, never a removed pane reference.
- Layout writes are debounced and serialized. Failed loads show retry without
  replacing stored data; failed writes remain visible and can be retried. Returning
  to the last saved value while a different value is in flight must still save the
  newer value. While changes are pending, the browser is asked to warn on unload;
  browsers may suppress this warning, so it is not a guaranteed offline save.
- Kanban normalization preserves device order, removes duplicate/unknown cards,
  and fills missing sessions by status. Drops cannot move sessions across
  devices; displayed counts reflect placement, not original session status.
- Views respond to their pane width, not only viewport width. At 300px, controls
  wrap or collapse and content scrolls locally without enlarging the shell.
- Markdown is sanitized before insertion; Mermaid uses strict security mode.

## Leaf pane navigation history

Each leaf pane owns an independent navigation history for its entire lifetime,
starting when that leaf is created and ending when it closes. Every view or
selected-session change in that leaf is a navigation entry, including Devices,
Sessions, Kanban and Chat; Back and Forward are available in all views. Rich and
TUI are render modes for the same Chat location, so switching between them does
not add an entry, clear the forward branch, or participate as a separate
destination; navigating away may record the currently selected renderer as the
Chat destination. Back/Forward restore that leaf's view, session and owning runtime without
recording a new entry; navigating after Back clears its forward branch. A newly created leaf
starts with an empty history even if another leaf already has history. Splitting
wraps the existing leaf in a parent container and creates a second leaf: it does
not navigate the existing leaf, alter its history, or copy that history into the
new leaf. Resize, move, reorder, focus and closing a sibling likewise do not add
entries. Closing a leaf discards
only that leaf's history. Each leaf's current
view, session, runtime and both history branches are part of the saved layout
and synchronize through the existing owner-scoped workspace endpoint, surviving
reload. Workspace documents are limited to 4 MiB; a failed save is surfaced
without truncating history or replacing the last saved layout. If saving the shell
layout exceeds this limit, the visible retryable error explains that the layout is
too large and asks the user to reduce the number of panes or their navigation
history. Other failures retain their actual error; devices-order failures do not
show pane-specific advice. Legacy layouts
without runtime or history remain readable. An unknown runtime uses the gateway
default route, never a browser-local selection. Once the default device is known,
the client binds current and historical legacy sessions to that device without
adding navigation entries; the original device cannot be recovered from old data.
If no default is available, the unknown runtime remains unbound.
The identity of a session is the pair (runtime, session ID); requests, streams,
metadata and deletion must not collide across devices, including identical IDs.
Opening or creating a session on another device must not clear, rebind, unmount,
or otherwise affect any other leaf. A leaf that adopts a newly created session
binds the runtime that created it into the leaf, and every pane read of session
title, status, and model resolves that session through the leaf's runtime with
the same default-route fallback every writer uses, so a header follows later
renames instead of being stranded on a mismatched key. Active offline sessions remain bound to their
own device and report request errors rather than silently switching devices. A confirmed
missing session remains in navigation history and displays a localized not-found message;
device-not-found, offline and other errors are not reported as deleted sessions.

When the compact footer is present, its active tab identifies the sole visible
leaf and no focus frame is painted. Chat and TUI tabs show their view and the
resolved session title, with an ellipsis and a bounded width for long titles.
The combined identity billboard has a bounded pointer-following hint; hints for
controls in the narrow-header overflow panel must escape its clipping boundary.

## Named Fleet workspaces

Fleet has owner-scoped named workspaces, each identified by an immutable UUID.
`/app/fleet?workspace=<uuid>` selects one; `/app/fleet` selects the owner's
default and replaces the URL with its UUID. The first access with a legacy shell atomically creates one default workspace, migrating that document and preserving it without altering devices or sessions. Concurrent migration creates only one; after migration the legacy shell row is consumed so later deletes do not recreate it. Otherwise Fleet starts with the explicit empty-workspace state.
Old shell writes and transactions are rejected after migration; old clients must
not overwrite or diverge from the migrated document. The legacy device order is
shared by all workspaces and is not migrated into a workspace.

Create and duplicate produce a UUID and a name chosen randomly from an embedded
typhoon-name list, avoiding existing names; if exhausted, use a numeric suffix.
Names are persisted, editable via the shared RenameField, trimmed and
non-empty, at most 160 characters, and unique per owner without case sensitivity.
The server enforces uniqueness atomically for both creation and rename. A failed
rename preserves the old name and displays a retryable error. Duplicating copies
only the saved layout, not sessions, devices, files, or transient drafts.

Workspace tab order is owner scoped and persisted as integer positions next to the
workspace record. A drag recomputes positions for the affected owner inside one
transaction; it changes only ordering metadata, never workspace layout or sessions.
Creation appends the next index. The API accepts the moved workspace and the target
half (`POST /workspaces/:id/reorder`). The frontend stages the new strip immediately,
the server broadcasts the authoritative `fleet-list` update, and a failed request
reverts the originating strip to the last authoritative order with retryable
feedback. Tab drags accept either half of the target, ignore
self/unknown/external drops and cancelled gestures, and clear drop previews.

Each workspace has its own layout, history, transaction sequence and events;
multiple windows on the same UUID synchronize, different UUIDs remain independent.
An unknown, deleted or unauthorized UUID must show an explicit unavailable state,
never silently create or overwrite a workspace. Deleting requires the shared anchored DoubleConfirmDialog,
never deletes sessions or devices; deleting the last workspace leaves the explicit empty state, from which the first workspace can be created. If the default is deleted and another workspace remains, that workspace becomes default atomically.
Switching, deleting or navigating away must not silently discard pending layout
edits; warn and allow cancellation. Remote deletion must stop layout writes and
show an unavailable state. Shared session data remains authoritative across all
workspaces; drafts and scroll positions are browser-local and not guaranteed to
survive reload. Workspace cleanup follows API-key deletion and trusted-LAN uses
the existing shared sentinel ownership boundary.
Workspace management mutations do not add a separate busy lock. Create stages a
temporary tab; rename and delete stage the affected record; reorder stages the
new strip. While a mutation is in flight, staged state is visible on top of the
last authoritative list. Authoritative updates arrive through the normal list
synchronization path and retire matching staged mutations. A failed request
removes only its staged mutation, restores the affected selection, and shows
retryable feedback without discarding later staged mutations.
Deleting the active workspace stages selection of the workspace that follows it
at the removed position, falling back to its left neighbor; a failed delete
restores the original selection.

## Pane-tree API target

CURRENT: Every pane-tree request identifies a Fleet workspace by ID. The pane tree owns the split structure and its layout properties. Replace the current `shell` endpoints with:

- `GET /api/fleet/workspaces/:id/pane-tree`: read the current tree.
- Subscribe to layout and workspace-list invalidations over the [Fleet browser transport](62-hub-fleet-gateway-api-protocol.md#fleet-browser-transport). The older SSE endpoints remain for compatibility.
- `POST /api/fleet/workspaces/:id/pane-tree/transactions`: submit guarded tree changes.

A committed change sends an invalidation notification, not a tree or operation payload. Clients fetch the current tree after notifications and after subscription or reconnection. Pi session events use separate logical topics on the same connection. Remove the old no-workspace-ID shell read, write, event, and transaction endpoints; device order remains separate. The existing legacy-data migration remains; whether to retain it long-term is undecided.

## Transactional layout synchronization

Each named workspace shell layout and its leaf histories synchronize using owner- and workspace-scoped atomic
field-change transactions. Every transaction has guarded before/after values and
an ordered, idempotent client sequence. Non-conflicting changes can both commit;
when edits conflict, the first committed transaction remains on the server and
the other client keeps its unsaved local changes with a visible conflict notice.
The user can explicitly discard those changes and reload, or retry; neither side
is silently overwritten. A 4 MiB bound applies to the resulting document.

Committed changes notify connected clients. Clients refresh on subscription and
reconnection, defer remote snapshots while local work is pending, and warn when
leaving with unsaved work. A reconnecting layout remains covered until a fresh
authoritative read completes; reads invalidated by a newer notification are
repeated before lifting the cover. Failed reads expose the existing retry action.
Stable stored node IDs preserve leaf identity across synchronization; legacy documents without IDs remain readable and are upgraded.
After transactional use starts, legacy whole-shell writes are rejected so an
older client cannot silently overwrite transactions. Device order is unaffected.
The server retains client sequence markers for idempotence and deletes them with
the owner's data. Abrupt shutdown or browser-suppressed unload warnings cannot be
claimed as guaranteed persistence of unacknowledged local work.

## Pi reply notifications

- Fleet uses the live reply-completed event defined in [the Gateway protocol](62-hub-fleet-gateway-api-protocol.md#reply-completion). Match by device and session against chat panes in workspaces opened in this Fleet visit. This includes rich and native TUI panes and workspaces switched away from; unopened layouts are not loaded just for notifications. One event sounds at most once per tab even if the session appears in several panes.
- Briefly pulse the source panes' borders and a `!` button to the left of each affected workspace name (two gentle pulses in 2.4 seconds). The border then disappears; the `!` stays static until acknowledged. Clicking it clears the workspace without switching or renaming it. Interacting with a source pane clears its own unread reply; switching to the workspace alone does not acknowledge it. Removed workspaces and panes no longer bound to the reply are not marked. Attention is local, not persisted, and ends when leaving Fleet or changing keys. Reduced-motion users see a temporary steady border and a static `!`.
- The shared browser cue is a short, soft synthesized chime, with closely spaced sounds coalesced. The browser must first allow audio after a user gesture; blocked sounds are skipped, never queued for later. Audio failure does not block visual feedback. Storybook **App / Reply notification sound** provides a manual audition with two real Fleet chat panes and a mocked completion in the right pane.

## Fleet loading and reconnection indicators

- A loading or reconnecting Chat or Pi Terminal pane keeps its content mounted
  and shows a small spinner centered over its body. The pane mask is translucent
  with a light, static backdrop blur where supported. The spinner has no frame
  or special cursor. Hover or keyboard focus on it reveals a short status hint;
  no status row takes up layout space.
- Workspace loading and live layout reconnection use a centered canvas overlay.
  If the shared Fleet connection drops, show one page-level reconnect indicator
  instead of separate pane and layout indicators. Dim the entire Fleet surface,
  including the workspace tabs, without blurring it. Dismiss open Fleet menus
  and dialogs and block pointer and keyboard operations until the connection is
  ready. The surrounding app navigation remains available.
- Keep actionable failures (such as retrying or discarding a layout edit or
  checking a command with an unknown outcome) separate from loading indicators.

## Shared pane title chrome

- Each pane has a select-only view picker with its identifying icon and keyboard
  navigation. Keep it visible at 241px and below whenever the header can fit it;
  the menu is portaled and clamped to the viewport, with an icon for each
  option. Arrow/Home/End, Enter/Space, Escape, outside click and Tab retain their
  keyboard and dismissal behavior; Chat is disabled without a session. The
  picker and its options have no tooltip; other controls retain their hints.
- Leaf navigation history actions follow the picker. The model, thinking level and session
  title form one read-only billboard that fills the remaining header space. The
  model and thinking level come from the session snapshot and survive refreshes
  of the session list. One chat pane subscribes to its session's change stream
  once, at the pane level shared by both renderers; the billboard and both
  dialog surfaces read that single snapshot, so a session change published
  while the native terminal owns the pane (rename, model or status change
  inside the terminal) reaches them without waiting for a mode switch or a
  session-list refresh. Only the terminal's own output byte stream is
  mode-specific. If the model is known but the thinking level is unknown,
  show `-` in the thinking slot. The full text remains accessible and available
  as a hint. Only overflowing text
  moves, at a slow constant speed, pausing five seconds at both ends; honor
  reduced-motion preferences.
- When space is insufficient, retired controls appear in their original header
  order in a temporary overflow panel. Hover or keyboard focus reveals it, and a
  touch-accessible overflow button also opens it. Hidden view, history, state,
  filter, mode and split controls remain usable there. Opening the portaled view
  picker keeps the panel open when the pointer leaves it and while an option is
  chosen; clicking outside both surfaces or pressing Escape dismisses them.
  Never overlap visible controls; prioritize the view picker over supplementary
  actions.
- The header adapts to the actual pane width. Content in narrow session panes
  wraps or truncates without horizontal overflow. Keep Close usable even at
  exceptionally small widths.
- Standalone Devices without pane switching keeps a plain icon/title heading,
  not a redundant framed pill. View icons are neutral identifiers, not runtime
  health indicators. Close retains highest priority at extremely small sizes.
- Panes have no permanent outer border or outline, whether single or split.
  The existing shared dividers establish boundaries; do not add a second gray
  perimeter. The pane surface explicitly resets border and outline to zero/none.
  Single panes remain unframed after pointer or keyboard focus.
- The focused pane uses a single 1px outer outline, outside its content and
  over the shared divider, never an inset frame beside a second grey line. A
  1px canvas gutter keeps the outline visible at workspace edges. The overlay
  passes pointer events through so dividers remain draggable.
  Render the focus outline only when the workspace tree contains multiple
  panes, including compact tabbed layouts. A single-pane tree has no focus
  outline before or after content/header clicks or keyboard focus. Splitting
  restores the outline; closing back to one pane removes it immediately without
  changing active-pane tracking, control focus rings or pane geometry.
  Storybook also embeds the same in-memory fixture in the production Hub Layout
  and FleetPage so sidebar/topbar rules, shared divider color, unframed single
  panes and split focus overlays can be compared in the real page template.
  This preview never forwards fixture requests to a Hub or changes production data.
- Divider drag targets extend 2px into each adjacent pane (5px total for a
  normal 1px divider), horizontally or vertically as appropriate. Only the
  transparent hit area expands: layout and stroke width stay unchanged. Resting
  dividers use the Hub shared `--border` token (the same as sidebar/topbar rules),
  while hover anywhere in the expanded target, drag and keyboard focus use the
  accent color. The full hit area uses `col-resize` for a vertical divider and
  `row-resize` for a horizontal divider. Releasing or canceling a drag clears
  its highlight; focusing a nested pane accents only that pane’s perimeter,
  not the rest of a shared divider. Pointer capture and keyboard resizing
  retain their behavior.
- Sessions is mobile-first: narrow rows are full-width, keyboard-operable cards
  with a two-line title above wrapping status/time metadata. Session titles stay
  left-aligned at every pane width and height, independently of device-card
  alignment. No empty grid
  columns, fixed time widths or character-per-line title squeezing. Wide panes
  may place metadata beside the title. Very narrow panes keep each card inside
  its bounds and allow metadata to wrap without horizontal overflow.
- The Sessions filter moves to pane chrome, retaining pane-local state across
  view changes. Narrow panes expose a search button and reserve a row below
  the header while its field is open, rather than covering the first session.
  Picker/filter visibility follows the shared header priority above; hiding an
  open filter removes its reserved row until it becomes visible again.
- Chat cannot be selected without a session in that pane: disable its selector
  option and reject programmatic view changes. Opening a real session from
  Sessions or Kanban selects it and enters Chat. Returning to another view keeps
  that selection, allowing the user to return to Chat. Persisted Chat panes
  without a session reopen as Sessions instead of an empty Chat.

## View switching & reachability

- Every pane header exposes all view types — no dead ends.
- Session list rows and kanban cards both open sessions (rich or TUI per
  session preference) in the focused pane.
- Legacy standalone HTML pages remain at the mock server on port 8377 for
  comparison. The React prototype entry is `/` on port 5175; production deep
  links are not implemented by this local prototype.

## Data

```json
{ "root": { "type": "split", "dir": "h", "ratio": 0.3,
    "a": { "type": "pane", "view": "sessions", "session": null, "runtime": null,
      "history": { "past": [], "future": [] } },
    "b": { "type": "pane", "view": "rich", "session": "s1", "runtime": "device-id",
      "history": { "past": [{ "view": "sessions", "session": null, "runtime": null }], "future": [] } } } }
```

- Persisted per user server-side; normalized on read (self-healing like the
  kanban layout).
- Session tags: `{ sessions: { "<id>": { "tags": ["fav", "infra"] } } }` —
  extended into the harness store later.

## Open questions

- TUI mode data source: render from pi RPC events (richer) vs gateway session
  detail (simpler).
- Production wiring of the mock chat commands and device controls remains outside
  this prototype; the local UI must not imply they operate real runtimes.

## Tiny-pane priority and local layout gallery

The shell owns viewport mode and pane rectangles; it must not switch mode or
block splits because a child runs out of room. Each pane owns its header and
clips its descendants. The priority under compression is:

```text
Pane rectangle
  1. Close (×) stays inside the top-right corner, before every other control
  2. Chat composer uses the remaining height before titles, metadata or history
  3. Secondary controls collapse; content scrolls inside its own view
```

- Pane headers follow the visibility priorities in Shared pane title chrome
  above. At less than a full control's dimensions, Close occupies the available
  header bounds; no off-pane hit target.
- Chat has no separate session title pill or content title bar; selected session
  details belong to the shared picker accessible label above. The transcript starts at the
  top. Below 100px, trim composer padding. If even the close target plus
  a full input cannot fit, keep close first and fit the input into the
  remainder, without forcing a mode switch.
- Sessions owns its filter toolbar and a separately scrolling list; narrow rows
  wrap without a 120px title floor. Short panes hide inline filters, leaving the
  filter drawer available. Drawer content scrolls below its own close control.
- Wide Kanban owns both-axis scrolling of its board canvas; narrow behavior is
  defined in Mobile-first board below. Neither may expand the pane or displace
  its close control.
- The pane's own actions (mode toggle, split halves, close) group at its right
  edge, so the header reads as one family rather than two. Close stays at the
  pane's edge whatever the width.
- Prototype-only: Settings cards wrap actions and long names. Its dialog is
  bounded to the view, never the browser; its close control stays above a
  scrolling form. Name and URL inputs precede optional setup instructions.
- The local `/__layouts` gallery renders the same `Pane` and view components at
  desktop, mobile, narrow, tiny, short and close-only sizes. Preview controls are
  interactive. The prototype's Settings and the Sessions view include overlay
  triggers. Filters let the
  user compare one view or one size. Preview stores are in-memory fixtures and
  must make no layout API writes or change the main workspace layout. This is a
  lightweight Storybook-style gallery, not a second mock implementation.

### Current Storybook catalog

Storybook on port 6006 has the core stories below, all importing the shipped
`web/app/src/fleet` components and actual app styles:

- `App/Fleet/Workspace/Playground`: real App with view, width, height, session
  count, device count and appearance controls. Seed existing sessions, mixed
  states and a readable chat so opening this story needs no setup clicks.
- `App/Fleet/Workspace/Shell Layout`: the split shell with its saved tree.
- `App/Fleet/Devices/Playground`: focused DeviceCard editing and status review.
  Its width control replaces the duplicate Narrow story; retain the existing URL.
- `App/Fleet/Devices/Session Flow`: real App, device → new session → Chat,
  using the same fixture boundary as the Workspace Playground.
- `App/Fleet/Chat/Model Picker/Long Model List`: command picker opened on entry so
  the long model list state is immediately visible.
- `App/Fleet/Chat/Command Menus`: live slash suggestions and model picker
  previews in both Rich and TUI modes, with screenshot baselines.
- `App/Fleet/Chat/Message Types/Pi Image Preview`: opens one seeded Pi session
  in Rich Chat with a loaded `read` tool image. The mock Gateway serves an
  opaque, solid-color test PNG so the screenshot verifies image layout and
  loading without depending on image resampling. Use the real pane header
  switch to see the same session in native TUI and back. TUI replays mock
  terminal output rather than rendering the Rich Chat image card.
- `App/Fleet/Workspace/Actions`: the linked tab-strip lifecycle over the real
  pane tree — selection, in-place rename, duplication, creation, anchored
  delete confirmation, empty state and first creation in one shared state model.

The strip is a tab row, not a toolbar: a label selects (and, when selected,
opens the in-place rename), the selected box duplicates and closes itself, and
the trailing plus appends a blank workspace. There is no select element and no
separate rename button. The in-place field follows the device-name treatment:
same slot, same height, no reflow. Each story is one screenshot capture after
its prepared interaction; switch, rename commit and cancel behaviour stays in
the component and integration suites.

The acceptance suite under `src/acceptance/` adds `App/Fleet/Chat`,
`App/Fleet/Devices and Sessions`, `App/Fleet/Pane Header`, `App/Fleet/Layout`
and `App/Fleet/Pane Views`; each story is one numbered acceptance check with a
`play` function.

Remove prototype-only Split, Responsive, Integration and Themes story files.
The standalone `/__layouts` gallery and its referenced components remain legacy
prototype tools, not the source of truth for current UI acceptance. Do not delete
components still consumed by that app or any shipped business component.
Storybook must not import prototype global styles, ThemeProvider or rendering
components. Use the actual app appearance implementation without persisting theme
changes. Share one in-memory API fixture, reject unsupported requests without
network fallback, scope runtime/session mutations, close fixture streams and
restore fetch/runtime selection/appearance on unmount. Changing fixture controls
resets only that story's local data. No production requests or data are touched.

### Independent review dimensions

The legacy local gallery retains three review dimensions:

1. **Split**: use neutral, stateful pane blocks (not business views) to inspect
   left/right, top/bottom, nested, asymmetric, deep and mobile-tab arrangements.
   Reuse the production split workspace, including real dividers, directional
   moves, close/collapse, selection and tab reorder. Width/height are explicit
   fixture dimensions; compact mode is explicit, not inferred from pane sizes.
   Even when a pane becomes smaller than a divider, geometry must stay within its
   parent: clamp the divider's effective gap to that parent's available axis.
2. **Responsive**: render exactly one real view at an explicit size. Split actions
   are disabled here so they cannot change the dimension under inspection. Keep
   view/content/overlay interactions active. Compare every view at each size,
   independent of topology or viewport mode.
3. **Integration**: one mixed-view workspace fixture with the same production
   split renderer and view providers. Changing its simulated viewport exercises
   the browser-width breakpoint and basic session opening, without multiplying
   view × size × topology combinations or touching stored layouts.

`/__layouts` exposes these historical dimensions; their retired Storybook paths
are no longer current acceptance entry points.
Review each split fixture and each responsive frame, recording visible controls,
composer bounds, local scrolling and bounded overlays in `LAYOUT_REVIEW.md`.
That report distinguishes measured browser checks from physical-device testing.

### Directional creation and compact chat controls

- `splitPane(tree, targetId, edge)` accepts `left`, `right`, `top`, `bottom`.
  The new leaf starts in Devices and occupies that half; the original
  leaf keeps its identity, selection, draft and history. Invalid edges/targets
  are no-ops. Persisted split directions remain `h`/`v`; there is no size gate.
- Pane chrome pairs the four directional actions in two outlined split icons,
  with the corresponding half shaded on hover or keyboard focus and each action
  retaining its own tooltip and accessible name. Each target covers its full
  half of the paired control; the outline and divider are decorative. At browser
  zoom, the divider matches the weight of the outline and meets it without
  extending past it. Tooltips anchor to the pair rather than following the
  pointer. Existing close-first collapse applies.
- Chat has one view-selector entry and one mode icon in pane chrome. The icon
  names its destination (Rich or TUI); renderer headers contain no duplicate
  mode buttons. It remains usable in short panes; width-based visibility follows
  the shared header priority above. Switching modes retains the draft and session model.
  After a mode switch the visible renderer owns keyboard focus: Rich mode moves
  it to the composer input (so what the user types next reaches the draft, never
  a pane-chrome button and never the abandoned terminal), while TUI mode keeps
  the native terminal focused. Focus leaves the composer only for an explicit
  pointer or keyboard action elsewhere, as with any input.
- Both chat renderers use one composer interaction owner: draft changes, IME-safe
  Enter/Shift+Enter, slash filtering, arrow selection, Escape and command execution.
  Suggestions replace/cover only the history region, bounded above the input and
  below pane chrome. Short panes show a scrolling command list; narrow panes hide
  descriptions. Keyboard selection scrolls locally, never the surrounding page.
  Secondary command pickers likewise stay above the composer, cap their height at
  300px and the available history space, and scroll locally with wheel or keyboard.
  Rich Chat shows `Working` from the active Pi session snapshot, regardless
  of whether the turn started in Chat or the native TUI. `Working` alone does
  not put the composer into its read-only `Waiting` state. Delivery and queue
  display follow [Pi's input and queue rules](61-hub-device-gateway.md#hub-session-input-and-queue).
  Escape closes an open picker or slash completion first. Otherwise, Escape in
  the focused Rich Chat composer interrupts the same active Pi turn, even when
  the composer is read-only while waiting. It preserves the draft and does not
  act during IME composition. When idle, Escape still clears the draft.
  Native Pi Terminal Escape behavior is unchanged.
  Slash-command suggestions and secondary command pickers use square corners in
  both Rich and TUI modes.
- TUI uses a persistent terminal prompt beside a square multiline input on a
  neutral gray surface (`--panel-hi`), monospace text and a thin rule, not a rounded
  rich-chat field. Historical user input uses that same gray surface. User and
  assistant turns use prompt marks instead of visible role labels, retaining
  accessible role names and existing tool labels. Busy state
  changes the prompt without moving the input. Both modes use borderless,
  square textareas and only a straight horizontal divider above the composer,
  including focused fields and panes under 100px tall. Rich input has no inset
  rounded panel; user messages in the Rich history render on the current
  theme accent with on-accent text and border; TUI retains its shared gray
  user-input surface. Draft, keyboard
  interactions and locally scrolling history remain unchanged.
- All application selects reserve a padded trailing chevron with explicit arrow
  rendering; native platform arrow placement must not touch the outer edge.

Screenshot review uses browser-captured files, not an unverified assistant image
preview. A local capture review page must expose the actual captures at readable
scale with source story/size labels. Record DOM checks separately from pixel review;
never claim visual inspection when the image transport is not rendering images.

### Mobile-first board, retained devices and color themes

- Shipped Kanban layout, collapse and runtime-scoped opening are owned by
  [Kanban (swimlane)](#1-kanban-swimlane) above. The legacy prototype additionally
  supports same-device drag ordering; shipped cards remain status-derived.
- Prototype-only: Settings offers one connection-state action per known device: Disconnect while
  connected; Connect while disconnected. Disconnect keeps its identity, URL and
  configuration. There is no Remove action. Reconnecting updates that same entry,
  never appends a duplicate. These remain prototype-only local controls.
- Color theme is application-level UI preference, separate from layout APIs and
  device settings. Default is System; Light/Dark overrides are available in the
  prototype's Settings pane and persist locally when browser storage is available. System follows
  live OS changes. Storage failures fall back safely without blocking rendering.
- All views, overlays, inputs, status colors and galleries use semantic tokens
  with readable contrast in both themes. Shipped dividers use `--border` as
  specified in Shared pane title chrome; only the legacy gallery retains #666. Theme changes must not reset drafts, board state or pane topology.
- The current Storybook Playground switches Light/Dark using actual app tokens.
  The legacy local gallery retains only its prototype theme controls.

### Preview usability and capture freshness

- Comparison galleries wrap cases onto rows instead of hiding later cases in a
  horizontal strip. Exact pane dimensions remain unchanged; a single case may
  scroll locally when the browser is narrower than that fixture.
- Current Storybook playgrounds expose Controls; Session Flow uses the full
  canvas. Retired comparison stories are not kept as duplicate entry points.
- Captured images fit the review viewport without cropping; opening an image
  exposes its original resolution. Regeneration versions image URLs, and the
  review page can reload without retaining stale HTML or PNGs.

### Actual-app mock controls

- A loopback-only preview proxy runs the shipped app against in-memory sessions
  and pane layout. Its small top toolbar has a 0–100 session-count slider,
  initially 12. Zero exercises the empty state; mixed short/long titles and
  idle/running/completed states exercise narrow cards and list scrolling.
- Slider changes update the shared session list without reloading the app or
  resetting pane geometry, selected sessions or drafts. Session identities remain
  stable as the count changes. Existing mock chat details remain readable even
  when their session is outside the current list count.
- Mock controls and fixtures never ship with the app. Only mock count, layout
  and the documented fixture mutations are accepted; other API requests cannot reach the real backend. Installer
  examples remain explicitly unavailable, including both platform variants.

- The actual-app preview also offers a 0–20 **Mock devices** slider (initially
  3). It populates a development-only list of stable macOS/Linux/Windows devices
  with online/offline states. The empty state and narrow cards retain + Connect.
  Each preview device name is the rename trigger: hover/focus reveals an
  editable text treatment, and click/keyboard activation opens a same-size inline
  field without reflow or Save/Cancel controls. Enter or clicking outside saves
  automatically and immediately exits editing; Escape discards the edit. Failed
  saves retain the existing name and expose an error for retry. The title,
  platform, connection state and Disconnect share one row when space allows;
  narrow panes (below 440px) stack the left-aligned title above compact,
  right-aligned wrapped metadata/actions. Device names and their inline editors
  remain left-aligned at every width, including the 328px Playground preview.
  Wide panes retain their existing alignment; control sizes and status markers
  stay unchanged across the alignment change.
  There is no separate Rename text action.
  Disconnect sits immediately to the right of Online/Offline in the same compact
  metadata row (confirmed removal, not a retained offline toggle). The removal
  confirmation uses the [shared Modal](../../web/shared/DESIGN.md) so it covers the
  full app viewport rather than the initiating pane. The Disconnect button uses
  the semantic danger color at rest and on hover/focus without changing size or
  layout. Online and offline indicators share a fixed-size circular marker
  (filled online, outlined offline), independent of font glyph metrics. Failed writes
  leave the card intact with a retryable error. + Connect is the final list tile,
  using the same neutral surface and spacing as device cards, not a prominent
  colored button before the list. Sliders wrap onto rows on phones without
  covering the canvas. No mock registry
  request runs in production, and real devices are loaded from the owner-scoped registry.
- Confirmed deletes in this preview affect in-memory fixtures only. Removed IDs
  remain removed when counts grow or shrink; other real writes stay blocked.

### Fleet localization and connection empty state

- Fleet uses the Hub's existing LangProvider/useT and app dictionary, including
  pane titles/selectors/tooltips, mobile navigation, sessions/status/time, board,
  chat placeholders/commands, device actions and confirmations. Language changes
  update the current views without resetting layout, selection or drafts.
- Once Sessions is loaded with zero rows (including no filter matches), center
  its localized empty hint horizontally and vertically in the remaining scroll
  region below pane chrome/filter controls. Loading/errors are not empty states.
- With no listed devices, center one short localized empty hint and a compact
  + Connect action as a group in the available content area, in both embedded
  and standalone Devices. Empty containers must fill the available height, while
  populated card layout/scrolling and pane header dimensions stay unchanged.
  Do not show the unrelated runtime-connected footer. With
  devices, keep the neutral compact + Connect action at the end of the list.
  Populated Devices bodies and cards stretch across the full available pane
  width minus existing body padding, without a fixed maximum width. This applies
  to embedded and standalone views; + Connect remains compact and empty-state
  centering and narrow-card reflow remain unchanged.
- The connection dialog always provides platform-specific commands for the actual Hub-hosted launchers, not DEV-only examples. Its short copy
  explains running the command and entering the Hub API key in the terminal.

### Device inline editing and session entry

- The production DeviceCard is exposed in Storybook under Workspace/04 Devices,
  with the actual Hub global styles, not a copied prototype implementation.
- Editing replaces only the name text with a same-box input. It must not inherit
  global form panels/padding or change the name origin, metadata, or card bounds.
  Name text and its editor keep the same left origin at narrow widths; metadata
  and actions follow the narrow device alignment rule above.
  Enter/blur saves, Escape cancels; there are no Save/Cancel controls.
- Replace the ambiguous Use device action with + New session on each device.
  Clicking it immediately stages an ephemeral preparing chat placeholder in the
  initiating pane. The placeholder is not written to layout history and does
  not create or use a session id until the explicit-device create succeeds;
  success then opens the returned session with that runtime. While preparing,
  pane split/close/drag remain available, while view, history, mode, filter,
  composer and device session actions are disabled by pane-local state. Closing
  the pane cancels migration of a late successful response. Failure shows the
  server's reason as red text in the placeholder and performs no fallback;
  offline devices cannot create sessions. Sessions on other devices remain open.
