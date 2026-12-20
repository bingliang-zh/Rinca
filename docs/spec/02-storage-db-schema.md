# Storage DB Schema Spec

Status: Draft target design. This file owns persistent database and migration
contracts.

## Current Storage

CURRENT:

| Path | Owner | Contents |
| --- | --- | --- |
| `server/data/credentials.json` | setup/admin/token | GitHub token, Copilot plan, admin username/password hash, session epoch. |
| `server/data/hub.db` | app storage | API keys, provider permissions and credentials, request logs, sessions, ComfyUI jobs, client chat/image history, and service configuration. |
| `server/data/DATA_VERSION` | deploy migration | Current persistent-data compatibility version. |

CURRENT: `hub.db` is the primary structured store and uses SQLite WAL mode.
`api-keys.json` and `requests.db` are legacy import sources only; a successful
migration archives and removes the loose legacy files.

CURRENT: The container entrypoint does not create a database snapshot on
startup. Deployment and disaster-recovery backup flows capture the complete
`server/data` directory, so keeping another rolling set of full database copies
inside that directory would duplicate the same state in every full backup.

## Persistent schema change checklist

When changing a persistent table, column, constraint, or stored representation:

1. Classify the affected records by owner and by environment. Decide what must
   survive a production-to-Preview refresh independently of the schema upgrade.
2. Add a forward migration and bump `deploy/migrations/data/VERSION` in the
   same change. Startup schema repair is for local and legacy databases; it is
   not a substitute for a deployment migration.
3. Test migration from the prior deployed database shape (including existing
   rows and IDs), not just a new application database. For Preview-owned data,
   exercise the real refresh script with production missing the table or using
   the old shape, and assert the original records are still addressable.
4. Review the migration, refresh policy, and regression together before
   deploying. A successful boot or `/health` response is not data verification.

Fleet data version `20260702.1` creates the named workspace and transaction
cursor tables. Existing tab positions are kept; older text order keys are
converted to zero-based owner-local positions, using row order to break ties.

Unified device enrollment (spec 63) replaced every legacy enrollment store
with two structurally parallel, per-surface tables. `fleet_enrollments` holds
Fleet-device enrollments: a UUID id, the owning Hub API key (`api_key_id`,
taken from the authenticated mint request — never from a device body), a
SHA-256 `token_hash` of the 24 h single-use enrollment token, the immutable
per-owner tailnet tag derived from the key id, creation/used/revoked times,
and the `device_id` the enrollment minted at redeem, plus the
`tailnet_key_id`, `tailnet_key_box` and `tailnet_key_expires_at` of the
admission PreAuthKey while a join is in flight — the key itself stays sealed
to the enrollment-token holder and is cleared once redeem consumes it, while
the key id survives on the used row as the unenroll node-logout handle.
`engine_enrollments` mirrors the same shape for engine devices (`name_hint`
instead of an owner key, since engine devices are Hub-global). Enrolled
devices are rows of their own tables — `fleet_devices` and `engine_devices`,
structurally parallel per spec 63 — and the engine device shares its
enrollment id, so endpoint ids, monitor card ids and frame-connection keys
stay one stable identity. Both enrollment tables store only hashed enrollment
tokens and the Hub-generated device-token hash lives on the device row
(`fleet_devices.token_hash` / `engine_devices.token_hash`); plaintext tokens
are returned once and never persisted. Live enrollment tokens, tailscale
keys, and receipts are instance secrets, never part of enrollment metadata
responses.

