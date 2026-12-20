# Target ComfyUI Media Gateway Spec

Status: Native workspace and model store implemented. Durable server-side job
tracking added 2026-08-10; programmatic durable-media REST API retired
2026-09-16. Agent WebSocket, revised scheduling, and retention maintenance are
implemented locally; publication is a separate release action.

CURRENT: The operator-managed ComfyUI service exposes the native API on port
`8188` with `--multi-user`. The upstream GPU service and any LLM service remain
separate containers.

## Scope and Boundary

TARGET: The ComfyUI deployment is a native media runtime, not an LLM provider.
It must not be added to the `Provider` union, `/api/v1/models`, LLM provider
priority, or chat model selector.

CURRENT: ai-proxy-hub exposes the short-lived native workspace session plus
the model-store actions. It does
not translate ComfyUI workflows into an LLM or OpenAI media protocol, and it
does not expose an arbitrary upstream path passthrough.

TARGET (implemented locally): Keep the native HTTP/WebSocket
gateway for the unmodified ComfyUI UI and add a separate agent-facing WebSocket.
Both use the same durable task engine and ownership policy. The native gateway
is a compatibility boundary, not a second custom REST task API. The proposed
agent protocol is defined in
[`comfyui-agent-websocket.md`](comfyui-agent-websocket.md).

## Configuration

TARGET: Configure the service with:

```env
Configure the private ComfyUI base URL in **Admin → Providers → Extra**.
```

The operator publishes ComfyUI only on a private server address so the Hub can
reach it without a client-side tunnel. Keep the port private to the trusted
network; do not publish it through the public reverse proxy or FRP.

Rules:

- Empty URL means ComfyUI media is disabled.
- A non-empty URL means ComfyUI is configured; reachability is checked lazily by
  the concrete action and must not prevent the main server from starting.
- The URL is server-side only and must never appear in `/api/comfyui/config` or web
  responses.
- Native workspace access requires the upstream ComfyUI instance to run with
  `--multi-user`; the Hub refuses to issue a native workspace session when the
  upstream does not advertise the multi-user registry.
- The web app does not ship or select a workflow. Workflow graphs, templates,
  nodes, and outputs are managed by ComfyUI. The Hub authenticates callers and
  owns durable task admission, scheduling, and tenant authorization for both
  the native workspace and the approved agent surface.

## Public API

Hub `/api/comfyui/*` REST actions and the approved agent WebSocket upgrade
use `Authorization: Bearer <api-key>`. Native `/comfyui/*` HTTP and WebSocket
requests use the issued workspace Cookie, not a Bearer header alone.
Existing trusted-LAN access rules remain owned by spec 22. Applicable media
rate limiting and key usage tracking apply to the authenticated surfaces.

| Public route | Purpose |
| --- | --- |
| `POST /api/comfyui/native/session` | Issue the short-lived native workspace capability and return `{ path: "/comfyui/" }`. |
| `/comfyui/*`, `/comfyui/ws` | Capability-protected native ComfyUI workspace (canvas, queue, history, outputs, uploads, cancellation, progress). |
| `WS /api/comfyui/ws` | Agent tasks, uploads, and progress; output downloads reuse native `/comfyui/view`. |
| `GET /api/comfyui/models` | List recoverable shared model files (capability `comfyui.models.manage`). |
| `POST /api/comfyui/models/download` | Start an asynchronous model download (capability `comfyui.models.manage`). |
| `GET /api/comfyui/models/downloads` | List active and retained shared model download jobs with progress (capability `comfyui.models.manage`); actor ids are never returned. |
| `GET /api/comfyui/models/download/:jobId` | Read one shared model download job (capability `comfyui.models.manage`). |
| `POST /api/comfyui/models/download/:jobId/cancel` | Cancel the caller's active model download (capability `comfyui.models.manage`). |
| `POST /api/comfyui/models/delete` | Delete one shared model file (capability `comfyui.models.manage`). |
| `POST /api/comfyui/plugins/actions` | Capability-gated delegated Manager actions (owned by `22-comfyui-operations-and-plugins.md`). |

## Retired Programmatic Durable-Media API

