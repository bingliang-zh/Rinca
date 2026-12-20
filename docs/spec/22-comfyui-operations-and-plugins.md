# ComfyUI Operations, Shared Queue, and Plugin Delegation Spec

Status: ComfyUI operations implemented on 2026-08-12. Hardware ownership split
is a pending target defined by `24-hardware-monitor.md`.

This document owns operational behavior for the single shared ComfyUI runtime:
queue ownership, delegated plugin management, maintenance locking,
job accounting, and the Admin ComfyUI Operations page. Physical-host hardware
telemetry and `/admin/hardware` are owned by `24-hardware-monitor.md`. Native
ComfyUI protocol/session behavior remains owned by `21-target-comfyui.md`;
storage schemas remain owned by `02-storage-db-schema.md`; deployment access
modes remain owned by `01-runtime-auth-storage.md`.

## Runtime Model and Isolation Boundary

TARGET: The server runs exactly one long-lived ComfyUI worker against one
physical GPU. ComfyUI model state is loaded once and all users share it. The Hub does
not use MIG, MPS partitioning, per-user containers, or concurrent ComfyUI workers.
ComfyUI executes at most one ComfyUI workflow at a time; pending work is globally
serialized.

TARGET: `--multi-user` isolates only ComfyUI profile data such as settings,
workflows, and userdata. The Hub is authoritative for tenant ownership of
prompts, queue entries, history, cancellation, uploads, and outputs. Global
ComfyUI endpoints are never considered tenant-safe merely because the Hub
injected a `comfy-user` header.

TARGET: The ComfyUI port remains private to the server's trusted network and is never
published through FRP. Browsers reach it only through Hub-owned `/comfyui/*` routes.

## Access Modes and Capabilities

TARGET: In authenticated mode, ordinary API keys can use ComfyUI workflows but
cannot mutate plugins. Trusted users may manage the recoverable shared model
store through `comfyui.models.manage`, which is enabled for API keys by
default. Admin may grant the explicit `comfyui.plugins.manage`
capability to selected keys. The grant is high risk and global: it authorizes
code and Python dependency changes in the one runtime shared by every ComfyUI user.
The grant/revoke control lives in the existing Admin API Key Settings modal and
is persisted through `PATCH /admin/api/keys/:id`; there is no separate user-role
editor.

TARGET: In trusted-LAN mode, authentication and authorization are intentionally
disabled. The private trusted-LAN identity receives `comfyui.plugins.manage` and all
other provider/ComfyUI capabilities without a DB grant. The UI does not pretend that
different browser users are isolated or separately attributable in this mode.

TARGET: Capability checks do not replace safety controls. All modes retain
method/path allowlists, request-size limits, registry validation, model-root
path confinement, approved model URL hosts, maintenance locking,
CSRF/same-origin protection, audit logging, and safe error shaping.

## Native User Selection

TARGET: Hub-provisioned native sessions bind one ComfyUI user id and the proxy
supplies it on every HTTP and WebSocket request. The Hub hides ComfyUI's
`/user-select` flow from normal launches: user discovery responses expose only
the bound profile and the workspace enters that profile automatically. A user
cannot create or select a different ComfyUI identity through the proxied UI.

TARGET: In trusted-LAN mode the same private internal identity is reused by all
callers. Its shared nature is explicit in the UI.

## Queue, History, Cancellation, and Output Ownership

TARGET: Every native `/comfyui/prompt` submission creates a Hub `comfyui_jobs`
owner record before or atomically with upstream submission. Native submissions
preserve the ComfyUI workflow body while the Hub supplies an unforgeable
client/job id and records the returned prompt id. In-flight durable API jobs
created before the retired public media API keep their owner records until they
reach a terminal state. Preflight jobs are marked diagnostic and excluded from
customer success/failure totals.

TARGET: For a normal native session:

- `GET /comfyui/queue` returns only running/pending entries owned by that session;
- `GET /comfyui/history` and `GET /comfyui/history/:id` return only owned prompts;
- queue delete and interrupt operations may name only owned prompt ids;
- retired durable API jobs remain resolvable for the owner for those operations until terminal;
- global queue clear, global history clear, model unload, and free-memory
  operations are denied;
