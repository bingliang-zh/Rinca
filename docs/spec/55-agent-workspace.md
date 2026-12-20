# Pi Agent Harness — One-Page Design & Spec

The Gateway integration and Pi ownership described in this document reflect the
legacy implementation, which has been removed. Device Gateway, installer,
transport, managed-runtime and inference-proxy details below are historical
and must not be implemented or treated as current behavior; the target is
[spec 61](61-hub-device-gateway.md) and its draft protocol in
[spec 62](62-hub-fleet-gateway-api-protocol.md). Unrelated workspace behavior remains
in scope.

Live self-host acceptance and remaining gaps are recorded in the
[2026-11-01 E2E review](../verification/2026-11-01-self-host-agent-e2e.md).
That test-only change reproduced evidence-grounded Goal completion failures on
both tested self-host models. The evidence-resolution and progress-boundary
contract below owns the subsequent repair.

Historical status: implemented previously; the device integration is removed.
Replaces the old Agent Workspace proposal; no release/deployment authorization.
Automated coverage includes real native Pi tool/image/goal execution against
local fake inference, the Hub-to-runtime boundary, controls/recovery and the
three-tab UI. Desktop browser smoke verified native work and session controls.
Additional mobile visual QA remains unverified after browser tooling disconnected.
UI vocabulary/layout/state corrections have component regression coverage;
renewed browser visual QA is unavailable while the native browser pipe is down.
Approved update: replace the exposed reserve-token control with an absolute
auto-compaction threshold as specified below.
Threshold verification: deterministic native tests cover a 1M window at the
256k boundary, model switching, deferred settings and legacy preferences.
A real GPT-6 Luna native Responses smoke test verified file tools, automatic
compaction at a temporary 4k test threshold and post-compaction continuation;
it did not fill 256k or measure performance.

## Goal and Boundary

A general-purpose, server-run Pi agent behind one conversation UI: give it a
task or persistent goal, let it use files, shell and the internet, and return
to inspect or continue its work. Local/self-hosted execution does not require
offline models. Keep existing Hub features and request-scoped search unchanged.

The diagram below depicts the retired hosted topology. For the current Fleet
boundary, see [spec 61](61-hub-device-gateway.md).

```mermaid
flowchart TB
  ui["/app/agent<br/>Chat · Settings · Sessions"]
  gateway["Hub API-key auth<br/>owner runtime routing / scoped inference"]
  preview["Authenticated preview shell<br/>short-lived artifact-only access<br/>script-enabled opaque-origin sandbox"]
  models["Authorized native provider endpoints"]
  subgraph isolated["Isolated owner runtime"]
    harness["Thin harness<br/>goals, per-session queue, controls"]
    pi["Native Pi session<br/>model/tool loop, context, persistence"]
    tools["Fixed user directory · shell · HTTP<br/>existing Pi agent search"]
    state[("Native session files + atomic harness metadata<br/>goal / budget / recovery / queue / title counter")]
    naming["Temporary tool-free naming session<br/>rename skill; bounded progress snapshot"]
    harness --> pi
    harness --> state
    pi --> tools
    harness -->|counter threshold| naming
    naming -->|title suggestion| harness
  end
  ui --> gateway --> harness
  ui --> preview --> gateway
  supervisor["Preview / Matrix host supervisor<br/>instance-scoped per-owner reconciliation"]
  supervisor -. "atomic read-only bindings" .-> gateway
  supervisor -. "create/start only the affected owner" .-> harness
  pi -->|owner/model capability| gateway
  naming -->|owner/model capability| gateway
  gateway --> models
```

## Exactly Three Tabs

The App sidebar does not link to the Agent workspace. The authenticated
`/app/agent` routes remain available by direct URL.

