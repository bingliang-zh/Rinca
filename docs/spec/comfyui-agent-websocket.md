# ComfyUI Agent WebSocket Design

Status: Implemented locally; not yet deployed.
Implementation is covered by focused scheduler/storage tests and real-socket
agent/native gateway integration tests. Production publication is separate.

## Boundaries

- Preserve `/comfyui/*` HTTP and `/comfyui/ws` native compatibility for the
  unmodified ComfyUI UI. Keep authentication, profile isolation, task ownership,
  safe uploads, and restricted shared-runtime operations.
- Add `/api/comfyui/ws` for CLI and agent tools. Authenticate an upgrade
  with `Authorization: Bearer <api-key>` using the existing key and media access
  policy. Do not accept credentials in query strings or forward Hub credentials
  upstream. Disabled or revoked access must also be enforced on an open socket.
- Do not add custom REST `prompt`, `tasks`, `jobs`, or `batch` routes. Existing
  shared model/plugin REST administration is outside this task protocol.
- Output downloads use HTTP only through the existing native compatibility
  gateway, never the agent WebSocket. Do not add a separate download route or
  restore REST task CRUD.
- Reuse the durable job engine; do not implement a separate agent queue or
  translate workflow graphs into another protocol. "Faster" means fewer
  round trips and pushed updates, not priority over native users.
- Scheduling and queue admission belong to spec 22; retention belongs to spec 21.
  Each task stores its own complete request, without templates, deduplication,
  or compression.

```mermaid
flowchart LR
  UI["Native ComfyUI UI"] --> N["Native HTTP / WS gateway"]
  A["CLI / agent tools"] --> W["Agent WebSocket"]
  N --> P["Shared authentication / ownership policy"]
  W --> P
  P --> J["Durable task engine"]
  J --> D[("Hub SQLite")]
  J --> C["Private ComfyUI runtime"]
```

## Control Protocol

Text frames contain versioned JSON envelopes:

```json
{
  "version": 1,
  "request_id": "request-001",
  "type": "tasks.submit",
  "data": {
    "tasks": [
      {
        "submission_id": "caller-stable-task-001",
        "client_ref": "clip-001",
        "prompt": {}
      }
    ]
  }
}
```

The graph above is a structural example, not a runnable workflow.
Responses echo `request_id` and carry either `data` or a stable error
`code` and safe `message`. Unknown operations are rejected, never proxied as
arbitrary upstream paths. Request ids correlate responses; submission ids
provide persistent, owner-scoped idempotency and are not interchangeable.

| Operation | Semantics |
| --- | --- |
| `tasks.submit` | Submit an ordered array of independent complete workflows. |
| `tasks.get` | Read an array of owned task ids with status, errors, and output references. |
| `tasks.cancel` | Cancel an array of owned task ids with per-item results. |
| `tasks.subscribe` | Subscribe to updates for explicit owned task ids. |
| `tasks.unsubscribe` | Stop the selected subscriptions. |
| `files.upload.begin` | Declare a safe filename, size, and SHA-256; reuse an owned verified blob or begin binary upload. |
| `files.upload.finish` | Validate length/checksum and atomically finalize an owned input file. |
| `files.upload.abort` | Abandon an incomplete upload. |

APPROVED: Do not impose Hub-defined default limits on tasks or ids per operation,
JSON control-message size, uploaded-file size, or binary-chunk size. Upload
admission instead inherits the detected upstream limit described below. The earlier
draft values (100 items, 8 MiB, 64 MiB, and 256 KiB) are withdrawn. Do not
silently reintroduce them through WebSocket library defaults or reuse native
HTTP body-size limits for this protocol. There is no unfinished-task count cap;
keep the approved upstream dispatch window from spec 22.