- output/view requests resolve through owned output metadata, not an arbitrary
  caller-supplied filename;
- WebSocket progress events for another owner are filtered out.

TARGET: Native image uploads are rewritten into an opaque Hub-owned
`hub/<owner-namespace>` input subfolder; caller-supplied subfolders, output
upload types, and overwrite flags are discarded. Image-upload choices returned
by `/object_info` are filtered to that namespace, input previews require the
same namespace, and workflows that explicitly reference another Hub namespace
are rejected before enqueueing. Unmodeled upload mutations such as native mask
copying remain denied because they can read an arbitrary shared source image.

TARGET: Admin ComfyUI APIs may view the global queue and all Hub-owned ComfyUI jobs.
Trusted-LAN mode also grants the private identity global queue controls because
the deployment explicitly has no caller authorization boundary; destructive
actions still require CSRF, confirmation, and audit logging.

TARGET: Scheduling is FIFO within a user and round-robin across users so one
owner cannot monopolize the only worker. The Hub enforces applicable bounds
for native HTTP workflow body size, frame count, pixel dimensions,
execution timeout, and output retention. Rejection occurs before upstream
enqueueing and names the exceeded bound without exposing another owner.

TARGET (implemented locally): Do not impose an unfinished-job count
cap per owner or a total Hub backlog count cap, across native, agent, and
diagnostic sources. The previously proposed 1,000-job cap is withdrawn; remove
the former five-job cap rather than replacing it with another numeric cap.
Request batching, multiple connections, and transport choice do not change
queue admission rules. Database insertion and idempotency must remain atomic.
Actual persistence or resource failures must be reported safely, without
silently dropping accepted jobs. This is not a promise of infinite storage:
terminal-history retention is separate from active backlog growth.

Pending jobs remain durable in the Hub scheduler. The upstream dispatch window
is two jobs in total, counting running and upstream-queued jobs, not two running
jobs. Upstream work not submitted by the Hub also consumes the window. A free
slot is filled by the next owner under the same fair scheduler; submissions
from one batch do not reserve consecutive slots. Local dispatch claims and
accepted submissions not yet reflected in a queue probe must be accounted for
without double counting or concurrent oversubmission. If the upstream queue
cannot be inspected, do not dispatch additional work based on an assumed empty
queue.

The design does not rely on ComfyUI's in-memory pending queue as its durable
backlog. Existing plugin maintenance locking continues to block new dispatch
and must account for already dispatched waiting work as well as running work.
Task retention is owned by the approved maintenance section in spec 21.

## Plugin Management

TARGET: The operator enables a pinned ComfyUI Manager package/version in the image.
The Manager UI may render inside native ComfyUI, but Hub middleware is the
authorization and audit boundary for every mutating Manager request. Read-only
registry/package metadata may be shared; mutation endpoints are denied unless
the session has `comfyui.plugins.manage` or is Admin/trusted-LAN.

TARGET: A delegated `comfyui.plugins.manage` user may install, update, enable,
disable, and uninstall registry-listed custom-node packages through the
ComfyUI Manager UI. Arbitrary Git URLs, arbitrary pip commands, local archive
installation, shell/terminal execution, Manager security-level changes, core
ComfyUI upgrades, and model downloads are not delegated through the plugin
capability. Trusted users instead use the separate model-store UI and
`comfyui.models.manage` capability. Trusted-LAN mode bypasses the caller-role
restriction but the Hub still exposes only the modeled operations; arbitrary
shell execution is not an application feature.

## Shared Model Store

### Ops connection configuration and availability

TARGET: The Admin Services ComfyUI panel configures the private Ops agent
separately from the native ComfyUI base URL. It accepts an Ops base URL and
bearer token through the existing authenticated, CSRF-protected service-config
write route. The token is stored in the server's persistent service configuration
but is never returned by read APIs, rendered into the page, logged, or included
in ping diagnostics. Admin reads expose only the Ops URL, `hasToken`, and a
derived configured state. Leaving the token input blank on an update preserves
the stored token; an explicit clear action removes it. The URL must be a valid
HTTP(S) origin without embedded credentials, query, or fragment. It is an
operator-controlled private endpoint, not a user-provided download URL.

