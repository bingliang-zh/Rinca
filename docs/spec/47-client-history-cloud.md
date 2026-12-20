# Client History Cloud Sync Spec

Status: Current (implemented in 0.7.6). This file owns the contract under
which the hub DB stores browser client history (chat sessions and image
generation entries) and the browser mirrors it. The shared history
interaction/action contract for Chat, Image, and TTS is owned by
[`49-workspace-history-template.md`](./49-workspace-history-template.md);
this document owns the Chat/Image persistence, synchronization, cache, and
image-output specifics.

## Problem

Chat sessions (web/app `/chat`) and image history (web/app `/image`) were
stored only in browser storage (localStorage / IndexedDB). History was lost on
device change, profile wipe, or app re-install, and was never visible to the
host.

## Model

CURRENT: `server/data/hub.db` is the source of truth for client history,
scoped per API key (tables `client_history`, `client_history_image`; see
`02-storage-db-schema.md`). Browser localStorage/IndexedDB are a cache only:

- **Chat writes** remain local-first and are mirrored to the hub with a
  debounced full-array PUT (750 ms) plus a best-effort `keepalive` PUT on
  `pagehide`. Settled Chat turns explicitly flush that queue immediately,
  rather than leaving a just-recorded failure/retry result in the debounce window.
- **Image writes from a generation/edit request** are server-owned. The image
  route materializes every upstream result (`b64_json` and `url`) into
  server-side bytes, writes the metadata index and all image blobs in one
  database transaction, and only then returns a successful response. This
  applies equally to `/app/image` and direct API requests, scoped to the
  authenticated API key.
- **Current Image delete/clear** updates the hub first; the browser removes its
  cached metadata/blobs only after the hub operation succeeds.
- **Boot reconciliation** (once per provider mount): a successful GET of the
  hub row replaces the local cache with that exact snapshot, including an
  empty snapshot. Cached entries are never seeded into an empty hub; only
  intentional Chat mutations made during boot are replayed over that baseline.
  Outcomes are `'server'` | `'offline'`.
- **Conflicts** are last-write-wins with no merge: chat is a whole-array
  replace; image is entry-level upsert. Two different devices using the same
  key converge on whichever write landed last; no field-level merging is
  attempted.
- **Offline / invalid key**: the hub is unreachable or the key is rejected,
  the local cache is untouched and remains fully usable. A 401/403 on the
  chat push latches further pushes for the page's life; the app-level token
  probe owns re-login, `resetChatHistoryPush()` re-arms after a validated
  boot sync.

## Chat History Contract

CURRENT: `PUT /api/chat/history` replaces the whole session array
(last-write-wins) and returns `{ updated, count, updatedAt }`.

CURRENT: `GET /api/chat/history` returns `{ entries, updatedAt }`; a key
with no stored row returns `{ entries: [], updatedAt: null }`.

CURRENT: A stored chat row that no longer parses as JSON (corrupt or
truncated write) must not turn its GET into an uncaught 500: the key
degrades to the no-row representation `{ entries: [], updatedAt: null }`
and the server logs a non-sensitive diagnostic (key prefix, stored byte
count, parse error — never message content). The next chat PUT (or the
intentional Chat write) overwrites the row, self-healing it.

CURRENT: Invalid entries in a PUT (empty id, wrong types) are dropped with a
server warning; a non-empty body whose entries are all invalid is rejected
with 400 (never silently clears); entries are normalized server-side
(see size caps below) before storage.

TARGET: The browser keeps its existing localStorage shape (`ChatHistoryEntry`
array); `scheduleChatHistoryPush()` is invoked by every `writeAll()` write,
and `replaceLocalCache()` is the only write path that does not push (boot
backfill).