Implementation must also remove or bypass the current shared job engine's
8 MiB workflow check for agent submissions; merely disabling a transport limit
is insufficient. Preserve native HTTP JSON compatibility limits separately.
Likewise, the existing native upload helper buffers multipart input and caps it
at 64 MiB: both checks are Hub code, not upstream ComfyUI limits. Do not reuse
that buffered helper for unrestricted agent uploads. Agent uploads first stream
to persistent Hub staging storage; transfer their required inputs through the
upstream upload operation only when dispatching the referencing task.
Do not assume Hub storage and remote ComfyUI input storage share a filesystem.

## Upstream Upload Limit Discovery

At initial upstream contact, read ComfyUI `/system_stats` server-side and inspect
`system.argv` for `--max-upload-size VALUE` or `--max-upload-size=VALUE`.
Parse numeric values with the upstream's semantics, including duplicate options
and MiB-to-byte conversion. When a successfully retrieved valid argv array
contains no explicit option, use the approved fallback of 100 MiB
(104,857,600 bytes), matching the standard ComfyUI default. Missing, invalid,
or unsupported metadata means discovery failed; it is distinct from a valid
argv array with an absent option.

Both agent file staging admission and native HTTP uploads use the discovered
upstream upload budget rather than an independent Hub 64 MiB cap. Native uploads
must also become streaming; increasing the existing whole-body buffer is not
an acceptable implementation. File bytes and HTTP multipart request bytes are
different quantities: account for the actual encoded upstream request overhead
when applying a request-body budget, not an arbitrary safety-margin deduction.
Do not confuse this upload budget with WS chunk size or control-message size.

Refresh discovery when the configured upstream changes, on reconnection, and
before materializing staged inputs for dispatch. If the upstream limit has
changed, revalidate staged input requests before uploading; never submit a graph
whose inputs failed materialization. Discovery failures must surface a safe
availability/limit-unknown error without inventing a numeric cap. They must not
prevent Hub startup or unrelated operations. Keep full argv server-side and do
not expose it in WS responses or diagnostics; return only sanitized limit
metadata to clients. This detects upstream configuration; it does not modify
ComfyUI's startup parameters.

Absence of these size/count caps does not remove authentication, validation,
rate limiting (120 task submission items/control operations per minute per
owner, shared across agent connections), backpressure, streaming, upload
timeouts, or temporary-file
cleanup. Process large batches incrementally rather than promising unlimited
memory or disk availability. Transport configuration and parsing must avoid
unbounded whole-message buffering; resource and I/O failures must produce safe
errors without crashing the service or rolling back previously accepted tasks.
Spool/validate a complete JSON envelope before committing its items so malformed
trailing JSON cannot partially submit an invalid operation. This requirement
does not imply constant-memory execution of an arbitrarily large individual
workflow: the existing executor materializes one graph at dispatch.

## Partial Acceptance and Retry

- Process submissions in array order, using the same single-task validation and
  atomic persistence for each item. A rejected item does not roll back earlier
  items or prevent later valid items from being evaluated.
- Return one result per item in input order with `client_ref`, `task_id` and
  status, or a safe error. Ownership identity comes only from socket auth.
- Authentication failure and malformed envelopes fail the whole operation
  before processing items. Large valid requests must not be rejected solely
  for exceeding one of the withdrawn draft size/count caps.
- Require a `submission_id` for each task. A same-owner replay with the same
  canonical request returns the existing task; different content is a conflict.
  Retry lookup precedes insertion. Concurrent retries create one task.
- Persist only the idempotency identifier and canonical request digest alongside
  the task, not a second workflow copy. The guarantee lasts for the retained
  task's lifetime; maintenance expires it with the task.
- A socket disconnect does not cancel accepted tasks. A retry after disconnect
  resumes logically through per-task idempotency even if the response was lost
  partway through processing a batch.
- Unknown and foreign task ids must be indistinguishable to callers.

## Binary Transfers and Events

V1: one active binary upload per connection, with JSON control
messages allowed during it. A successful control acknowledgement establishes
the transfer id and expected size before incoming binary frames
are accepted. Additional uploads return a busy error rather than
being silently mixed. Upload bytes are streamed to temporary storage, never
accumulated as a whole file in memory or encoded as Base64 JSON.

