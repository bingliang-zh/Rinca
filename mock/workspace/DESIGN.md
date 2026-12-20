> Legacy standalone prototype design. Current Storybook renders the shipped
> app instead; its catalog and fixture contract are owned by
> `docs/spec/64-agent-workspace-views.md` (Current Storybook catalog).

# Workspace prototype architecture

Scope: the local React prototype only. Layout APIs are real local mock storage;
chat execution and device registration are simulations, not production runtimes.
Behavior is owned by [spec 64](../../docs/spec/64-agent-workspace-views.md).

## Ownership and interfaces

| Boundary | Owner / interface | Invariant |
| --- | --- | --- |
| Topology | `tree.js`: normalize, split, remove, move, reorderPanes, dropZone, arrange | Pure transformations; a surviving pane keeps its ID. |
| Workspace UI | `SplitWorkspace`: selected pane ID, local drag source and directional preview | Selection resolves to a live leaf; geometry never owns component lifetime. |
| Compact tabs | `MobileTabs`: pending hold, active source and insertion preview | Gesture preview never writes tree; commit calls `reorderPanes` once. |
| Pane UI | keyed `Pane` / cached view slots | Filters and scroll are pane-local. Chat draft belongs to pane + session, not renderer. |
| Mock session data | `ChatProvider`: session state + submit | Messages and running state are shared by session across rich/TUI and duplicate panes. |
| Board data | `KanbanProvider`: normalized board + move | One store across panes; session device identity is immutable. |
| Persistence | `useStoredLayout(url, decode, encode)` | Decode once per load; debounce local changes; serialize writes; surface failures. |

`arrange(tree, width, height)` returns flat `{ node, rect }` panes and divider
rectangles. It does not produce nested React parents. The same keyed sibling list
is rendered on desktop and mobile; compact mode changes visibility/rectangles only.
`App` observes browser resize events and compares `window.innerWidth` with 700px.
Neither tree geometry nor browser height participates in this decision.
`arrange` honors each stored split ratio without recursive minimum pane sizes. The active compact pane fills that remaining content
using percentage bounds. Close chrome has priority; composers fit the remaining height; logs own scrolling.
Cached non-chat views survive view switches. Both chat renderers consume one mock
session model and a shared per-pane draft; changing session resets that draft.

## Data flow

```text
GET layout -> HTTP status check -> normalize -> tree state
                                             |       |
                            pure arrange ----+       +-> strip -> debounce
                                  |                            -> write queue
                        keyed pane rectangles                   -> PUT layout
                                  |
              focus / split / close / move / resize actions -> pure tree update

Chat composer -> submit(session key, text) -> shared mock messages/running state
                                                  |                 |
                                             Rich renderer      TUI renderer
Pane-local draft -------------------------------> both composers

Board drop -> validate session/device/column -> shared board -> queued persistence
```

### Wire contract

- `GET /api/shell/layout`: `{ root: Node }` or `{}` on first use.
- `PUT /api/shell/layout`: the same object, success `204`.
- `Node = { type: 'pane', view, session: string|null }` or
  `{ type: 'split', dir: 'h'|'v', ratio: number, a: Node, b: Node }`.
- Ephemeral pane IDs are not persisted. Reload restores topology/context, not
  in-memory drafts, simulated session messages, filters, or scroll positions.
- `GET/PUT /api/kanban/layout`: `{ devices: [{id, collapsed}], cards: {todo,
  progress, done} }`; each column is an ordered array of session IDs.
- Invalid stored fields are normalized. HTTP/network/JSON errors are failures,
  not empty data. A failed load must never trigger a default-layout write.

### Transition cases

| Action / boundary | State retained / result |
| --- | --- |
| Split | Original ID/state/selection stays; new ID copies view/session only. No viewport-size gate. |
| Close sibling | Parent collapses; surviving IDs/state stay. A missing selection falls back to the first live leaf. |
| Close last pane | Disabled and model operation is a no-op. |
| Directional grip drop | Remove source and collapse old parent, then split target 50/50. Same leaf identities; focus follows source. Invalid/self/cancel is a no-op. |
| Resize | Only ratio changes; only the per-split 15–85% ratio guard applies. |
| Pointer cancel | End drag styling/capture interaction; no lingering listeners. |
| Browser width below 700px / bottom tabs | Same instances/tree; one active pane, always-visible bottom tabs only for 2+ panes. Restore splits at 700px, regardless of pane count, depth or height. |
| Rich/TUI switch | Same session history/busy state and per-pane draft; renderer scroll remains local. |
| Open another session | Replace focused leaf context; clear previous-session draft; other panes are unchanged. |
| Two panes, one session | Shared message stream; independent drafts and scroll; one mock execution at a time. |
| Board move | Same-device only, ordered placement/counts update in every board pane. |
| Malformed external drag | Ignore, do not mutate layout or throw from event handler. |
| Load failure | Show retry; no default tree/save until a successful load. |
| Save failure | Keep local edits; show unsaved error; retry current state without reloading over edits. |
| Rapid edits while saving | At most one PUT in flight; pending obsolete edits skipped; newest edit is last. |
| Full page reload | Saved layout/context reload; transient UI state intentionally resets. |

### Bottom tab ordering