CURRENT: Chat history is the complete settled display history, not just the
successful model context. Alongside committed `turns`, persist chronological
`failedAttempts`: each has a stable id, `afterTurn` position in the committed
transcript, submitted user turns (including image attachments), any partial
assistant output, observed sources/metrics, failure code/message/retryability,
and timestamp. Persist on failure even when no successful turn exists.
Agent failure messages include the session and request correlation IDs. Keep
these bounded diagnostics in the archived failure message across reload/Load,
including failures that produced no assistant text.
`retryAttemptId` identifies the still-actionable failed submission; Load restores
its Retry/Continue controls and original submitted data without sending a request.
Every archived attempt is actionable by definition, so the most recent archived
attempt is the retry target on the Custom route as well as the agent route —
otherwise a loaded Custom failure could be read but never resent, and its saved
attachments would be unreachable. A round that settles clears the target.
Retry appends a new attempt/result and never erases earlier failures. A new
manual send supersedes the retry target, not the stored history. An assistant
record is stored only when it actually produced output, sources or metrics; a
placeholder that streamed nothing is omitted so Load never renders a blank
assistant bubble, and a failure-only session is never shown as an empty chat.
Failure-only sessions count as started conversations: discovery refreshes and
model edits must not silently re-derive their saved mode. Repeated failures with
identical messages remain distinct visible records, including after Load.

CURRENT: Both committed and failed turns persist validated raster-image
attachments as data URLs in the existing key-scoped history JSON. Only PNG,
JPEG, GIF and WebP base64 data URLs matching the attachment's MIME type are
accepted, at most 20 attachments per turn and 10 MiB decoded per attachment.
The existing 32 MiB whole-request JSON transport limit and normalization caps
still apply; no external image URL, active SVG, credential or executable HTML
is restored as an attachment.
Older entries without attachments/failure fields retain their previous behavior;
already discarded historical data cannot be reconstructed.
If the browser cache exceeds its quota, retain the latest full snapshot in
key-scoped memory and continue cloud sync. Later writes must not rebuild from
the stale localStorage snapshot and overwrite newer cloud history.

CURRENT: Failed attempts are display/audit data only. They never become model
history, checkpoint coverage, or compaction input. The successful transcript and
checkpoint remain unchanged on failure. Retry uses the saved submitted messages,
not the live draft; later queued messages and drafts remain independent.

```mermaid
flowchart LR
  turn["Settled Chat turn"] --> ok["Committed turns / model context"]
  turn --> failed["Failed attempts / partial output / images / error"]
  ok --> store["Key-scoped history JSON / Hub DB"]
  failed --> store
  store --> load["Load: chronological display + retry target"]
  load --> context["Only committed turns enter model context"]
```

CURRENT: Browser cache namespaces use SHA-256 of the API key and an explicit
`trusted-lan` namespace for tokenless requests. Unscoped legacy cache data is
not adopted because its owner cannot be established; the authenticated Hub
snapshot hydrates the new namespace. Image originals and thumbnails use the
same scoped identity in IndexedDB. In-flight reads cannot write into another
key's cache, and queued Chat writes retain the key under which they were made.

## Push Ordering and Boot Barrier