`files.upload.finish` finalizes an owned staged file on the Hub and returns its
input reference; it does not immediately upload the file to ComfyUI. Tasks
explicitly declare their staged input dependencies in addition to the complete
workflow. Validate ownership and completed staging before accepting a task.
Persist those dependencies with the task without duplicating file bytes per
request. Staging paths and ownership metadata must survive a Hub restart.

After the scheduler selects a task and reserves an upstream dispatch slot,
stream its required staged inputs to ComfyUI's namespaced input storage and
verify successful upload before sending `/prompt`. Upstream upload errors must
not submit a workflow with missing inputs or stall unrelated owners forever.
Keep the dispatch reservation while preparing inputs so concurrent dispatches
cannot exceed the window. Transfers and prompt submission use the same owner
and input-namespace policy as the native gateway. The native UI's existing HTTP
upload behavior remains unchanged.

Do not promise that a Hub-only staged reference is already usable by the native
UI before it has been materialized upstream. Preserve finalized staged files
needed by accepted tasks across socket disconnects; clean up only incomplete
uploads on disconnect. V1 restarts incomplete uploads rather than promising
resumable byte offsets. Socket and stream backpressure
must bound memory on slow consumers. Output bytes are not sent over this socket;
`files.read` and other download operations are unsupported.

## Staged Input Retention

APPROVED: Finalized inputs referenced by retained tasks must remain available
for task retry. Store file bytes under the persistent data directory (for
example, `server/data/comfyui-staging/`), not OS `/tmp`; SQLite stores ownership,
file metadata, and task dependencies, not the media bytes.

Do not delete staged inputs on task completion or successful upstream upload.
Keep them for the referencing task's entire lifetime, including the 90-day
terminal retention window owned by spec 21. Active tasks retain their inputs
regardless of age. If an input is shared by multiple tasks, delete it only after
the last retained task reference is removed. A retry that creates a new task
must attach its input references atomically before maintenance may reclaim
them; the new task retains those inputs for its own lifetime.

Task cleanup removes expired references before reclaiming unreferenced input
files. Coordinate retry and cleanup to avoid deleting an input during
acceptance or dispatch; failed file deletion is retried by maintenance.
Incomplete uploads still follow disconnect/timeout cleanup and are not
retry-ready inputs. Finalized uploads never attached to a task expire after 90 days from upload;
retained task references always override file age. Do not use a shorter orphan
TTL. Storage must be backed up with the task database.

Only Hub staging files are reclaimed here; do not delete upstream ComfyUI
inputs, outputs, models, or unrelated files.

## Verified Input Content Reuse

APPROVED: Deduplicate staged input file bytes, not workflow requests. Before
uploading bytes, the client supplies SHA-256 and byte size to
`files.upload.begin`. If the same owner already has a finalized, server-verified,
present staged blob with that digest and size, return an owned file reference
and `upload_required: false`; no binary transfer is opened. Otherwise return
`upload_required: true` and establish the upload as usual.

The server computes SHA-256 incrementally while writing a new upload and
compares both digest and size before finalization. A client-provided digest
alone must never mark unverified data as valid. On mismatch, delete the
incomplete file and return an integrity error; do not overwrite a verified blob.
Concurrent identical uploads converge on one finalized physical blob via atomic
publication and database uniqueness, with duplicate temporary copies reclaimed.
When an existing blob is missing or being reclaimed, do not return a dangling
reference. Coordinate reuse/finalization with the same retention and retry
reference transactions as task acceptance.

Early-reuse lookup is owner-scoped. A hash is not an access capability: foreign
stored content does not produce an existence hit or grant ownership, and there
is no cross-owner presence oracle. If another owner already stores identical
bytes, require the new caller to upload and pass server-side digest and size
verification before granting an independent owned logical reference. Only then
may the server reuse the existing physical blob and reclaim the duplicate
temporary copy. Cross-owner deduplication must not change the begin response
or reveal foreign filenames, identities, references, or physical storage paths.