TARGET: The Hub no longer registers the programmatic durable-media routes
`POST /api/comfyui/prompt`, `GET /api/comfyui/jobs`,
`GET /api/comfyui/jobs/:jobId`,
`GET /api/comfyui/jobs/:jobId/outputs/:outputIndex`,
`GET /api/comfyui/history/:promptId`, and `GET /api/comfyui/view`.
Currently these operations use the native workspace. The approved agent
WebSocket adds task operations without restoring these REST routes, and output
downloads continue to use the native compatibility gateway.

TARGET: The internal durable job engine, the `comfyui_jobs` table, their
history rows, and the server-side monitor remain in place. Native `/comfyui/`
queue/get/interrupt ownership (owned by `22-comfyui-operations-and-plugins.md`)
and Admin job observation are built on that engine, and jobs that were
submitted before retirement (including durable API jobs still in flight) keep
draining or being reported through the same internal engine.

## Extra Discovery

TARGET: When an Admin-persisted ComfyUI base URL is configured, authenticated `GET /api/comfyui/config`
adds:

```ts
{
  comfyui: {
    enabled: true;
    capabilities: {
      pluginsManage: false, // per-key booleans, spec 22
      modelsManage: true,
    },
    modelsPath: "/api/comfyui/models";
    modelDownloadPath: "/api/comfyui/models/download";
    modelDeletePath: "/api/comfyui/models/delete";
    nativeSessionPath: "/api/comfyui/native/session";
    nativePath: "/comfyui/";
    agentWebSocketPath: "/api/comfyui/ws";
    protocol: "comfyui-native";
  }
}
```

When unset, `comfyui` is omitted or marked disabled; the response must not
leak the configured upstream URL.

## Web App

TARGET: Add a ComfyUI page to the authenticated user app, shown only when
`comfyui.enabled` is true. The page provides exactly two capabilities, because
everything else belongs to the native workspace:

- a primary launcher for the full native ComfyUI workspace;
- the shared model store: download the models a workflow needs, track those
  downloads, and delete recoverable model files.