CURRENT: Chat pushes carry a monotonic `pushEpoch` and are serialized through
one client-side FIFO PUT queue: every dispatched push (debounced flush or
explicit flush) bumps the epoch, and a push whose epoch is no longer the
latest when it answers can no longer flip the auth latch (only the latest
push's 401/403 latches). A stale push is ignored by the push pipeline, but an
already sent request is allowed to settle before the next queued request is
started so the hub's receive order remains deterministic.

`cancelChatHistoryPush()` (boot path) drops pending debounce state and marks
the current in-flight PUT stale; it does not abort an already sent request.
The boot reconciliation then:

1. replaces the local cache with the hub's adopted snapshot;
2. **only if** step 1 found an in-flight PUT, immediately enqueues a
   re-assert of the adopted snapshot behind that stale PUT (no debounce);
3. every later intentional chat push is enqueued behind the re-assert.

This ensures one browser has at most one chat PUT in flight and a newer local
edit cannot be overtaken by the boot re-assert. The queue may delay boot
completion while an already sent request settles; a failed/offline stale
request is discarded and does not block later writes.

Convergence assumption: the hub applies one client's chat PUTs in the
order it receives them (a single client, sequential requests). Writes
interleaved across two connections of the same key are an accepted
limitation shared with last-write-wins; this barrier does not cover them.
The `pagehide` keepalive PUT is best-effort: it is not covered by the
barrier and is not re-asserted — the next boot reconciliation converges
upstream state again.

CURRENT: Chat boot records the local mutation generation before its GET. If a
local write occurs while that GET is in flight, the server snapshot is adopted
as the baseline, local additions/edits/deletions observed since the recorded
snapshot are applied as local intent, and that resulting full array is queued
after any stale-write re-assert. Unchanged pre-boot local entries are not
replayed over newer server entries.

CURRENT: Image boot performs one authenticated GET and, on a successful
response, replaces the local metadata cache with that exact server snapshot.
It also purges cached blobs belonging to entries absent from the snapshot.
There is no local-intent merge, local seed, pending image mutation queue, or
browser-to-server image metadata/blob push. A failed GET leaves the existing
cache untouched for offline viewing; the next successful GET converges it.

## Session List Order

The visible order and Chat activity timestamp are owned by spec 49.

TARGET: Cloud sync continues to store the complete Chat-entry array without a
separate ordering column. The browser sends and reads entries in the order
derived by the shared history contract; rename does not create a separate
server-side order mutation.

## Image History Contract

CURRENT: Image history syncs as metadata entries plus per-image raw bytes.

- `POST /api/image/history` upserts one metadata entry (new entries are
  sorted to the front; a repeated id re-fronts the entry).
- `PUT /api/image/history/:entryId/images/:index` stores raw image bytes
  (express `raw`, exact bytes, `Content-Type` kept as the image mime). The
  write requires the key's metadata index to contain `:entryId` with
  `imageCount > :index` (a slot for that blob); violations are rejected with
  `400 { error, code: 'image_history_invalid' }` **before any database
  mutation** — no orphan blob row and no partial index mutation.
- **Metadata replacement cleanup:** when an existing entry is upserted with a
  smaller `imageCount`, blob rows whose indexes are no longer declared are
  deleted in the same transaction as the metadata replacement. If an
  upsert replaces a missing or corrupt metadata entry, any pre-existing blob
  rows for that entry id are discarded rather than retained as orphans. Blob
  GETs also require a currently declared metadata slot; an undeclared blob is
  treated as missing.
- `GET /api/image/history` returns `{ entries, updatedAt }` (metadata
  only, no bytes).
- `GET /api/image/history/:entryId/images/:index` returns the stored bytes
  with the stored mime and `Cache-Control: no-store`.
- `DELETE /api/image/history/:entryId` removes the entry and its blobs in
  one transaction.
- Current behavior: `DELETE /api/image/history` clears the key's image
  history.

TARGET: Remove `DELETE /api/image/history`. Image History has no
collection-level delete endpoint; Delete only removes the selected entry
through `DELETE /api/image/history/:entryId`.

CURRENT: The browser normalizes local and boot-backfilled image metadata before
rendering or using it: entries without a non-empty string `id` are discarded;
prompt, format, params, count, and timestamp are reduced to bounded safe
values. Image counts are clamped to `0..10`, and the UI-facing format is
restricted to `png`, `jpeg`, or `webp`. This protects history rendering and
IndexedDB key expansion from malformed localStorage or server data.

CURRENT: The web image flow never mirrors a locally-created entry to the hub.
After a successful generation/edit response, it refreshes the hub snapshot and
only then displays the entry in image history. A server-side materialization,
quota, or transaction failure is returned as a failed image request; the
client must not report a successful image request with incomplete history.

CURRENT: `loadImageUrl()` reads local IndexedDB first; on a miss it fetches
the hub copy, backfills IndexedDB, and serves it. A fresh device therefore
re-downloads each image once. The fallback is cache hydration only; it never
creates or changes server history.

CURRENT: The key-scoped
`GET /api/image/history/:entryId/images/:index/thumbnail` endpoint decodes
the original on the server and returns `image/webp` with the longest axis at
most 256 pixels, preserving aspect ratio and not enlarging small images. Inputs
over 40 megapixels and invalid/corrupt images return the existing
`404 { error: 'Image not found.' }` response. The endpoint reads the same
metadata-declared, API-key-scoped blob as the full-image route, so an image id
collision under another key cannot expose the owner's blob. The response is
`Cache-Control: no-store`; it does not alter the stored original.

CURRENT: History thumbnail URLs are shown only after the browser successfully
decodes the image. A non-empty blob may still be corrupt or truncated; failed
decoding must release its object URL and render an explicit missing-image
state rather than a tiny broken-image glyph. `loadImageUrl()` must validate
cached IndexedDB blobs before returning them; an undecodable local blob is
evicted and the authoritative hub copy is fetched once to repair that cache.
An undecodable hub response is not cached or displayed. Cloud load errors must
likewise settle into that state instead of leaving a permanent loading
placeholder. Boot reconciliation invalidates reads that began before sync
starts, but must not invalidate image reads started during the sync itself:
the metadata refresh does not change image bytes, and those reads may already
be in flight when the metadata response arrives. A lazy thumbnail waiting for
bytes or image decoding displays MUI's LinearProgress at the bottom edge of
the thumbnail; missing images use the explicit missing-image state. Show
determinate progress when the image response provides a usable content length;
otherwise use indeterminate progress. The progress represents download bytes,
not image decoding.

TARGET: Image History follows the shared action contract in spec 49. The
prompt remains the row title. Resume restores the saved prompt, compatible
parameters, and generated image set to the Generate workspace without
submitting a new request.

TARGET: Generate has no separate preview Clear action. New is the single
workspace reset action: it resets the prompt, parameters, references, and
current preview for a fresh generation. It is available with or without a
current result and never deletes history. On desktop the Generate form panel
fills the available page-body height, including the empty default state, with
the prompt area absorbing spare height. The left preview remains
content-sized, aligned to the top, and capped in height even when the right
form is taller. Square and landscape results stay contained without
distortion on a bounded canvas; they must not stretch the preview panel to the
bottom of the form. Expanded parameters may grow the page vertically without
clipping, while mobile keeps a compact, content-sized preview and natural
scrolling.

TARGET: History rows request the server-generated previews above rather than
downloading full-resolution originals merely to display thumbnails. The row's
lazy loading and loading indicator remain. Viewing an image, downloading,
or reusing an image still loads the original bytes through the existing
full-image path. This avoids a full-original transfer on a fresh device when
the user only views history rows; resizing after fetching the full original
does not satisfy the traffic requirement.

TARGET: Cache successfully decoded server thumbnails separately from originals
in the browser's IndexedDB image-blob store, keyed by entry id and image index.
On a repeat visit, use the cached thumbnail without another request; an
undecodable cached thumbnail is evicted and repaired from the server. Keep the
same lazy viewport trigger and progress indicator on a cache miss. Deleting an
entry, reconciling a successful server snapshot, and removing server-orphaned
entries must evict both sizes. A response that finishes after those mutations
must not restore stale cache bytes. Cache errors degrade to a network read,
not a missing-image state. The hub remains authoritative, and neither cache
size is sent in metadata.

TARGET: Viewing a history image fetches only the selected full-resolution
image. Paging to another image fetches that original on demand, using the
existing decoded-original IndexedDB cache on repeat visits. The lightbox's
navigation strip uses thumbnails, never full originals just to show a small
preview. Closing the lightbox discards late reads and revokes owned object
URLs. Explicit Download and Resume actions use full originals.

Implementation and verification plan for this revision:

1. Add failing browser-cache tests: a fresh history visit requests only the
   visible thumbnail endpoints; a second visit reads decoded thumbnails from
   IndexedDB; corrupt cached bytes are evicted and repaired; entry delete,
   server-snapshot reconciliation, boot orphan removal, and late responses
   cannot resurrect them. Keep the original cache in separate keys without
   changing the server's `no-store` policy.
2. Add lightbox interaction tests for viewing image 2 of a batch, paging, and
   closing while reads are pending. Assert that only the active original is
   fetched, the strip uses thumbnails, already visited originals come from
   cache, and every owned object URL is released. Download and Resume
   must continue to request original bytes.
3. Update the Image desktop layout and existing layout assertions so only the
   form fills available height at rest; keep the left preview content-sized
   and capped, the image canvas bounded, the prompt flexible, and the mobile
   layout content-sized.
4. Run the focused history/lightbox/layout tests, app lint/build, and browser
   checks at desktop and mobile widths. Capture after screenshots on the
   Desktop. Before preview deployment, follow `deploy/SPEC.md` Flow A with
   `--data-refresh keep`; do not copy production data.

CURRENT: On boot, local entries the hub does not know about are orphans
(deleted on another device or under a different key) and their local blobs
are purged. A successful empty server snapshot also clears all locally known
image entries/blobs.

## Server Limits

CURRENT: History routes use `/api/chat/history`, `/api/image/history`, and `/api/tts/history`; old `/api/history/*` URLs are not retained. Each route family is behind `apiKeyAuth`
and a dedicated `historyLimiter` (240 requests / 60 s per key). The JSON body
limit on the app is 32 MB (raised from 10 MB for chat arrays); each image
blob PUT is capped at 16 MB (`MAX_B64_IMAGE_BYTES`); over-cap blob bodies are
rejected with 413.

CURRENT: Browser preflight for the history operations: the app's `/api` CORS
middleware advertises `GET, POST, PUT, DELETE, OPTIONS` in
`Access-Control-Allow-Methods` (wildcard origin, Bearer auth — see the
`/api/*` CORS contract in `10-public-api.md`), so the `PUT` (chat replace,
blob upload) and `DELETE` (per-entry deletion) operations preflight
successfully.

CURRENT: Per-key image-history quota, enforced transactionally inside the
blob PUT (read usage → check → upsert → commit, all in one `BEGIN IMMEDIATE`
transaction; a rejection rolls everything back and the database is left
unchanged):

| Dimension | Default | Override env |
| --- | --- | --- |
| total stored image bytes per key | 512 MiB | `HISTORY_IMAGE_MAX_TOTAL_BYTES` |
| stored blob row count per key | 1000 | `HISTORY_IMAGE_MAX_BLOBS` |

Both defaults are finite; a missing or invalid env value falls back to the
default, never to an unbounded limit. An over-quota write is rejected with
`413 { error, code: 'image_history_quota_exceeded', limit: { totalBytes,
maxBlobs }, used: { totalBytes, maxBlobs } }` (`used` is the pre-write
usage). A blob **replacement** counts only the byte delta — replaced data is
never counted twice. Metadata-only writes (entry POST) do not affect the
quota; entry deletes release it.

CURRENT: Server-side normalization caps (enforced on write, not erroring):

| Field | Cap |
| --- | --- |
| chat entries per array | 5000 (`MAX_CHAT_ENTRIES`) |
| turns per entry | 20000 (`MAX_TURNS`) |
| failed attempts per entry | 20000 (`MAX_TURNS`) |
| failed-attempt id / failure code | 128 chars |
| failure message / turn error | 4096 chars |
| raster attachments per turn | 20, each at most 10 MiB decoded |
| attachment id / name | 128 / 512 chars |
| turn content | 1,000,000 chars |
| system prompt | 20,000 chars |
| title / model | 200 chars |
| sources per turn | 50 (safe public http(s) only, deduped by URL) |
| source id/title/url fields | 2048 chars |
| checkpoint summary | 20,000 chars |
| `reasoningEffort` | 32 chars |
| image `n` / `imageCount` | 1–10 |
| image blob | 16 MB |

## Trusted-LAN Mode

CURRENT: In trusted-LAN mode, requests without a token resolve to the shared
sentinel API key, so all local unauthenticated clients share one chat and
image history row (sentinel key scope). Rows for the sentinel key have no
`api_keys` row, which is why `client_history` deliberately has no foreign
keys and key deletion explicitly removes the history rows (see
`02-storage-db-schema.md`).

## Privacy and Scope

CURRENT: History rows are strictly scoped to the authenticated API key;
there is no cross-key or admin-served read path for history content. Admins
do not get a history browser in this version.

TARGET: Per-entry Delete calls the server first and removes only that entry's
browser cache after success. Key deletion also removes the key's server rows
and browser cache. There is no separate admin purge route.