Keep independent owner/file references, logical filename/media metadata, and
task dependencies separate from the global content-addressed physical blobs.
Identical data with different filenames must not silently change workflow
inputs. Upstream materialization still uses each owner's separate ComfyUI
input namespace, never another owner's upstream file reference. Deleting one
owner's reference must not delete or revoke another owner's reference.
Reclaim a physical blob only after all retained logical references and protected
in-progress uses have been released, with database/physical deletion
coordination preventing reuse-versus-cleanup races. No raw storage path is
returned.

This reuses Hub staging bytes and skips Agent-to-Hub transfer. It does not
assume the blob is present on ComfyUI; dispatch must still materialize or verify
the correctly owned upstream input before submitting the graph. Retention is
reference-aware: reusing a blob for another task attaches a new dependency
rather than resetting or shortening another task's retention.

Push events `tasks.updated` and `tasks.progress` include an owned `task_id`.
Progress is best effort, not a durable event log. Reconnecting clients use
`tasks.get` and resubscribe; terminal status and outputs remain authoritative
in the shared engine. Agent subscribers share one upstream feed per task.
Native tasks expose status updates only on the agent connection: the Hub must
not connect using a native browser client id and evict its existing socket.
Native WS framing and behavior stay unchanged.

## HTTP Output Downloads

Use the existing `GET /comfyui/view?filename=...&subfolder=...&type=...`
compatibility gateway. Do not add `/api/comfyui/outputs/*`.
`tasks.get` output references include the relative gateway URL with correctly
encoded file parameters and output metadata, not output bytes or embedded
credentials.

Preserve the gateway's existing native-session Cookie authentication. Agents
obtain that Cookie through `POST /api/comfyui/native/session` with their
Bearer API key and use a cookie jar for HTTP downloads. The agent WebSocket's
Bearer authentication does not implicitly authenticate separate HTTP requests;
do not broaden the gateway's auth policy or use credentials in download URLs.

Reuse the gateway's ownership and safe upstream file-access policy, enforce path
confinement, and never expose arbitrary server paths or the private upstream URL.
Missing or foreign files and files whose expired task no longer authorizes
access must not reveal other owners' data. Stream the response with backpressure
and preserve standard HTTP range behavior when supported by the upstream.

## Acceptance and Documentation

Tests must cover upgrade auth, revocation, ownership isolation, graph fidelity,
partial submission equivalence, admission beyond both the former five-job cap
and withdrawn 1,000-job cap, concurrent idempotency races,
disconnect retries, upload integrity/cleanup, staging restart recovery,
retained retry inputs, shared-file references, active-task preservation,
90-day cleanup and retry-versus-cleanup races,
verified SHA-256 reuse without binary transfer, concurrent finalization,
digest/size mismatch, missing blobs, filename metadata, and foreign-hash privacy,
cross-owner verified physical deduplication with mandatory upload, independent
ownership and upstream namespaces, and last-reference physical reclamation,
upload-limit discovery (both option syntaxes, known defaults, invalid/unknown
metadata, upstream changes, byte conversion, multipart overhead),
deferred upstream uploads before prompt submission, dispatch reservation during
input preparation, safe upload failure handling, acceptance beyond the withdrawn
draft size/count caps, binary transfer ordering,
slow-reader backpressure, rejection of WS output downloads, authenticated HTTP
gateway output streaming/range reads and session-cookie authentication, owned
output reads, reconnect/status recovery, and
native UI compatibility. Run focused server tests and builds plus a native
browser smoke test and an agent WS submit/upload/query/cancel smoke test.

Update the ComfyUI CLI manual with separate native compatibility and agent
protocol sections, examples, retention, and error/retry rules. Update the
maintained project architecture diagram in the implementation change; show this
boundary as implemented only once the new endpoint exists.