TARGET: The page leads with the launcher as the dominant first-view surface
(the user's primary need is to reach the native workspace) and hosts the model
store as the second section. The how-to guide (store usage plus the native
Download-button semantics) lives inside the model-store section as a collapsed,
on-demand details block and must not occupy its own peer section. At most two
level-1 sections render: the launcher hero and the model store. The `--font-number`
scale is the sanctioned size for the launcher headline (the only oversized
headline on a user-app landing surface; see `web/shared/DESIGN.md` section 13).

TARGET: Workflow submission, job watching, cancellation, queue, history,
output viewing, and uploads are owned by the native workspace at `/comfyui/`
and never re-rendered on the Hub page.

TARGET: Model progress on the Hub page is user-initiated only. The page must
not poll or auto-refresh; a manual refresh button loads the current model
inventory and active downloads. The whole page (launcher state and model
store) loads once on open and on explicit user action only.

TARGET: Admin preflight performs a read-only ComfyUI connectivity check. It does
not choose, submit, or validate a product workflow; workflow execution remains
inside the native ComfyUI workspace.

The web page must not put the API key in a media URL. The model store is the
only Hub-media surface; it responds with JSON job metadata, never media bytes.
Native media stays behind the capability-protected `/comfyui/` workspace.

## Native ComfyUI Workspace

TARGET: The ComfyUI app provides a same-origin native ComfyUI workspace at `/comfyui/`.
This remains the Hub web app's workflow surface: an authenticated user can use
ComfyUI's own canvas, node browser, uploads, queue controls, history,
previews, and real-time progress without a Hub-owned workflow editor or
protocol translation.

TARGET: `POST /api/comfyui/native/session` authenticates with
the normal Hub API key and returns `{ path: "/comfyui/" }`. The Hub sets a short-lived,
HttpOnly, same-origin ComfyUI workspace cookie scoped to `/comfyui/`; the API key is never
placed in a URL, iframe URL, WebSocket query, or forwarded to ComfyUI. The
workspace cookie is an opaque server-issued capability and expires after a
bounded idle window; restarting the Hub invalidates existing capabilities.

TARGET: allowed HTTP methods and WebSocket upgrades below `/comfyui/` are
reverse-proxied to the configured ComfyUI base URL with the `/comfyui` prefix
removed. Request bodies, multipart uploads, binary previews, response headers,
and WebSocket frames are streamed without changing the ComfyUI protocol except
for the owner/job metadata explicitly injected by
`22-comfyui-operations-and-plugins.md`. Queue, history, output, cancellation, and
Manager operations also apply that document's ownership/capability filters. The
Hub rejects the route when ComfyUI is not configured and never publishes the
upstream URL.

TARGET: The app makes the native workspace the sole ComfyUI entry point from
the Hub app. The launcher may synchronously reserve a blank tab before creating
the native session, but after the session succeeds it must navigate only that
reserved tab to `/comfyui/`. If a new tab cannot be opened or is closed early,
the app reports the failure and must not fall back to navigating the current
Hub tab.

TARGET: The ComfyUI service runs with `--multi-user`. The Hub maps each API-key
identity to one stable ComfyUI user id and injects that id as the trusted
`comfy-user` request header for native HTTP and WebSocket traffic. Browser
supplied `comfy-user` headers are discarded and cannot select another profile.
Trusted-LAN mode uses one explicit shared internal profile. The mapping must be
durable across Hub restarts and must not store or expose an API key.

TARGET: Multi-user mode isolates ComfyUI user data such as settings, workflows,
and userdata; it does not isolate the GPU, loaded models, global queue,
custom-node installation, or output storage. The ComfyUI UI must state this shared
compute boundary. The upstream remains private; a reverse proxy may forward
`/comfyui/` and WebSocket upgrades to the Hub, but FRP must not publish ComfyUI
directly.

TARGET: Shared queue ownership, delegated plugin management, maintenance
locks, and Admin ComfyUI service state are owned by
`22-comfyui-operations-and-plugins.md`. Physical hardware telemetry is owned by
`24-hardware-monitor.md`. The native proxy must apply those route-level
ownership and capability rules; ComfyUI's `--multi-user` profile header alone
is never treated as queue, history, output, or plugin isolation.

### Current Native API Reference

Native requests use the `comfyui_native_session` cookie issued by
`POST /api/comfyui/native/session`; a Bearer API-key header by itself
does not authenticate `/comfyui/*`. Browser callers retain the HttpOnly
cookie automatically. CLI callers must save the session response's cookie
with `curl -c` and reuse it with `curl -b`. The session is idle-expiring
and does not survive a Hub restart; request a new session when needed.

The following is the current common workflow surface, not an exhaustive
list of stock ComfyUI, frontend asset, userdata, or custom-node routes:

| Method | Hub gateway path | Request / result |
| --- | --- | --- |
| `POST` | `/comfyui/prompt` | Native API-format graph in the `prompt` object; optional `client_id`, `extra_data`, and `outputs_to_execute`. Returns `{ prompt_id }`, which may initially be a durable Hub job id before upstream submission. |
| `GET` | `/comfyui/queue` | Returns this owner's durable `queue_running` and `queue_pending`, including jobs waiting in the Hub. |
| `POST` | `/comfyui/queue` | `{ "delete": ["visible-prompt-id"] }` cancels named owned jobs. Unmodeled global queue operations are rejected. |
| `POST` | `/comfyui/interrupt` | Cancels this owner's visible active job; it is not unrestricted global worker interruption. |
| `GET` | `/comfyui/history` | Owned history only; upstream history can be absent while the service is offline or a job has not been submitted. |
| `GET` | `/comfyui/history/:promptId` | Looks up owned history using the visible Hub/upstream prompt id. |
| `GET` | `/comfyui/view` | Query parameters `filename`, `subfolder`, and `type` identify an authorized output or namespaced input file. |
| `POST` | `/comfyui/upload/image` | Multipart image upload; the Hub enforces the owner's input namespace. Use returned path metadata in subsequent workflows. |
| `GET` | `/comfyui/object_info` | Node definitions, with foreign input-image choices filtered out. |
| `GET` | `/comfyui/object_info/:nodeClass` | Definitions for one node class, with the same input ownership filtering. |
| `WS` | `/comfyui/ws` | Session-authenticated workflow progress and previews with the ownership filtering defined by spec 22. |

When an owned native history read observes a successful completed upstream job,
the Hub must persist its output ownership before exposing that completion, for
both individual and list history. An immediate authorized `/view` request must
not depend on the next background monitor tick. Never revive cancelled or
failed jobs or authorize outputs from an error response; other owners remain
unable to access the files.

Read-only native metadata such as `/comfyui/system_stats`,
`/comfyui/models`, `/comfyui/models/:folder`, and
`/comfyui/workflow_templates` is supplied by the installed upstream
version. These native model metadata routes are distinct from the Hub's
capability-gated shared model-store REST endpoints listed above.
This reference does not authorize unrestricted history clearing, model
unloading, user management, plugin mutation, or arbitrary upstream routes.
Admin endpoints and their authentication/CSRF contract are owned by spec 22.

Acceptance criteria for the native workspace:

- opening `/comfyui/` without a fresh Hub-issued workspace capability returns 401;
- the launch response contains no API key and no configured upstream URL;
- the native ComfyUI HTML and its relative assets load through `/comfyui/`;
- a native `POST /prompt` graph reaches ComfyUI unchanged after prefix removal;
  only Hub-owned client/job metadata may be injected;
- allowed `/upload/*`, `/view`, `/history/*`, `/queue`, `/interrupt`, and other
  native routes preserve their method, body, status, content type, and binary
  data after ownership/capability filtering;
- `/ws` upgrades through `/comfyui/ws` and forwards owned text, JSON, and binary
  frames while filtering other owners' progress events;
- the Hub rejects an unconfigured ComfyUI workspace and never forwards the Hub
  workspace cookie or API key upstream;
- two API-key identities receive different stable `comfy-user` values, while
  repeated requests from one identity receive the same value;
- a client-supplied `comfy-user` value cannot override the Hub mapping;
- every job-resolving native route resolves through the durable job engine,
  including retired durable API jobs that were in flight before the public
  media API was removed;
- the retired public routes (`prompt`, `jobs`, `history`, `view`) are not
  registered and return 404 for API-key callers.

## Job retention maintenance

Retain each request independently; do not introduce workflow templates,
cross-request deduplication, or payload compression for this change.

- Interpret three months as a rolling 90-day retention window, measured from
  terminal completion rather than submission. Delete only rows strictly older
  than the cutoff. Use `updated_at` when a legacy terminal row has no
  `completed_at`.
- Eligible terminal statuses are `completed`, `failed`, `cancelled`, and
  `timed_out`, across all job sources. Never delete `submitting`, `queued`, or
  `running` jobs, regardless of age.
- Run maintenance on service startup and once every 24 hours. Delete in bounded
  batches with event-loop yields to avoid a long synchronous SQLite operation.
  Failures must be logged without stopping dispatch or the next scheduled run.
  Shutdown must cancel the maintenance timer and prevent further batches.
- Delete only Hub `comfyui_jobs` records, including their payload, outputs
  metadata, and error, plus associated expired task references. Hub staging
  input reclamation follows the retry-aware retention rules in
  `comfyui-agent-websocket.md`; inputs remain until no retained task needs them.
  Do not delete upstream media, upstream history, models,
  uploads, user mappings, plugin audit records, or unrelated request logs.
- Expired jobs disappear from Hub history and details. Their deleted ownership
  records no longer authorize Hub-proxied output downloads; remaining upstream
  files must not become accessible through an ownership-check bypass.
- SQLite may reuse freed pages; maintenance must not run `VACUUM` or force a WAL
  checkpoint. Immediate physical file shrinkage is not promised.

Acceptance tests must cover the exact cutoff, legacy timestamp fallback, all
terminal statuses and sources, preservation of old active jobs, bounded batches,
startup/daily scheduling, failure recovery, and shutdown cancellation.

## Deferred

TARGET: Server-side workflow-definition storage, per-user ComfyUI processes,
hardware partitioning, and multi-instance ComfyUI routing remain deferred. Native
node discovery and uploads remain proxied, while queue/history/output ownership
and plugin mutations are constrained by `22-comfyui-operations-and-plugins.md`.
The old programmatic durable-media REST routes remain retired. The approved
agent-facing direction is a separate WebSocket plus HTTP-only output downloads
through the existing native compatibility gateway, not restoration of REST
task CRUD or addition of a separate download route. Its protocol is defined in the linked design and implemented locally.