TARGET: The Hub reads the current persisted Ops URL and token for each Ops
request, rather than the retired environment variables. The Admin panel can
test `/v1/status` without exposing the token. A missing URL or token reports
an explicit unavailable/configuration error, while an unreachable relay or
agent reports an upstream availability error; neither is represented as an
empty model inventory. The Shared model store remains visible only when the
caller has `comfyui.models.manage`, and does not claim that downloads or
deletes work until the agent is configured and reachable. An inventory read
failure shows the error rather than an empty-inventory message and disables
new downloads until a successful refresh. No native ComfyUI
workflow path changes as part of this connection repair.

TARGET: The Admin dashboard Provider Status entry uses the current Ops service
check as its authoritative ComfyUI availability signal. An available service
with an explicitly healthy native engine is green (`Ready`), even when legacy
telemetry is disabled or unavailable. An unavailable Ops service is red
(`Unavailable`), and an explicitly unhealthy native engine is red (`Engine
unreachable`). A missing service check or unknown native engine health is
yellow (`Monitoring unavailable`); retired telemetry must not promote or
demote this service status. The detail shows the current service check time
when present, without exposing credentials.

TARGET: The Hub connects to the bearer-protected Ops agent at the private URL
configured in Admin. The token is provisioned through Admin, not the Hub
container environment. Preview configuration is independent and must not be
overwritten by production provisioning. Before reporting a production repair,
verify agent status, model listing, and the browser model-store panel with a
trusted key. Do not start a download or delete a model as a health probe.

TARGET: All authenticated API keys may list, download, and delete recoverable
model files through the ComfyUI page. Operations are performed by the private
Ops agent against `/home/bl/comfyui-models`, mounted read-write at
`/opt/ComfyUI/models`; this directory is outside the `~/Services` backup tree.

TARGET: Model operations accept any single safe ComfyUI model category,
relative paths below that category, and approved HTTPS download hosts.
Categories and filenames are rejected when they contain path separators,
`.`/`..` path components, control characters, or symlinks; the resolved target
must remain below `COMFYUI_MODELS_DIR`. There is no fixed category or file
extension allowlist, so custom nodes can add their own model directories and
file formats without a Hub update. Downloads are streamed to a temporary file
and renamed atomically. Deletes remove a single regular model file only;
arbitrary directories, path traversal, shell commands, and host filesystem
paths are not exposed. The model store is shared, so deleting a model can
affect another user's future workflow and is clearly confirmed in the UI.

TARGET: Model downloads must validate the response before committing it. HTML
and other web-page responses are rejected and removed from temporary storage,
even when the requested filename looks like a model file. Hugging Face
`/blob/` file links may be normalized to their `/resolve/` direct-file form;
other sources must provide a direct model response. A rejected response must
not leave a target or partial model file behind.

TARGET: Model download requests are asynchronous. The Ops agent returns a
download job id, exposes bounded job status with downloaded and total bytes,
and runs up to five independent model downloads concurrently (additional
jobs remain queued). Hugging Face URLs use the installed `huggingface_hub`
downloader when available so its retry/resume behavior is retained. The
`/app/comfyui` model panel reads the Hub download-list endpoint on open and on
manual refresh only; it never auto-polls. It renders an independent determinate
or indeterminate progress bar only for queued or running jobs. A completed job
is removed from the progress view after the next manual model-inventory
refresh; failed jobs remain as error cards until the next manual refresh
dismisses them.

TARGET: Model-download state is shared operational state, not private
per-session state. An authenticated model-management session may see the
active and retained recent download records for the shared model store, while
the Hub never exposes the submitting API-key id in the browser response. A
normal session may cancel only its own active download; cancellation is
explicitly shared-resource affecting and removes the temporary partial file.
Admin may cancel any active model download.

TARGET: Plugin state is global and persistent. The operator mounts dedicated
read-write custom-node and mutable Python dependency-overlay volumes; the base
image and model volume remain immutable. Every package is recorded by registry
id, source, requested version, resolved commit/version, actor, timestamps,
result, and restart requirement. Manager and plugin versions are pinned or
captured so a container rebuild does not silently change the active set.