Data version `20260702.8` performs the hard cut: it drops the legacy
`device_compat_enrollments` table and creates `engine_enrollments` and
`fleet_enrollments` fresh. Per the compatibility policy no enrollment or
token rows are migrated — old enrollments and device tokens become invalid
and every device re-enrolls with the new one-line command, so dropping the
legacy rows is the contract, not data loss. Data version `20260702.9`
aligns the structure with spec 63: it creates `engine_devices`, moves the
device name, profile, device-token hash, `control_enabled` scope bit and
hardware pairing columns out of `engine_enrollments` into the device row, and
adds `fleet_enrollments.tailnet_key_id` for fleet tailnet admission; existing
enrolled engine devices carry over unchanged, so this step alone requires no
re-enrollment. After this version `engine_enrollments` carries only the
enrollment token hash, the tailnet-admission state, and the finalize token
box — the issued device token sealed to the continuation holder until the
managed install completes, so a lost finalize reply can be replayed — and no
plaintext or hashed inbound monitor/control credential is stored anywhere.
Data version `20260702.10` repairs missing Engine admission and finalize
columns and creates `tailnet_node_retirements` (admission key ID, tag and the earliest
cleanup time). Cleanup records are instance-owned and survive restarts and
Preview refresh; delete a record only after Headscale confirms node removal.
Data version `20260702.11` adds Fleet's `removing_at` fence; `20260702.12`
adds the nullable `fleet_enrollments.staged_token_hash` verifier. It is cleared
when a provisional Fleet credential is activated, revoked or retired; existing
rows and active device credentials are preserved. Preview never imports
production enrollments or endpoints; those tables stay local per instance. The
Hub identity file (`hub-engine-daemon/hub-instance-id` by default) is instance
state and is not refreshed from production.

## Fleet storage and inventory

Fleet uses four tables in each Hub database: `fleet_devices` for registrations,
`fleet_workspaces` for named layouts, `fleet_workspace_clients` for per-workspace
write retries, and `fleet_device_order` for the key's shared device-order
preference. Device order and workspace order are independent. The HTTP contract
is unchanged.

Data version `20260702.2` migrates device-order documents and timestamps from
`workspace_state`. A saved legacy shell becomes a named workspace; if the owner
already has a default, the recovered workspace is appended without changing the
existing default or its layout. Associate legacy cursors only with that recovered
shell. A cursor without a corresponding shell is not attached to an unrelated
workspace: keep the legacy cursor table for that residual data. Remove retired
tables only after their supported contents have been moved. Layout, cursors,
order and retirement changes commit in one SQLite transaction. Unrecognized
legacy surfaces fail migration rather than being discarded (`kanban` is retired).