Provider/Model and Reasoning controls reuse the user app's shared controls and
module-scoped authenticated model catalog described in
[`40-web-admin-clients.md`](40-web-admin-clients.md#model-and-extra-loaders).
The Agent workspace does not render Chat's search-mode control or system
prompt.

| Tab | Required experience |
| --- | --- |
| **Session** (default) | Exactly Chat's three stacked regions: top **Model/Reasoning selectors**, a single **context ring** trigger and New; middle user/assistant replies, compact tool-activity groups, goal/recovery and file results; bottom attachments, message input, explicit task status beside the actions and Send/Stop. Keep the shared Raw/Markdown display switch available in the transcript, applying it to user and assistant prose while leaving tool activity, artifacts and attachments unchanged. Opening the tab shows an empty draft: no session is read or created until the first message is sent, and an older conversation is reopened only from History. Do not show the session title or the fixed workspace. Accept text/files and image-only input; upload, paste and drag/drop images with removable previews. No extra session-header region, permanent sidebar, file tree or run dashboard. |
| **Settings** | Pi auto-compaction, retry, message delivery and image settings with user-scoped configuration. Expose an absolute auto-compaction threshold instead of Pi's reserve-token control; otherwise retain native names/defaults. No terminal-only controls, duplicate Chat controls, task-limit form or custom-search configuration. Apply runtime changes at the next idle boundary. |
| **History** | List by title, activity and task/goal status, without a search field; reopen context, attachments and results. Reuse Chat/history's `SquareTabs`, `page-body`, `HistoryPanel` / `HistoryItem` and shared controls. New/switch leaves work running. Provide Auto-rename and confirmed deletion; stop active work before deletion, keep workspace files. |

```text
Shared page shell: [ Session ] [ History ] [ Settings ]
Session:  [ Model + Reasoning | context ring (click to compact) | New ]
          [ replies / collapsed tool activity / goal / recovery        ]
          [ message input | task status + attachments | Send/Stop      ]
Settings: native Pi settings using existing shared form controls
History:  existing history list: title + status + time | Resume | Auto-rename
          confirmed Delete
```

Use the shared [web design conventions](../../web/shared/DESIGN.md); do not
introduce a separate visual theme, navigation shell or sessions template.
Reuse Chat's existing i18n keys for shared captions/actions/input hints, native
role/effort labels and user/assistant message-surface tokens. History follows
the [shared history vocabulary and action order](49-workspace-history-template.md);
Resume only selects the saved conversation, never resumes execution. Localize
the untouched default title with the same shared New label as the button
(`chat.button.newChat`) without translating user/helper titles.
The Chat root has exactly `chat-controls`, `chat-messages-frame`, `chat-input`
in that order, matching the existing Chat template. Parameters never occupy the
composer; goals and recovery stay inside the transcript region. Session titles
appear only in History; the fixed workspace remains a runtime constraint, not UI.
Align top controls in 34px slots and reuse Chat's compact parameter button/drawer
on mobile. Context is one ring trigger, without a separate caption, meter,
token readout, percentage text or Compact button. The arc is the fraction of
the window in use; the exact figures appear only as hover text. Clicking it
opens a small anchored prompt with the native token/window readout and compact
status and one Confirm action; Escape or an outside click performs no operation
and needs no second button. Confirm queues Compact once, preserving existing
busy/coalescing rules. While compaction runs the ring keeps its reading and
turns in place, so the value never disappears and no second spinner is added.
The control carries no frame in any state, so the ring never competes with the
bordered parameter boxes; hover brightens the ring as the clickable affordance.
When the current pick differs from the model the reading belongs to, the gauge
draws empty (zero) and is inert. When there is no session or no reading at all,
the ring stays and carries a question mark inside it, so an unmeasured context
is never mistaken for an empty one. Both inert states align to the row's 34px
slot and their hover text names why there is no reading.
Explicit task labels (for example, Task completed) live
beside composer actions, not as a detached top-right status.
Do not render thinking blocks or tool-call narration as assistant replies.
Group consecutive tool calls/results into one collapsed activity line; expand
only on demand for tool names, statuses, bounded output previews and successful
file downloads. Omit raw argument JSON; retain failures visibly in the summary.
This is presentation only: native history and reasoning settings are unchanged.
Settings are flat, compact groups with no padded fieldset/card shells; use shared
square fields and knob switches, aligned across groups and stacked on mobile.
Show Stop only for active, queued or resumable execution (including compaction),
never for an idle/terminal session with no pending work. Stop remains usable
during requests; new input may still steer running work. Localize known runtime
reason codes; preserve original tool/provider error details.

### One model/reasoning choice

The Agent surface reads the same authenticated catalog as Chat and shares
Chat's persisted model and reasoning choice. It never mirrors the runtime's
last applied pair: a resumed session answers with the model most recently
chosen, the way the Codex CLI resumes with the current model rather than the
one a session started on. A model the runtime cannot drive on a native endpoint
is not offered, and a tier outside the runtime's vocabulary stays listed but
unselectable with its reason on hover, rather than being silently aliased to
another effort. Switching models keeps the current tier when the new model can
honour it, then that model's declared default, then `off`, then the first
offered tier. The pick is local state that rides with the next message, so a
running turn never disables a picker and a pick never costs a request of its
own.

Historical implementation boundary: Hub `/api/agent/harness/*` authenticated
existing keys and connected only to an operator-configured, isolated runtime
for that owner. Missing configuration disabled execution. A Preview host
supervisor reconciled enabled API keys; the Hub itself did not control Docker
or provision runtimes.
Reuse native Pi session files plus small atomic harness metadata files, not new
Hub agent tables. The runtime uses owner/model-scoped Hub inference capabilities,
never raw Hub or upstream keys. Keep the existing search bridge unchanged.
Operator configuration uses `PI_HARNESS_RUNTIMES` (owner ID to isolated runtime
URL/token) and a persistent `SESSION_SECRET`; each runtime has one owner and a
fixed workspace/data directory. Runtime-only model discovery issues signed
owner/model/native-endpoint capabilities; every inference rechecks current key
and provider authorization, then applies the existing per-owner inference rate
limit rather than bucketing on the signed capability prefix.

The separate `start:harness` entry requires `PI_HARNESS_ISOLATED=1`, owner ID,
a unique runtime token, internal Hub origin and absolute workspace/data paths.
It strips inherited credentials before tools run. The flag acknowledges an
external isolation boundary; it does not create one. The manual
`deploy/pi-agent/harness.compose.example.yml` uses a non-root, read-only
container, dedicated owner volumes, no published port/home/Hub-data/Docker
socket mount and a private Hub/search network. Preview reconciliation preserves
existing owner tokens and volumes and creates
separate workspace/data volumes and an owner-only internal network per key.
The generated Compose overlay survives subsequent deployments. See the
[historical supervisor section](#preview--matrix-supervisor-contract) for the
retired automatic key lifecycle. No user, Hub process or tool gained Docker
access. This runtime did not reuse the shared search bridge process. Hub
downloads forced safe MIME, attachment and sandbox headers.
Public harness routes expose sessions,
send/control (a send carries the model/thinking pair it wants answered with),
Auto-rename, native settings, attachments and workspace-confined result
downloads. A local-root session remains listable and watchable before Pi writes
its first JSONL entry; local-file reconciliation must not treat that expected
missing file as a deleted source file. Neither the browser nor a probe calls a model-listing route on the
runtime: the shared `/api/v1/models` catalog is the only model source, and the
runtime receives its authorized subset through the private catalog push. Polling reconnects to
server-owned execution; closing the page never cancels work.

### Bounded model catalog initialization

The authorized catalog remains complete even when it contains hundreds of
models. Catalog discovery must not eagerly register every model
with Pi. Register a model only when a native session or title helper uses it.
Serialize Pi registry mutations and await their refresh completion before
starting another mutation; Pi's synchronous registration API itself starts an
asynchronous full refresh. Reuse unchanged registrations, update used models
when their authorized metadata or capability changes, and unregister revoked
models. Closing an unused runtime must not register or unregister catalog
entries. Closing a used runtime must serialize cleanup of only its registered
models. This bounds registration work by used models rather than catalog size
and prevents the large-catalog startup OOM observed on 2026-10-30.


## Structured Results and Live Website Previews

```text
Agent writes files with any tool (write / shell / Python / ...)
  -> harness_publish_artifact(path, title?, previewEntry?)
     -> validated, durable owner/session-scoped download object
        -> always-visible Results rows: filename · Download / Download ZIP
        -> optional Preview / Open preview
           -> normal App login + owner authorization
           -> short-lived, preview-only capability
           -> isolated HTML/CSS/JS + relative assets; refresh on file changes
```

This section is the sole owner of artifact delivery and preview behavior.
Publication is explicit, not inferred from assistant prose, Markdown links, or
successful `write` calls. The native `harness_publish_artifact` tool publishes a
regular workspace file or directory generated by any tool. A directory is
downloaded as ZIP. Setting `previewEntry` (for example, `index.html`)
additionally publishes a **static website** rooted at that
directory; arbitrary dev servers, host ports, SSR, remote URL proxying and public
hosting are out of scope. Tell the model to publish deliverables and publish a
website early, then edit it incrementally for live preview.

The runtime returns this versioned structured object in successful tool-result
message `artifacts` and the session detail's canonical `artifacts` list:

```json
{
  "version": 1,
  "id": "<uuid>",
  "type": "download",
  "title": "Demo website",
  "filename": "demo.zip",
  "format": "zip",
  "mimeType": "application/zip",
  "bytes": 1234,
  "available": true,
  "downloadPath": "/artifacts/<uuid>/download",
  "preview": {
    "entry": "index.html",
    "expiresAt": 1700086400000,
    "revision": "<file-tree fingerprint>"
  }
}
```

Paths in this contract are relative to `/api/agent/harness`. Neither the model
nor workspace content supplies arbitrary HTTP action URLs. Files, archives and
website assets are resolved and revalidated within the fixed owner workspace,
rejecting traversal, symlinks, hardlinks, special files and missing targets.
Bound each published tree to 1,000 files, 2,000 total entries, depth 20 and 64 MiB of source data;
preview assets are at most 8 MiB each. Revalidate that the preview entry remains
a regular HTML file within that limit when projecting metadata. Fail explicitly rather than silently
omit files from an archive. No shell archive command or runtime package install.
Allow only one in-flight ZIP build per owner runtime; a concurrent request gets
an explicit busy response instead of multiplying archive memory consumption.
Downloads preserve binary bytes and force attachment/nosniff/sandbox headers.
ZIP paths are relative to the published directory, never absolute host paths.
Publication metadata lives in private atomic files under owner runtime data;
republication of the same session/path/preview entry reuses the artifact ID.
Artifacts survive restart; deleting a session revokes its artifact metadata but
does not delete workspace files. An unavailable artifact remains a visible row
with an error and disabled actions rather than disappearing silently.

The Chat transcript has a compact, always-visible **Results** group outside
collapsed tool activity, using existing square buttons and typography (no file
tree or permanent pane). Show title, filename, file/archive kind, source size,
and Download / Download ZIP. Website rows also have Preview and Open preview.
An expanded inline preview shows loading/error, automatic refresh, manual
refresh, close, and a clear temporary/private label. Mobile stacks the actions
and uses the full available width. Legacy successful-write downloads remain
available for old transcripts. Reopening a saved session restores result rows.
Use English and Chinese strings for every new user-facing label.

Normal Bearer-authenticated APIs are `GET /artifacts/:id` and
`GET /artifacts/:id/download`. Preview reuses these APIs and their existing
owner/session lifecycle checks; there is no preview-access issuance endpoint,
signed preview URL, credential exchange, cookie, or renewal protocol. The old
anonymous `/preview/:artifactId/:capability/*` route is removed. Runtime-only
content remains private; the Hub does not expose a second asset-auth mechanism.

`/app/agent/preview/:artifactId` is the stable new-tab URL. It uses the same App
login boundary as Agent; a URL alone never grants another owner access. The
new-tab view fills the browser viewport without the App sidebar, top bar,
page heading, preview toolbar, borders, or outer padding. Loading and unavailable
states remain visible. The transcript's inline preview keeps its existing
toolbar and sizing. Browser reload remains available in the new-tab view;
automatic revision refresh, expiry, and revocation behavior remain the same.
The standalone route is outside the App layout and stays behind the shared
App login boundary. The trusted shell downloads the ZIP with the existing API
Key and renders its local
bundle in an opaque-origin `srcdoc` iframe. Neither the key nor runtime credentials
are included in the document or any resource URL. The iframe uses
`sandbox="allow-scripts"`, **never `allow-same-origin`**. Generated pages cannot
access App storage, cookies, parent DOM, top navigation, popups, forms or
unrelated Hub APIs. A document CSP allows only inline and embedded local assets,
with no network connections. This follows the
[HTML sandbox security boundary](https://html.spec.whatwg.org/dev/iframe-embed-object.html).
External CDN dependencies must be bundled into the published directory.
Relative CSS, JavaScript (including module imports), images and JSON assets work;
local `fetch()` reads bundle bytes rather than sending a network request.
Page-local fragment links scroll within the sandbox instead of navigating to
the embedding App URL.
ZIP extraction rejects unsafe/duplicate paths and excessive expanded sizes,
retaining the publication's 1,000-file / 64 MiB limits and 8 MiB per preview asset.

Website preview expires 24 hours after publication; republishing renews it.
Expiry, deleted session, disabled key, removed binding or missing/unsafe files
fail closed. Download remains available after preview expiry. The trusted shell
reads metadata on open, on manual refresh, and when the session's change
notification says the session changed, without overlapping requests; it reloads
when the file-tree revision changes. Unchanged metadata never
redownloads the ZIP. Authentication/metadata/download errors clear the iframe.
It never reloads on unrelated session messages. Closing preview stops refreshing;
closing the App does not stop Agent execution. No preview credential is
generated or stored in persisted agent messages.

Acceptance covers native tool publication, files created by shell/Python,
binary file/ZIP bytes, replay/restart, session deletion, full relative asset
serving, incremental edits, expired/revoked access, cross-owner denial, path
escape/symlink/hardlink rejection, sandbox/CSP boundaries, visible frontend
buttons outside tool activity, download failures, preview refresh/close,
authenticated new-tab routing, and desktop/mobile browser checks when available.

## Session Change Notification

TARGET: One `GET /sessions/:id/events` Server-Sent Events stream per session is
the browser's notification that a session's observable state changed. The
runtime owns it; the Hub relays it. It replaces the browser's fixed-interval
session polling, which re-fetched the whole session detail every two seconds
(every 500 ms while running) whether or not anything had changed.

TARGET: The frame carries no domain vocabulary. Exactly one data frame shape
exists:

```text
data: {"revision":<monotonic integer>}
```

`revision` is a per-process counter that increments whenever the session's
observable detail changes: a coordinator state commit (status, queue, goal,
budget, title, recovery), an assistant streaming update, or an artifact
publication. Clients treat it as opaque and refetch the session detail when it
differs from the last observed value; they must not infer which field changed.
A comment frame (`: keep-alive`) is sent at most every ten seconds while idle so
an idle connection is not mistaken for a dead one. The stream is unbuffered
(`X-Accel-Buffering: no`) and never carries transcript text, workspace content,
credentials, or runtime URLs.

TARGET: The stream is coarse and idempotent by design, so a lost frame, a
reconnect, or a page reload degrades to "refetch the snapshot" and can never
leave a half-applied state. The browser coalesces frames and refetches at most
every 250 ms, which bounds streaming-token traffic to one detail read per
coalesced window instead of one per token.

TARGET: Lifecycle is one connection per open session per browser tab: the App
subscribes only to the session it currently displays, after reading its baseline
snapshot, and aborts on session switch, view change, tab hide, and unmount.
Reconnect uses capped exponential backoff and reads the snapshot once before
resuming the wait. While hidden the App holds no connection. A slow visible-only
fallback refresh of the session list remains for sessions the user is not
currently watching, so another session's title or status still settles.

TARGET: The Hub relays the stream without a request timeout, forwarding bytes as
they arrive and aborting the upstream when the browser disconnects. The existing
30-second gateway timeout applies to every other harness route and must not be
applied here. The runtime serves at most eight concurrent watchers per session
and rejects additional subscriptions; deleting a watched session ends its stream,
and the client's next reconnect receives the ordinary not-found response.

TARGET: Closing the page never cancels server-side execution; the notification
stream is read-only and starts, stops, steers, or aborts nothing.

Acceptance covers: a state commit and an artifact publication each produce one
frame; a client that never receives a frame performs no detail refetch; coalescing
bounds streaming updates; hide/switch/unmount leaves no open connection; the
relay survives longer than the ordinary gateway timeout and cleans up its
upstream on client disconnect; the eighth-plus-one watcher is rejected; session
deletion ends the stream and a later subscription fails closed.

## Preview / Matrix Supervisor Contract

**Historical only.** Commit `efe3223d` removed the reconciler and hosted
harness integration. Current deployments do not use the supervisor or
`.agent-workspaces/` as a runtime dependency. For the current deployment and
legacy migration boundary, see [Fleet and the retired hosted overlay](../../deploy/SPEC.md#fleet-and-the-retired-hosted-overlay).

- Matrix reuses the same supervisor, with an explicit private
  `.agent-workspaces/instance.json` containing `version: 1`,
  `profile: "matrix"`, `project: "ai-proxy-hub-matrix"` and its absolute
  `root`. Only that exact root and Compose project may be managed. An absent
  file retains the existing Preview-only directory guard; malformed settings
  fail closed. Production is not added to this workflow.
- Matrix has its own cron block, owner containers, networks, volumes, tokens,
  pinned runtime image and bindings. Deployment preserves `.agent-workspaces`,
  pauses under the existing lock before syncing, rebuilds and pins the runtime,
  updates the Compose overlay, verifies all enabled owners, and resumes only
  after successful public-edge verification. A failure stays visibly paused.
  Ordinary reconciliation still never restarts unrelated enabled owners.
- Matrix also provisions the one known `__ai_proxy_hub_trusted_lan__` internal
  owner for its existing token-free LAN browser. It has its own isolated
  runtime and is not exposed as a public API key. Other internal/legacy rows
  are excluded; no arbitrary non-UUID owner is accepted. Explicit API keys
  retain separate owners even in LAN mode, as specified by
  [runtime authentication](01-runtime-auth-storage.md).

- A host-user cron job supervises Preview independently of SSH login sessions.
  It polls enabled key IDs every five seconds during a bounded watch window;
  cron starts a new window each minute. In an otherwise healthy instance, a
  new or re-enabled key is picked up within sixty seconds, without an operator
  reconciliation or a Hub restart. This is eventual provisioning, not part of
  the key-management HTTP transaction.
- Only the affected owner's service is created or started. Existing enabled
  owners are neither recreated nor restarted. The supervisor dynamically
  attaches the Hub to a new owner's internal network, with the internal Hub
  DNS alias; it never runs Compose `up` for the Hub or another owner's service.
  Owner-network gateway priority is lower than the Hub's default network so
  attaching an owner cannot replace the Hub's upstream route.
  Newly provisioned owners use the runtime image ID pinned by the last Preview
  deployment, never a mutable image tag subsequently rebuilt by another instance.
- Disable/delete removes that owner's live binding and stops only that owner's
  container. Tokens, volumes, workspace, user home and session data are retained;
  re-enable reuses them. Automatic reconciliation never deletes owner data.
- Bindings are atomically replaced in a read-only directory mount. A configured
  `PI_HARNESS_RUNTIMES_FILE` takes precedence over the legacy environment map;
  missing, empty or invalid configured files fail closed, never falling back
  to stale environment bindings. The persistent signing secret is unchanged.
- A host filesystem lock serializes reconciliation runs. A deployment first
  pauses supervision under that same lock, waits for any current tick, and
  keeps it paused across checkout/build/start/verification. Only a successful
  deployment resumes it. Failure leaves a visible paused state. Rollback also
  pauses supervision; rolling back to a version without this feature leaves
  it paused rather than running new orchestration against old application code.
- Failed provisioning is isolated to that key and retried; one failed owner
  does not stop reconciliation of other owners. Commands have timeouts. The
  supervisor persists a redacted status (timestamps, state, counts, the
  per-owner container state and a maintenance operation ID only)
  exposed by Admin preflight. The installed cron entry and code are
  instance-local; unrelated cron entries and production resources are untouched.
- Host status `ready` means infrastructure was reconciled, not that every key
  has an eligible model. Per-runtime preflight combines that container state
  with the authenticated model catalog into one result per runtime. A key with no authorized models cannot execute Agent requests.
  A deleted/disabled owner's binding may remain briefly until the next host
  tick. Its runtime probe is skipped, including revocation during the request,
  rather than reporting an outage. Enabled owners with unreachable runtimes
  or empty catalogs still fail. This applies to preflight's own short-lived
  probe keys as well as ordinary owner revocation.

## Execution Contract

- Reuse Pi's native model/tool loop, session persistence, compaction, skills
  and extension mechanism. The harness adds goal supervision and UI/control
  integration, not another agent engine or a separate workflow per task type.
- Enable workspace file/shell tools and HTTP; reuse the existing Pi agent's
  search extension and configuration (`pi-web-access`), not a new search adapter
  or settings surface. Report search failures; browser automation is optional.
- All sessions of a Hub API-key owner start in the same operator-provisioned
  user directory. Workspace is fixed, not selectable or changeable through
  the UI, commands or session API. Different sessions may run concurrently in
  that directory; there is no workspace-wide lock or execution queue, and no
  promise of conflict-free shared-file writes.
- Model/Thinking selections are session-scoped. The pickers are local state and
  are never disabled: a send carries the current pair, and the runtime applies
  it when the session is idle. A pick made mid-turn is not applied to that turn
  and rides again with the next message, so switching costs no request of its
  own and never reloads the session. Show Pi-reported context tokens / model
  window and percentage, not cumulative usage; label estimates or unavailable
  values honestly.
  Derive Thinking options from the authorized catalog for the selected native
  endpoint: an explicit `capabilities.supports.reasoning_effort_by_endpoint`
  map is authoritative (missing/empty entries mean no advertised effort);
  otherwise prefer the model's top-level `supported_reasoning_levels`, then
  `capabilities.supports.reasoning_effort`. Accept strings or `{ effort }`
  entries, deduplicate, and expose only Pi-supported `minimal`, `low`,
  `medium`, `high`, `xhigh`, and `max`. Expose canonical `off` only when the
  endpoint can disable thinking: map it to native `none` when supported, to
  DeepSeek's native disable switch, or omit thinking fields for APIs/models
  where omission is verified to disable thinking. Do not expose an ineffective
  `off` option, invent efforts, or map upstream `ultra` (automatic delegation)
  to another Pi setting. A declared tier outside that vocabulary is still listed
  in the browser, disabled and explained on hover, because Pi aliases an unknown
  tier to its lowest level instead of rejecting it; hiding it would be a silent
  downgrade and offering it would be a choice that cannot be honoured.
  In particular, Codex `gpt-6.1-terra` must retain its advertised supported
  efforts instead of degrading to `off` because its list is top-level.
- Auto-compaction policy: expose **Auto-compaction threshold (tokens)**,
  default **262,144 (256k)**, instead of **Reserve tokens**. This is a working-context
  target, independent of the model's maximum window, not a task budget or output
  limit. With auto-compaction enabled, trigger at the next native safe boundary
  after context exceeds the effective threshold: the smaller of the configured
  target and the model window minus Pi's safety headroom (default 16,384 tokens,
  not a web setting). A larger-window model therefore still compacts around
  256k; smaller-window models compact earlier for safety. Keep the configured
  target unchanged across model switches and derive the effective native
  compaction settings per session; continue using Pi's native compaction loop,
  not a polling timer or a second summarizer. Do not inflate the native summary
  output budget when deriving a larger reserve to trigger early compaction.
  Preserve the recent-token setting (default 20,000), bounded to half the
  effective threshold for small windows. The configured threshold must exceed
  the configured recent-token count. Existing settings without a threshold use
  256k while retaining other preferences; legacy reserve values are not exposed.
  The Context percentage remains relative to the actual model
  window; show the effective auto-compaction threshold inside its existing popup.
- A per-session operation queue serializes execution and native compaction.
  Compact can be requested while busy, without Pause: finish the current native
  Pi operation, then execute Compact before later queued work/goal continuations.
  Coalesce duplicate pending requests; show queued/running/result status, update
  context usage, retain context on failure and preserve goal/pause state.
  Pause retains queued work but stops further task execution; queued Compact may
  run at a safe boundary while paused and never unpauses the task.
  Stop interrupts current model/tool work and clears pending operations, including
  Compact. Pause/Stop remain out-of-band so queued work cannot block them.
- Auto-rename defaults on. Count completed main Pi turns, including tool-use
  turns, in a persisted per-session counter. At the configured threshold, run
  one independent temporary Pi session/sub-agent with a small naming skill over
  a read-only progress snapshot. It decides whether to rename; reset after each
  check, including no change/failure. No overlapping checks, workspace tools,
  main-session prompt/result injection or blocking of tasks. Helper turns do not
  count; model authorization/accounting still apply. Write titles as Pi session
  metadata. Manual rename persistently disables Auto-rename and invalidates pending
  suggestions; explicitly re-enabling starts the counter from zero.
  Default threshold: 10 turns; the helper uses the selected authorized model,
  thinking off, a bounded snapshot and a 30-second timeout.
- Deliver actual image content to a vision-capable model; filenames or paths
  alone are not image input. Validate attachments, finish uploads before Send,
  preserve drafts on failure, and persist attachment references for replay.
  Unsupported image/model combinations produce an actionable error, never a
  silently text-only request.
- Ordinary tasks run to a checked result. Goals persist the objective, completion
  criteria, progress and next action across turns and compaction, and keep
  running until verified completion, user control, a blocker or an explicit
  limit. Completion needs evidence, not just an assistant reply: the native
  goal-report tool quotes successful native tool output for every completion
  criterion. Tool-call IDs are internal provenance, not an identifier the model
  must guess: an omitted ID is resolved only when the exact nonempty observation
  matches one distinct successful source in the persisted native branch.
  Explicit IDs must match that source exactly. Fabricated, failed, self-reported
  and ambiguous sources are rejected with bounded, model-visible source
  references for correction; accepted reports always persist the real source ID.
  Compaction does not remove that persisted provenance.
  Three consecutive turns/continuations without new observed evidence block the
  goal. A previously unseen nonempty successful workspace/search tool result
  resets that counter before the next turn boundary, so doing real work does not
  exhaust the correction window before the first progress report. Repeated
  output, failed tools, rejected reports and reworded intentions do not reset it.
  Persist a bounded set of observed-result digests with the goal so a new
  continuation, compaction or restart cannot turn a repeated read into progress.
  Tool observations alone never mark a goal complete.
  Verified completion ends the native loop at its next turn
  boundary rather than authorizing more task actions.
  Task time/token limits default to **unlimited**; optional explicit limits
  accumulate across turns, compaction and recovery, never reset on Resume.
  Unlimited does not disable Stop, bounded retries or no-progress detection.
  Ordinary native loops block after three consecutive turns with no new tool
  observation; explicit goal blockers pause continuation until user Resume.
  Idle API limit adjustments retain cumulative usage/time; there is no limits form.
  A new ordinary task resets task usage but keeps explicit ordinary-task limits;
  it does not inherit a previous goal's budget.
  After raising an exhausted limit, Resume continues interrupted ordinary work
  from saved context; uncertain in-flight effects require resolution first.
- Execution survives browser disconnects; reconnect shows saved progress.
  Serialize work within a session; messages sent while running use native Pi
  steering, not a second loop. After a server-process restart, restore interrupted
  work as paused with a restart reason, retaining context, goals, counters and
  pending queues. Do not resume task execution until explicit Resume. Reconcile
  interrupted work first: uncertain external outcomes need user resolution,
  never automatic replay. Steering with uncertain delivery is retained for
  review until resolution, then excluded from automatic replay; explicitly resend
  any still-needed input. Bound retries and block on repeated lack of progress.
- Reuse Hub API-key ownership and provider authorization. The operator controls
  execution isolation and each owner's fixed user directory. A working directory
  is not isolation. Do not expose Hub data, host home or inherited host secrets;
  refuse execution without the configured isolation boundary.
- Task/tool actions require **no approval by default**, including destructive
  actions and external submissions within granted permissions. Do not introduce
  a routine Approve/Reject workflow. This does not bypass execution isolation,
  ownership/provider authorization or user resolution of uncertain recovery.

## Commands and Acceptance

Harness commands: `/goal <objective>`, `/status`, `/model`, `/pause`, `/resume`,
`/stop`, `/new`, `/sessions`. Reuse Pi model/context commands where supported;
harness commands take precedence. A command answers from the runtime and costs no
model turn: `/model` reports the model and thinking level in use rather than
asking the model to describe its own configuration. States distinguish running, paused, blocked, limited,
stopped, completed and failed, with reasons. Pause stops at a safe boundary;
`/resume` continues the current paused/blocked/limited task/goal
after any blocker is resolved, never selects a historical session or
resets budgets. Stop interrupts model/tool work, ends the current execution
without auto-resume, and reports anything still running. Commands and buttons
share one state, including while streaming.

Accept when: the three tabs reuse existing UI templates; the user directory is
fixed and sessions can run concurrently; Chat shows context usage and queued
Compact executes without racing session work; native settings/search are reused;
text/image tasks and goals produce inspectable results; counter-triggered naming
uses isolated context, continues checking over time and never overrides manual
titles; reconnect preserves context, counters, progress and queued work; controls/
recovery preserve optional budgets and never claim false completion; Stop clears
queued operations, Pause allows Compact without resuming tasks, and server restart
waits for Resume while uncertain effects require user resolution; authorized tools
run without routine approvals; another key cannot access the session, attachments
or workspace.

No additional product layers: no new account system, expert/skill marketplace,
general-purpose multi-agent orchestration, office editor, engine abstraction or
separate fleet/control-plane design. Keep this file the sole owner of this
feature; API/schema/container details follow only when implementation needs them.

## Native Command and Session-State Contract

This section owns how the Agent workspace exposes Pi's built-in slash commands
and reflects the resulting Pi state. It does not replace the Hub command verbs
above: those Hub verbs remain explicit control buttons/API actions. Pi built-ins
are routed by command name and are never sent to the model as ordinary prompts.

### Status Model

- The workspace has two identities. A **pane** is the stable browser window
  identity used by split/history/layout state. A **session** is the Hub-owned
  Pi conversation currently bound to that pane. UI state must not cache a
  session id independently of the pane binding.
- The runtime exposes one authoritative session snapshot per session: status,
  queue/active operation, selection (model and thinking), title/session name,
  transcript messages, context usage, command availability and artifact rows.
- The UI may own draft text, visible view mode and pane layout. It may not own
  authoritative Pi state. After a command changes Pi state, it only shows
  `pending` until the new snapshot arrives through the existing revision
  notification and refetch flow.
- A server-side identity change must return the new session id and/or notify a
  revision. The workspace replaces the affected pane's `session` binding and
  refetches the new snapshot. It does not mutate the old session's UI in place
  and does not reuse the old SSE stream for the new session.
- Components read only their required snapshot slices: pane header reads
  title/id; the model island reads selection/status; transcript reads messages
  and artifacts; command UI reads command availability/status. No component
  locally reconstructs the model, status or session id.

### Command Surface

Pi native commands are part of the command palette, alongside extension
commands, skills and prompt templates. Each returned command includes:

```ts
interface HubCommand {
  name: string;
  description: string;
  source: 'builtin' | 'extension' | 'skill' | 'prompt';
  status: 'ready' | 'unsupported';
  availability?: 'always' | 'idle' | 'hasMessages';
}
```

- `ready` commands execute their mapped runtime/UI action.
- `unsupported` commands are visible and searchable, but submit shows a local
  "Not supported in Hub" notice and performs no model turn.
- Hidden Pi commands (`/debug`, `/arminsayshi`, `/dementedelves`) and other
  internal/hidden commands are omitted from the API and UI.
- A command that cannot run in the current state is disabled and explains why on
  hover. Examples: `/copy` requires an assistant message; fork/clone and
  identity-changing commands require an idle persisted session; `/compact` is
  unavailable while an equivalent operation is queued or running.

### Command Execution

`POST /sessions/{id}/commands` accepts `{ "text": "/name Example" }` only after the
caller has already matched it to a returned command. It never accepts prose and
never starts a model turn. The response is a small client action:

```ts
type CommandResult =
  | { kind: 'done' }                       // Pi state changed; refetch snapshot
  | { kind: 'notice'; text: string }
  | { kind: 'copy'; text: string }
  | { kind: 'picker'; command: 'model' | 'thinking' }
  | { kind: 'close' }
  | { kind: 'new' }
  | { kind: 'fork'; messages: Array<{ entryId: string; text: string }> }
  | { kind: 'tree'; messages: Array<{ entryId: string; text: string }> }
  | { kind: 'resume'; sessions: Array<{ id: string; title: string; updatedAt: number }> };
```

`copy` is written by the browser only; `picker` opens the shared model/reasoning
picker; `close` closes the pane; `new` opens a fresh root-like workspace pane;
`fork` shows the prior-user-message chooser and resubmits `/fork <entryId>`. An
identity-changing `done` whose snapshot has a new session id is adopted as a new
pane binding rather than overwriting the old binding.
`done` responses return the refreshed detail so identity-changing commands can
also tell the pane which session to adopt. Commands that need a missing
argument (for example `/name` without a value) return an inline editor request
rather than using a model turn. Availability is computed against the current
snapshot: `hasMessages` for transcript commands, `idle` for identity/selection
mutations, and `always` otherwise.

### First Implementation Group

| Command | Hub behavior |
| --- | --- |
| `/copy` | Copy the current pane's last assistant text via the browser clipboard. No model turn. |
| `/changelog` | Render Pi's bundled changelog in the transcript or a Hub changelog panel. No model turn. |
| `/quit` | Close the current pane/session binding in the workspace. Never terminate the Pi runtime or bridge. |
| `/new` | Create a new session and open it as a root-like workspace window. |
| `/name` | Run Pi’s native `/name` command; UI reads the title from Pi. |
| `/session` | Show authoritative id, title/session name, message/tool counts, tokens and context usage. |
| `/compact` | Use the existing compact control/API and show native compact status. |
| `/model` | Open the shared model/reasoning picker; apply through the existing selection flow and reflect only the refreshed snapshot. |
| `/thinking` | Read and set the authorized reasoning/thinking tier through the existing selection flow; validate it against the current model and reflect only the refreshed snapshot. |
| `/fork` | Select a prior user message, create a new Pi session and new Hub session record, then open a new window. |
| `/clone` | Create a new Pi/Hub session from the current active branch at the current leaf, then open a new window. |

### Additional Native Commands

The command source is the installed Pi `BUILTIN_SLASH_COMMANDS` protocol, not a
separate Hub-owned copy of the list. Hub maps names to local behavior and marks
commands that do not map to a safe browser/runtime action as `unsupported`;
hidden Pi commands remain omitted. The current mapping is:

- `/settings` returns the isolated runtime's effective settings as a notice.
- `/scoped-models` explains Hub's single authorized model catalog.
- `/trust allow|deny` persists the isolated workspace trust decision.
- `/hotkeys` returns Hub's browser shortcuts, not terminal-only Pi keybindings.
- `/reload` reopens the native agent at an idle boundary, preserving the Hub id
  and Pi transcript, so extensions/resources/settings are refreshed.
- `/export [html|jsonl|path]` publishes an artifact-backed download. JSONL
  exports preserve Pi's session id.
- `/import <workspace-relative JSONL path>` validates the file, preserves the Pi
  UUID, creates a Hub record, and refuses a duplicate Pi id. Paths may not
  escape the workspace.
- `/share` publishes the current session as an authenticated private artifact
  download; it does not expose runtime paths, credentials, or a public URL.
- `/bug`, `/login`, and `/logout` remain visible but unsupported. Hub does not
  upload diagnostics to Pi or third parties, and owner-scoped credential
  management is a Hub surface rather than an in-chat Pi dialog.

### Fork, Clone and Identity

- Native Pi `/fork` replaces the active runtime with a new session. Hub must
  model that as a new Hub session record and new pane binding, not silently
  reuse the old session id or copy a pane's local props.
- `/fork` copies only the selected branch/path up to the chosen point, places
  the selected prompt text in the editor for modification, and preserves the
  original session unchanged.
- `/clone` copies the current active path through the current leaf into a new
  session with an empty editor.
- Both produce a new Pi session id and parent-session lineage. The runtime may
  persist that lineage in Pi's JSONL header; Hub metadata may also expose a
  parent relation for history UX.
- Fork/clone require idle execution. If work is running, the UI must stop it
  explicitly or disable the command with the reason; no command may abort active
  work implicitly.

### Acceptance

- Every public Pi built-in is either executable with its mapped behavior,
  visibly unsupported, or omitted when hidden; none is silently forwarded as a
  prompt.
- State-affecting commands refresh through a revision, not local optimistic
  mutation, and survive page reload.
- Switching/forking/cloning sessions changes the pane binding, refetches the new
  snapshot, and leaves the old session intact.
- Another tab watching the same session converges to the same title, selection,
  status, messages and context usage.