TARGET: Exactly one plugin mutation runs at a time under a global maintenance
lock. Acquiring the lock stops new ComfyUI submissions, waits for the active ComfyUI job
to finish up to a bounded timeout, and leaves existing pending jobs queued.
Install/update scripts run with bounded time/output and secrets redacted. The
runtime restarts only when the operation requires it; health and node import
checks must pass before the lock is released. Failure leaves ComfyUI visibly
degraded, records safe logs, and offers Admin rollback to the last known plugin
manifest/image snapshot.

TARGET: Because custom nodes execute arbitrary Python in the shared runtime,
the grant dialog and native Manager banner state that a grantee can affect all
users, read shared ComfyUI inputs/outputs available to the worker, break dependencies,
or make ComfyUI unavailable. The capability is never granted by default.

## Worker and Installer Containment

TARGET: The ComfyUI worker runs as a fixed non-root uid, drops all Linux
capabilities, sets `no-new-privileges`, has no Docker socket/host namespace, and
uses a read-only root filesystem except explicit user/input/output/plugin/cache
volumes. Its network has no general outbound internet access. This limits but
does not make third-party Python safe.

TARGET: Registry download, dependency resolution, and install scripts run in a
separate constrained installer environment with bounded outbound access and no
mount of Hub credentials, other users' profile data, ComfyUI inputs/outputs, or the
model directory. The candidate plugin/dependency overlay is health-checked
before activation. The worker receives the resulting read-only plugin code and
dependency overlay on restart; only the Ops agent mutates the backing volumes.

TARGET: Once loaded, a plugin executes inside the shared worker and therefore
shares its process trust boundary. Per-plugin syscall, Python-import, or memory
isolation is not claimed. A fully malicious authorized plugin can still corrupt
the ComfyUI process or data the worker can write; recovery is restart/rollback, not
in-process containment.

## ComfyUI Ops Agent

TARGET: Hub must not run SSH or Docker commands from HTTP request handlers. A
small server-local Ops agent exposes a versioned private-network API authenticated by
a server-to-server secret. Browser responses never contain its base URL or
token.

TARGET: The agent provides read-only snapshots of:

- ComfyUI `/system_stats`, health, version, and startup arguments;
- global ComfyUI running/pending queue counts and prompt ids;
- ComfyUI worker/container state and restart count needed for service
  operations.

Physical host, filesystem, temperature, and whole-accelerator telemetry comes
from the independent read-only agent defined by `24-hardware-monitor.md`. The
ComfyUI agent does not provide Hardware Monitor with process/container
attribution.

TARGET: The agent also owns narrowly modeled plugin apply/restart/rollback
operations requested by authenticated Hub server calls. It does not expose a
general shell, Docker API, arbitrary file read/write, or arbitrary process
control endpoint.

TARGET: Ops-agent calls have short timeouts and freshness timestamps. Agent
unreachability must not stop the Hub or ComfyUI durable-job monitor; Admin
renders ComfyUI service state as unavailable without erasing durable job state.
The Dashboard ComfyUI status lamp uses the failure/red tone when the current
service probe says the ComfyUI operations service or native engine is
unavailable. The Admin ComfyUI page loads status, durable jobs, model
inventory, and download records independently: a failed upstream read must not
replace the page with a page-wide gateway error or hide successfully loaded
durable job history. Model-store read failures are reported inline in that
section.

## Admin API

CURRENT: `/admin/api/comfyui/status` and `/admin/api/comfyui/metrics` still
carry legacy single-Rebecca hardware and workload-attribution fields. They
remain available during migration but are not a multi-target data source.

TARGET: Admin-session routes are:

| Route | Purpose |
| --- | --- |
| `GET /admin/api/comfyui/status` | Current ComfyUI health, maintenance state, queue, and aggregate job counters. |
| `GET /admin/api/comfyui/jobs` | Paginated global ComfyUI jobs with owner name, source, state, timing, prompt id, output count, and safe error. `limit` and `offset` are bounded and the response includes `total`, `offset`, `limit`, and `hasMore`. |
| `GET /admin/api/comfyui/jobs/:jobId` | Admin-only, read-only durable job detail: metadata, recorded workflow parameters, output metadata, and safe error. Unknown job ids return `404`. |
| `GET /admin/api/comfyui/models` | Shared model-store inventory for Admin. |
| `GET /admin/api/comfyui/models/downloads` | All active and retained shared model-download records for Admin. |
| `POST /admin/api/comfyui/models/download` | Start a shared model-store download as Admin. |
| `POST /admin/api/comfyui/models/download/:id/cancel` | Cancel any active shared model download as Admin. |
| `POST /admin/api/comfyui/models/delete` | Delete one recoverable shared model file as Admin. |
| `GET /admin/api/comfyui/plugins` | Installed packages, versions, update state, health/import result, and recent safe audit rows. |
| `POST /admin/api/comfyui/plugins/actions` | Admin install/update/enable/disable/uninstall/rollback action under CSRF and maintenance lock. |
| `POST /admin/api/comfyui/queue/actions` | Confirmed owner-aware cancel/dequeue actions; global destructive actions require explicit confirmation text. |

TARGET: After `/admin/hardware` uses the independent agent and has completed
one retention window, legacy hardware fields are removed from
`/admin/api/comfyui/status` and `/admin/api/comfyui/metrics` is removed. No
Spark data is ever added to either legacy route.

TARGET: Success/failure counts come from Hub-owned jobs, not current ComfyUI
history. The response includes 24-hour, seven-day, and lifetime submitted,
completed, failed, cancelled, and timed-out counts plus success rate and
duration p50/p95. Native prompts are included after ownership interception;
preflight is reported separately.

## Admin UI

TARGET: `/admin/comfyui` uses the shared `SquareTabs` navigation, outside the
single `.page-body` scroll surface, with two sections:

- **Overview** (default): the compact service/Hub-queue status strip, essential
  24-hour/7-day outcome summaries, and the paginated current/recent jobs table.
- **Model store**: shared model inventory, download form, and active/recent
  download records with Admin cancellation.

Switching tabs preserves the jobs page and unfinished model-download form
values. Each panel exposes its tab association to assistive technology and
uses the shared keyboard/focus behavior. The standalone sentence
“Shared runtime: queue actions and model changes can affect every ComfyUI
session.” is removed. Shared-file context remains in the model-store
description and destructive-action confirmations; removal of the banner
does not change authorization, cancellation, or deletion safeguards.

TARGET: Every current/recent job row has a **Detail** button, including
completed, failed, cancelled, and Hub-pending jobs. It opens the shared
accessible `Modal` and fetches that job's detail on demand, rather than
including workflow payloads in the polled list. The modal shows full job
and upstream prompt ids, owner (respecting the existing key-name visibility
setting), state/source, recorded timestamps, safe error, output metadata,
and the submitted workflow parameters. Workflow nodes show their ids,
class types, and inputs without assuming a specific workflow or model;
an expandable formatted JSON view exposes the same sanitized snapshot.
Large values wrap or scroll within the dialog without widening the page.

The queue strip counts Hub durable jobs, not raw upstream ComfyUI queue
entries; its caption must not claim otherwise.

Detail is served from the Hub's durable record, including before upstream
submission and while ComfyUI is offline; inspecting it never executes a
workflow or requires an upstream request. The endpoint requires Admin auth
and sends `Cache-Control: no-store`. Do not expose Hub credentials, cookies,
configured private service URLs, or internal transport metadata. Known
credential-bearing fields in recorded inputs are recursively redacted in
the response, including the JSON view. The snapshot contains `prompt` and
optional `outputs_to_execute`, not transport `client_id` or arbitrary
`extra_data`. Safe owner record ids remain visible (they are not API-key
credentials). Absent or unreadable legacy payloads
have an explicit unavailable state rather than fabricated parameters.
Loading, not-found, and request-error states remain inside the dialog.
Closing or changing jobs must not allow an older response to populate a
different job's detail. Escape, Close, and focus restoration follow the
shared modal contract.