```text
PointerDown -> pending hold --350ms--> active drag -> midpoint insertion preview
                    |                      |           + edge auto-scroll
                early move              cancel -> no mutation
                native scroll              + release inside strip
                                               -> reorderPanes -> existing save queue
```

`reorderPanes(tree, sourceId, targetId, after)` removes one leaf from its ordered
leaf list, inserts at the target, then fills the original tree slots with those
same leaf objects. Topology/ratios and selection do not change. `MobileTabs`
owns only transient gesture state, timers and pointer capture; the shell owns
selection and the persistent tree. A non-passive touchmove listener suppresses
native panning only after the hold activates. Lifecycle cleanup cancels timers
and animation frames without committing a partial order.

### Directional move interface

```text
DragStart -> local source ID + typed payload
DragOver(target, point) -> dropZone(normalized nearest edge) -> half-pane preview
Drop -> validate local payload -> movePane(tree, sourceId, targetId, edge)
     -> remove source/collapse parent -> split target using original leaf
     -> one tree update + moved selection -> existing layout write queue
```

All four sides insert a binary split (`left/right`: h; `top/bottom`: v).
Only the affected tree paths change; all leaves retain identity. Flat keyed React
siblings prevent a topology move from remounting view state. No intermediate
source removal is rendered or persisted. Browser viewport dimensions drive desktop geometry; bottom tabs reduce compact
content height only. Neither affects the browser-width-only mode decision.

## Review limits and verification

No live gateway protocol, authorization, runtime cancellation, cross-browser merge,
or production session persistence is introduced. Layout storage is last-writer-wins
between browser windows. These require separate production contracts, not invented
mock APIs. Device operations remain local demonstrations; their form state is not an
actual device registry and does not alter the fixture sessions or board.

Focused unit tests cover identity, directional movement, geometry, normalization
and board device boundaries.
One compact browser scenario covers cross-component transitions and load/save
failure recovery; do not expand it into an exhaustive matrix of UI permutations.

## Size and overflow ownership

```text
Browser width -> App mode + geometry -> Pane rectangle + protected close
                                         |
                                      view-slot (bounded overlay host)
                                         |
              Chat: composer > title/history; Sessions: toolbar + scrolling list
              Kanban: scrolling board; Settings: scrolling cards/bounded dialog

/__layouts -> same Pane/views -> in-memory board/chat fixtures (no layout API)
```

`Pane.jsx` owns the reusable pane chrome, view cache and directional drop events.
App owns persistence and viewport policy; SplitWorkspace owns topology UI and selection, not child responsiveness.
Pane size queries control secondary chrome; they never feed back into App mode.
At impossible sizes, close has priority over the remaining composer area.
`ResponsiveGallery` owns filters and explicit frame sizes; `PreviewProviders` owns local fixture state.

## Orthogonal preview contracts

```text
App (API + browser size) ─┐
Split stories (blocks) ──┼─> SplitWorkspace (topology UI, divider/drop/tab events)
Integration (fixtures) ──┘                 └─> paneComponent(props)
                                             ├─ neutral stateful block
                                             └─ real Pane + cached views
Responsive (one node + fixed rectangle) ─────────> real Pane + cached views
```

`SplitWorkspace({tree, setTree, width, height, compact, paneComponent?, notice?})`
is the production renderer, not a separate Storybook implementation. It owns
selection and transient drag state; callers own topology and dimensions. App
alone supplies API persistence and actual browser-width mode. The integration
fixture explicitly simulates that viewport policy without a layout API.
`ResponsiveGallery` never owns a split tree. Its view can change context, but
cannot split or close the inspected frame. All preview providers are local.

The optional `Pane.children` body lets Split stories reuse real pane chrome and
edge-drop handlers without mounting view content. It is not another split engine.
Responsive preview identity includes the selected view, so switching Playground
controls actually mounts that view; resizing alone preserves preview state.
At a sub-pixel split parent, divider spacing is `min(1px, parent axis)`.
The pointer handler ignores a zero available axis instead of dividing by zero.

## Directional creation and composer ownership

```text
Pane split icon(edge) -> splitPane(tree, id, edge) -> original + new leaf
Pane mode icon -> setView(id, rich|tui) -> same cached ChatPane/draft/session
ChatComposer(children = history) -> bounded content + suggestions / pinned input
                      draft + keyboard -> send -> ChatProvider.submit
```

Only the tree owns directional placement; icon components do not calculate geometry.
`ChatComposer` owns identical keyboard/command behavior for both renderers, while
Rich/TUI own message presentation only. Its content region can shrink to zero;
absolute suggestions are capped by that region, not by browser dimensions or the
composer. Pane chrome owns the single mode switch and view-family selector.


## Theme and mobile presentation

`ThemeProvider` at each app/Storybook root owns System/Light/Dark preference,
localStorage fallback, live system observation and the root theme attribute.
`ThemeSelect` is only a view of that state. Semantic CSS tokens inherit into all
panes, overlays and galleries. Scoped theme attributes in the comparison story
are presentation fixtures, not separate application state. Markdown diagrams
rerender on theme changes without changing session or draft ownership.

Kanban keeps one data model and one set of move handlers. Container CSS stacks
the existing device/status cells below 600px; local headings replace board-wide
column headings. This does not participate in App's 700px viewport breakpoint.
Settings disconnect flips only connection state; it never deletes configuration.