The versioned storage policy defines `data_inventory`, a read-only SQLite view,
and is also consumed by Preview refresh. Table and field refresh policy is
independent of backup policy. Unknown tables block refresh. See the
[Preview deployment contract](../../deploy/SPEC.md#flow-a-preview-candidate-default-for-publishing-ai-preview).

## Target Storage Ownership

TARGET: Use one SQLite app database as the primary structured storage for API
keys, provider permissions, request logs, and admin sessions.

TARGET: Target path is `server/data/hub.db`. The migration for this refactor
renames/migrates existing `requests.db` into the new app DB and creates a
clearly named backup tar archive containing pre-migration data files.

TARGET: `server/data/api-keys.json` becomes legacy import-only storage. After a
successful migration, API key reads and writes use SQLite tables, not JSON.

TARGET: `server/data/credentials.json` remains separate for setup/admin token
material unless a later spec moves provider credentials into the DB. Missing
Copilot credentials must not prevent service startup after admin setup exists;
Copilot is marked unavailable.

## `api_keys`

TARGET:

```sql
CREATE TABLE api_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  key_prefix   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  enabled      INTEGER NOT NULL DEFAULT 1
);
```

TARGET: Raw API keys are never stored. Creation returns the raw key once and
stores only `key_hash` plus `key_prefix`.

TARGET: `enabled = 0` is the global key kill switch.

## `api_key_providers`

TARGET:

```sql
CREATE TABLE api_key_providers (
  api_key_id  TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (api_key_id, provider_id),
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
```

TARGET: Provider enable/disable is row-based, not JSON and not provider-specific
columns. Adding a provider should not require an API-key table schema change.

TARGET: Creating an API key inserts `api_keys` and all currently configured
provider permission rows in one transaction. Existing keys receive provider
permission rows during migration when possible.

TARGET: Updating one provider switch updates one `api_key_providers` row
atomically.

TARGET: If a key has no row for a configured provider, authorization treats the
missing row as enabled. An explicit row controls the value when present. Do not
lazy-patch JSON fields or require provider-row repair during request handling.

## `api_key_extra_providers`

TARGET: Store Extra access in a separate `(api_key_id, provider_id, enabled)`
table with a cascading foreign key to API keys, distinct from LLM switches even
when providers share connection configuration. Missing rows mean allowed for
old and new keys; explicit changes are transactional and survive restarts.
Unknown ids reject the whole update. ComfyUI child capabilities remain in
`api_key_capabilities`; see the authorization contract in
[01-runtime-auth-storage](01-runtime-auth-storage.md#extra-provider-authorization).

## `comfyui_users`

TARGET: Native ComfyUI workspace access stores only the mapping between a Hub API
key identity and the ComfyUI `--multi-user` profile created for it:

```sql
CREATE TABLE comfyui_users (
  api_key_id    TEXT PRIMARY KEY,
  comfy_user_id TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL,
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
```

TARGET: This table never stores a raw API key. Deleting a Hub key removes the
mapping; the upstream ComfyUI profile is retained because ComfyUI owns its
user registry and profile data.

TARGET: ComfyUI operations expand `comfyui_jobs.status` with `cancelled` and `timed_out`,
and add `source` (`durable`, `native`, or `preflight`) plus scheduler timestamps.
Native and durable jobs share the same ownership and terminal-state model.
Preflight rows remain identifiable so operational customer totals can exclude
them without deleting diagnostic facts prematurely.

## `api_key_capabilities`

TARGET: High-risk non-provider abilities use generic key capability rows rather
than provider switches or columns on `api_keys`:

```sql
CREATE TABLE api_key_capabilities (
  api_key_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (api_key_id, capability),
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
```

TARGET: `comfyui.plugins.manage` is default-deny in authenticated mode. A missing
row is disabled. The Admin key editor can grant or revoke it without changing
provider permissions. Trusted-LAN mode bypasses capability lookup and grants it
to the private internal owner; that owner remains absent from key listings.

TARGET: API-key reads expose a `capabilities` boolean map to the authenticated
Admin API only. `updateKey` accepts a capability patch, validates every name
against the Hub capability registry, and upserts it in the same transaction as
the key/provider changes. Unknown capability names reject the entire patch;
partial writes are forbidden.

## `comfyui_plugin_audit`

TARGET: Every plugin mutation attempt is durable and attributable:

```sql
CREATE TABLE comfyui_plugin_audit (
  id             TEXT PRIMARY KEY,
  actor_type     TEXT NOT NULL,
  actor_id       TEXT NOT NULL,
  action         TEXT NOT NULL,
  package_id     TEXT,
  requested_version TEXT,
  previous_version  TEXT,
  status         TEXT NOT NULL,
  detail         TEXT,
  created_at     INTEGER NOT NULL,
  started_at     INTEGER,
  completed_at   INTEGER
);
```

TARGET: Audit responses and Admin UI never expose the raw API key, Ops-agent
token, arbitrary environment variables, or unredacted installer output.

## Hardware telemetry storage

The current online schema is the normalized numeric design in
[`25-telemetry-storage-and-retirement.md`](25-telemetry-storage-and-retirement.md):
`hardware_sample` stores one numeric base row per attempt, while dimension and
child value tables retain dynamic filesystem, accelerator, temperature, boot,
and error history. There is no JSON payload column in the hot path. The server
reconstructs the existing validated snapshot shape before aggregation, so the
HTTP contract remains unchanged.

`target_id` remains a stable deployment-configured id. Resource identities are
agent-provided stable IDs and can appear or disappear without rewriting older
samples. Bytes use SQLite integers; percentages, loads, temperatures, and
watts use integer thousandths; unsupported values remain `NULL`.

Raw attempts are retained for at least seven days plus one collection interval,
with child values removed by foreign-key cascade when a base sample expires.
Existing `hardware_telemetry_samples` rows are migrated transactionally once,
then the legacy table is dropped. The retired
`comfyui_telemetry_samples`/`h3_telemetry_samples` tables are deleted during
database startup and are never adapted into hardware history.

## `requests`

CURRENT: The existing `requests` table stores request id, timestamp, API key id,
model, token buckets, stored cost, status/error, duration, stream flag, and
metadata.

TARGET: The target request log table includes provider-aware routing fields.
Detailed usage semantics live in `30-usage-accounting.md`; this file owns the
schema-level columns.

Required target columns:

```sql
provider                 TEXT,
public_path              TEXT,
upstream_path            TEXT,
reasoning_enabled        INTEGER,
reasoning_effort         TEXT,
end_ts_ms                INTEGER,
first_token_ts_ms        INTEGER,
last_token_ts_ms         INTEGER
```

TARGET: `provider` is nullable for non-LLM feature rows such as image/media
unless a future media provider spec defines a media provider id.

TARGET: Request rows are source-of-truth raw usage facts. Target request logs
store routing fields, token buckets, status/error, duration, stream flag, and
metadata needed to derive usage and cost later. Cost is derived at query/report
time from raw request data and current pricing rules, not stored as the target
source of truth.

TARGET: Token columns allow `NULL` so unknown usage is distinct from known zero
usage. Any legacy stored cost column is not authoritative after this refactor.
The target request log schema does not keep a stored cost column.

TARGET: `reasoning_enabled` and `reasoning_effort` are first-class request log
columns because reasoning mode can affect derived token pricing and should be
efficient to query for cost calculation and admin stats.

TARGET: `end_ts_ms`, `first_token_ts_ms`, and `last_token_ts_ms` are nullable
millisecond-epoch facts used to derive request-performance metrics at read
time. `end_ts_ms` records request completion; the token timestamps record the
first and last model-output SSE frames for streaming LLM requests. Additive,
idempotent migration leaves all three columns `NULL` on legacy rows. The
existing `duration_ms` column remains populated for compatibility.

TARGET: The request `metadata` JSON may also store the original provider
reasoning/thinking-related request parameters as received. The columns are
normalized indexable fields; the metadata preserves original request context
for diagnostics and future pricing rules.

## `sessions`

CURRENT: Admin sessions are already stored in SQLite through
`SqliteSessionStore`.

TARGET: Admin sessions remain server-side operational state in the app DB for
this refactor. They are not business records; losing or clearing them only
requires admins to log in again.

## `client_history`

TARGET: One row per API key per history kind, holding the whole normalized
client payload as JSON text:

```sql
CREATE TABLE client_history (
  api_key_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('chat', 'image')),
  data         TEXT NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (api_key_id, kind)
);
```

TARGET: `data` is the server-normalized JSON array (spec
`47-client-history-cloud.md` owns the shape and caps). `updated_at` is the
server epoch of the last accepted write.

TARGET: No foreign key to `api_keys`: in trusted-LAN mode the sentinel key
scopes these rows but has no `api_keys` row. `deleteKey()` explicitly removes
both history kinds (and all `client_history_image` rows) for the deleted key.

## `client_history_image`

TARGET: Per-image raw bytes for image history entries, one row per image:

```sql
CREATE TABLE client_history_image (
  api_key_id   TEXT NOT NULL,
  entry_id     TEXT NOT NULL,
  image_index  INTEGER NOT NULL,
  mime         TEXT NOT NULL,
  data         BLOB NOT NULL,
  PRIMARY KEY (api_key_id, entry_id, image_index)
);

CREATE INDEX idx_client_history_image_entry
  ON client_history_image(api_key_id, entry_id);
```

TARGET: Entry metadata lives in `client_history(kind = 'image')`; this table
only holds the bytes. Entry deletion removes metadata and blobs in one
transaction. Blobs are capped at 16 MB per image at the route level. No
foreign keys, for the same sentinel-key reason as `client_history`.

## `tts_history`

TARGET: Store one completed TTS synthesis per row, including its audio BLOB.
Metadata and audio share one row so the successful generation write is atomic:

```sql
CREATE TABLE tts_history (
  api_key_id    TEXT NOT NULL,
  entry_id      TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  engine        TEXT NOT NULL CHECK (engine IN ('foundry', 'azure-speech')),
  model         TEXT NOT NULL,
  input_text    TEXT NOT NULL,
  voice         TEXT NOT NULL,
  output_format TEXT NOT NULL
                CHECK (output_format IN ('mp3', 'wav', 'opus', 'aac', 'flac', 'pcm')),
  content_type  TEXT NOT NULL,
  parameters    TEXT NOT NULL,
  audio         BLOB NOT NULL CHECK (length(audio) BETWEEN 1 AND 67108864),
  PRIMARY KEY (api_key_id, entry_id)
);

CREATE INDEX idx_tts_history_owner_created
  ON tts_history(api_key_id, created_at DESC, entry_id DESC);
```

TARGET: `entry_id` is a server-generated UUID. `api_key_id` intentionally has
no foreign key because trusted-LAN mode uses a sentinel identity without an
`api_keys` row. `deleteKey()` explicitly deletes the key's TTS rows in the
same cleanup path as chat/image client history.

TARGET: `parameters` is JSON text containing only non-secret, normalized
synthesis options; credentials and raw upstream request/response content are
never stored here or in request logs. `input_text` is the authorized history
copy of the spoken text. Reads, deletes, and quota checks always scope by
`api_key_id`.

TARGET: Fixed per-key retention limits are 500 entries and 512 MiB total audio;
each audio BLOB is at most 64 MiB. Do not automatically evict older entries.
The synthesis route checks entry count and aggregate `length(audio)` inside a
`BEGIN IMMEDIATE` transaction before inserting. The schema's BLOB check and
route validation both enforce the per-entry bound. A failed check or insert
rolls back without leaving either metadata or audio. Individual deletion and
key deletion remove whole rows, thereby removing metadata and bytes together.

TARGET: `GET /api/tts/history` selects metadata columns only and never
selects `audio`. `GET /api/tts/history/:entryId/audio` selects only the
selected key-owned BLOB and MIME. The API contract, response shape, MIME
validation, statuses, and successful synthesis ID header are owned by
`54-tts-workspace-history.md`.

## `admin_preflight_job`

TARGET: Admin preflight stores one durable current-job row:

```sql
CREATE TABLE admin_preflight_job (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  run_id       TEXT,
  phase        TEXT NOT NULL
               CHECK (phase IN ('idle', 'running', 'completed', 'failed', 'cancelled')),
  profiles_json TEXT NOT NULL,
  result_status TEXT
                CHECK (result_status IN ('pass', 'warning', 'fail')),
  started_at   INTEGER,
  updated_at   INTEGER NOT NULL,
  completed_at INTEGER,
  error        TEXT,
  revision     INTEGER NOT NULL DEFAULT 0
);
```

TARGET: `phase = 'running'` is the durable singleton lock. A new run acquires it
with a `BEGIN IMMEDIATE` check-and-set transaction. `run_id` is also a fencing
token on every progress/final write. The row is updated in place; Admin
preflight has no history table.

TARGET: `phase = 'cancelled'` is terminal. Its `completed_at` and `error`
columns record when and why cancellation occurred. The in-process worker is
aborted after the transaction commits; late worker writes are rejected by the
running-phase and `run_id` fence. Existing installations migrate the table
constraint while preserving its singleton row.

## `admin_preflight_job_nodes`

TARGET: The singleton job's current dependency-tree nodes are normalized rows:

```sql
CREATE TABLE admin_preflight_job_nodes (
  node_id      TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL,
  sequence     INTEGER NOT NULL,
  group_name   TEXT NOT NULL,
  label        TEXT NOT NULL,
  parent_id    TEXT,
  status       TEXT NOT NULL
               CHECK (status IN ('running', 'pass', 'warning', 'fail', 'skipped')),
  reason       TEXT,
  duration_ms  INTEGER,
  updated_at   INTEGER NOT NULL
);
```

TARGET: Starting a new job deletes all node rows in the same transaction that
acquires the singleton. A node start inserts/upserts `running`; completion
upserts the terminal fields without changing its first sequence. Each node
transaction verifies the matching current `run_id` and increments the job
revision. Final report status, summary, checks, and duration are derived from
the job row and ordered nodes rather than duplicated as a report JSON blob.

TARGET: These rows follow the normal `hub.db` backup and restore lifecycle and
are operational diagnostics, not request-usage facts. CLI preflight never
touches them.

## Migration Rules

TARGET: Data migrations are explicit deploy-time scripts, not hidden ad hoc
manual commands. Deployment scenarios invoke these scripts as defined in
`deploy/SPEC.md`.

TARGET: Migration script layout:

```text
deploy/
  migrations/
    data/
      VERSION
      20260702.0-to-20260702.1.sh
      20260702.1-to-20270809.3235.sh
  scripts/
    migrate-data.sh
```

TARGET: Data compatibility versions use `YYYYMMDD.N`, for example
`20260702.0` or `20270809.3235`. `YYYYMMDD` is the date the data compatibility
version was defined. `N` is a same-day sequence number and does not need to be
continuous.

TARGET: Data versions must match `^[0-9]{8}\.[0-9]+$`. They are not app release
tags and must not use the app tag format such as `v0.5.0`.

TARGET: `deploy/migrations/data/VERSION` is the repo-owned target data version
file. It contains exactly one data version string required by the checked-out
release.

TARGET: `server/data/DATA_VERSION` is the data-dir sidecar. It contains exactly
one current data version string and is included in production backups.

TARGET: App releases that do not change data compatibility keep the same
`deploy/migrations/data/VERSION` value as the previous release. They do not
need an empty migration script.

TARGET: Each migration step declares exactly one source data version and one
target data version through its filename:
`<from-version>-to-<to-version>.sh`.

TARGET: Existing deployments without `server/data/DATA_VERSION` are treated as
an explicit baseline named `unversioned`. The first versioned migration must
detect the known legacy DB/file shape and write `DATA_VERSION`.

TARGET: `migrate-data.sh` is the orchestrator. It accepts a data directory,
`<from-version>`, and `<to-version>`, validates that `<from-version>` matches
`DATA_VERSION` or detected `unversioned`, then builds a graph from migration
filenames and runs the ordered chain needed to reach `<to-version>`.

TARGET: If requested migration is `20260702.0 -> 20270809.3235` and the repo
contains `20260702.0 -> 20260702.1` plus
`20260702.1 -> 20270809.3235`, the orchestrator runs those two scripts in
order.

TARGET: The orchestrator must fail if no complete migration path exists, if
multiple valid paths exist, or if any step fails.

TARGET: If `<from-version>` already equals `<to-version>`, the orchestrator
runs validation for `<to-version>` and exits without running migration steps.

TARGET: Validation must check `DATA_VERSION` and the actual data directory
contents. It should check expected SQLite tables/columns/indexes and expected
active files for that data version, so a manually edited or partially migrated
data directory fails before deployment.

TARGET: Migration scripts operate on the data directory passed to them. Preview
migrations must receive preview `server/data`; production data must not be
migrated directly during preview validation.

TARGET: Migration scripts must be idempotent when practical. If a step cannot
be idempotent, it must detect that it has already been applied and fail with a
clear message instead of partially applying twice.

TARGET: Migration scripts must log the starting version, ending version, data
directory, and each step being executed.

TARGET: After a successful migration, the orchestrator updates
`server/data/DATA_VERSION` before running final validation.

TARGET: Runtime startup may validate the data version and DB shape, but deploy
migration scripts are responsible for changing data versions. Startup should
not silently invent or advance data versions.

CURRENT: The existing server still runs best-effort SQLite schema creation at
startup. TARGET: after deploy-time data migration is implemented, startup
schema checks should be validation/bootstrapping only and should not replace
the deploy migration workflow.

```mermaid
flowchart TD
  V["Read deploy/migrations/data/VERSION"] --> C["Read or detect server/data/DATA_VERSION"]
  C --> P["Build migration path"]
  P --> B["Create clearly named backup tar when legacy files are present"]
  B --> M["Run ordered data migration scripts"]
  M --> H["server/data/hub.db"]
  H --> T["api_keys, api_key_providers, requests, sessions"]
  M --> A["Keep files still actively used by the service"]
  M --> D["Remove loose legacy storage files after successful import"]
  D --> S["Write server/data/DATA_VERSION"]
  S --> E["Validate data version and data directory shape"]
```

TARGET: Migrate existing `api-keys.json` rows into `api_keys` in a transaction.
For every migrated key, create `api_key_providers` rows for currently configured
providers with `enabled = 1`.

TARGET: After successful import, do not keep dual-writing or dual-reading JSON
and DB. Runtime reads and writes use only the migrated DB plus files that the
service still actively owns.

TARGET: Before removing legacy storage files, create a clearly named backup tar
archive containing all pre-migration data files. After successful migration,
the data directory should contain only the migrated DB, files still used by the
service, and that backup tar archive. Do not leave loose legacy JSON files in
place.

TARGET: Migration must preserve existing key hashes, prefixes, names,
timestamps, `lastUsedAt`, and global `enabled`.

TARGET: Request log migration may drop any legacy stored cost column. Preserve
raw usage facts needed for derived cost calculation, such as model, token
buckets, status, duration, stream flag, metadata, and routing fields when
available.

## ComfyUI Agent Input Storage and Idempotency

The agent protocol owner is [`comfyui-agent-websocket.md`](comfyui-agent-websocket.md).
The existing `comfyui_jobs` table remains the authoritative task table; agent
requests use its `durable` source. There is no second workflow store.

- `comfyui_input_blobs(digest PRIMARY KEY, size, created_at)` records globally
  verified SHA-256-addressed physical files in persistent
  `server/data/comfyui-staging/`. Media bytes never enter SQLite.
- `comfyui_input_files(id PRIMARY KEY, api_key_id, digest, filename, created_at,
  attached)` grants independent logical ownership. Key deletion cascades logical
  references, never another key's access. Blob existence alone grants no access.
- `comfyui_task_inputs(job_id, file_id)` has a composite primary key and cascades
  task-reference deletion. File deletion cannot bypass retained task dependencies.
  A `file_id` index supports reference-aware reclamation without scanning every
  task dependency for each expired file.
- `comfyui_submission_ids(api_key_id, submission_id, digest, job_id)` provides an
  owner-scoped composite unique key and a unique task reference. Its digest is
  the canonical execution request digest; no second workflow body is stored.
  Task/key deletion cascades the idempotency mapping.
- A partial expression index on terminal `COALESCE(completed_at, updated_at)`
  supports bounded 90-day task cleanup. Retention and scheduling rules remain
  owned by specs 21/22, not this schema reference.

Hub staging data must be included in data-volume backups. Never restore only
SQLite while discarding blobs referenced by retained tasks. Incomplete `.part`
files and spool `.json-message` files are cleaned on startup. Finalized uploads
never attached to any task expire after 90 days from upload; retained task
references override that age. This uses the same retention horizon, not the
previously suggested shorter orphan lifetime.

Breeze TTS engine parameters and the lossless engine-CHECK migration are defined
in [`57-breeze-tts.md`](./57-breeze-tts.md); no new history columns are needed.