TARGET: Spacing follows `web/shared/DESIGN.md`: the Admin page root owns
the 16px vertical gaps and standard page padding. Status cards and the jobs
section have consistent internal insets; remove ad-hoc sibling margins
that double the page gap. Job-row actions stay aligned with a distinct
Detail action and secondary cancellation action. Status cards stack below
768px, wide tables use the standard horizontal overflow treatment, and
the dialog remains usable on narrow screens. Changes to the shared
model-store component, if needed, must preserve and verify its user-app
consumer as well.

TARGET: Dashboard contains a compact ComfyUI summary card linking to
`/admin/comfyui`. The page polls current ComfyUI status and the selected jobs
page every five seconds while visible, because the queue is the only state that
changes without user action. The shared model store is read like the `/app`
model panel already does: on entering the Model store tab, on manual refresh,
after a store mutation, and every five seconds only while a download is active.
It never polls the model inventory while idle. The page pauses live polling
when hidden and marks unavailable service state without erasing durable job
data. It does not duplicate the native ComfyUI workspace.
Regression verification covers both tabs and preserved state, banner removal,
detail for pending and terminal jobs, offline/absent payload behavior,
Admin-only detail access and redaction, request races, dialog keyboard/focus
behavior, and desktop/mobile layout without doubled section spacing.

TARGET: The Admin ComfyUI page does not duplicate the Hardware Monitor and
does not link to it from the page header; the Admin left navigation is the
single entry point for hardware telemetry. The legacy Shared plugins and
Plugin audit panels are not rendered on this page. Native ComfyUI Manager
support and its capability-gated routes remain separate from this Admin
operations surface until explicitly retired.

TARGET: Admin exposes the separate Hardware Monitor defined by
`24-hardware-monitor.md`. ComfyUI Operations does not link to it or duplicate
physical hardware cards, charts, selectors, or workload-attribution metrics;
the Admin left navigation is the single entry point.

## Public/User Discovery

TARGET: Authenticated `/api/comfyui/config` adds only capability booleans needed to
render allowed UI, including `comfyui.capabilities.pluginsManage` and
`comfyui.capabilities.modelsManage`. It never
returns the Ops-agent URL/token, server URL, other users, global job details,
or unredacted plugin logs. Trusted-LAN mode returns this capability as true.

TARGET: Plugin mutation attempts from native ComfyUI receive stable 403 errors
when the capability is absent and stable 423 maintenance errors when a global
plugin operation holds the worker lock. The UI explains both states.

TARGET: The authenticated `/app/comfyui` page always renders an in-app model
management guide. The guide explains the difference between Hub model-store
downloads and the native ComfyUI missing-model `Download` action, names the
shared-server deletion behavior, and includes one concrete SDXL checkpoint
example with category, filename, and HTTPS source URL. The guide is
bilingual through the app i18n dictionary; it must not expose internal host or
deployment names. Users without `comfyui.models.manage` still see the guide
and the permission explanation, while the model-store controls remain hidden.

## Automated Acceptance

TARGET: Tests cover:

- trusted-LAN access grants every provider/ComfyUI capability without credentials;
- `GUEST_MODE=1` alone does not enable trusted-LAN access and all guest-mode
  runtime/config/UI identifiers are removed;
- authenticated keys default to no plugin capability and Admin grant/revoke is
  durable;
- a user cannot see/cancel another user's queue, history, output, or WebSocket
  progress;
- native prompt submissions create owner records and retired durable API jobs remain resolvable until terminal;
- Manager mutations are denied, allowed, audited, serialized, and safely
  classified by operation;
- maintenance locking blocks submissions and health-checks restart/rollback;
- Admin aggregate counters exclude preflight;
- ComfyUI Operations does not duplicate Hardware Monitor metrics;
- Ops-agent URLs, tokens, raw installer output, API keys, and upstream URLs do
  not leak to browser responses.

TARGET: Route tests use fake ComfyUI/Ops-agent servers. Deployment acceptance
runs read-only ComfyUI status first; real plugin mutation tests use a
designated harmless fixture package and require explicit operator initiation.
