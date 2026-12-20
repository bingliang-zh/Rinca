# Telemetry Storage and Legacy ComfyUI Telemetry Retirement

Status: implemented schema revision; production rollout remains a separate
operational step because it performs a one-time data migration and deletes the
retired ComfyUI telemetry tables.

## Review decision

The reviewed design keeps full Hardware Monitor history while removing the
large JSON snapshot from the hot path. A single wide table was rejected because
it would either lose per-device detail or require frequent schema changes. CSV
is an export/archive format, not the online store.

The selected design is:

- one numeric, one-row-per-attempt sample table;
- small resource catalogs for target, boot, filesystem, accelerator, and
  temperature identities;
- numeric child rows for resources that can appear or disappear;
- no API response change: the server reconstructs the existing validated
  `HardwareSnapshot` shape before aggregation;
- a one-time, transactional migration from the current JSON table on each
  installation; no preview-to-production data copy;
- complete retirement of the legacy `comfyui_telemetry_samples` history store.

## Hardware Monitor storage

### Identity and topology

`target_id` remains the deployment-stable host identity (`rebecca`, `spark`,
or `spark2`). Resource IDs come from the read-only agent and are never random
per poll:

- NVIDIA accelerators use the NVIDIA UUID when available;
- filesystems use the filesystem UUID, falling back to the Linux block ID;
- temperature sensors use the hwmon device identity and channel.

The Hub stores these strings once in resource catalogs and references them by
integer keys in sample rows. A new resource creates a catalog row on first
observation. A removed resource stops producing child rows; its old samples
remain queryable. A changed ID is treated as a replacement, not silently
merged with an unrelated device.

### Tables

The normalized schema uses the following tables:

```sql
hardware_target_dim(
  target_key INTEGER PRIMARY KEY,
  target_id TEXT NOT NULL UNIQUE
)

hardware_boot_dim(
  boot_key INTEGER PRIMARY KEY,
  target_key INTEGER NOT NULL,
  boot_id TEXT NOT NULL,
  UNIQUE(target_key, boot_id)
)

hardware_filesystem_dim(
  filesystem_key INTEGER PRIMARY KEY,
  target_key INTEGER NOT NULL,
  filesystem_id TEXT NOT NULL,
  label TEXT NOT NULL,
  mount_point TEXT NOT NULL,
  UNIQUE(target_key, filesystem_id)
)

hardware_accelerator_dim(
  accelerator_key INTEGER PRIMARY KEY,
  target_key INTEGER NOT NULL,
  accelerator_id TEXT NOT NULL,
  name TEXT NOT NULL,
  supported_mask INTEGER NOT NULL,
  memory_pool INTEGER NOT NULL,
  UNIQUE(target_key, accelerator_id)
)

hardware_temperature_dim(
  temperature_key INTEGER PRIMARY KEY,
  target_key INTEGER NOT NULL,
  temperature_id TEXT NOT NULL,
  label TEXT NOT NULL,
  component_type INTEGER NOT NULL,
  warning_milli INTEGER,
  critical_milli INTEGER,
  UNIQUE(target_key, temperature_id)
)

hardware_sample(
  sample_id INTEGER PRIMARY KEY,
  target_key INTEGER NOT NULL,
  collected_at INTEGER NOT NULL,
  source_sampled_at INTEGER,
  state INTEGER NOT NULL,
  collection_error_key INTEGER,
  boot_key INTEGER,
  uptime_seconds INTEGER,
  logical_cores INTEGER,
  cpu_util_milli INTEGER,
  load1_milli INTEGER,
  load5_milli INTEGER,
  load15_milli INTEGER,
  memory_architecture INTEGER,
  memory_used_bytes INTEGER,
  memory_total_bytes INTEGER,
  payload_version INTEGER,
  UNIQUE(target_key, collected_at)
)

hardware_filesystem_value(
  sample_id INTEGER NOT NULL,
  filesystem_key INTEGER NOT NULL,
  used_bytes INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  PRIMARY KEY(sample_id, filesystem_key)
)

hardware_accelerator_value(
  sample_id INTEGER NOT NULL,
  accelerator_key INTEGER NOT NULL,
  memory_used_bytes INTEGER,
  memory_total_bytes INTEGER,
  utilization_milli INTEGER,
  temperature_milli INTEGER,
  power_milli INTEGER,
  power_limit_milli INTEGER,
  PRIMARY KEY(sample_id, accelerator_key)
)

hardware_temperature_value(
  sample_id INTEGER NOT NULL,
  temperature_key INTEGER NOT NULL,
  temperature_milli INTEGER,
  PRIMARY KEY(sample_id, temperature_key)
)

hardware_sample_error(
  sample_id INTEGER NOT NULL,
  component TEXT NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY(sample_id, component, code)
)
```

All child tables reference `hardware_sample(sample_id)` with `ON DELETE
CASCADE`. `hardware_sample` has indexes on collection time and
`(target_key, collected_at)`. The database connection enables foreign keys.

Bytes remain 64-bit SQLite integers. Percentages, loads, temperatures, and
watts are stored as integer thousandths; `NULL` retains unsupported or
temporarily unavailable values. Small enums replace repeated state/type text.

### Read and write behavior

The collector writes one base sample in a transaction, then zero or more child
rows. An `unavailable` attempt has no snapshot child rows. Read functions load
the base row and its child rows, reconstruct the validated snapshot, and feed
the existing status/history aggregation. The HTTP contract is unchanged.

Cleanup deletes old base samples; cascade removes all resource values. The
retention window remains seven days plus one polling interval.

### Migration

On an existing database, the server creates the normalized tables, reads every
row in `hardware_telemetry_samples`, validates/reconstructs its snapshot with
the existing parser, and inserts the equivalent normalized rows in one
transaction. Only after all rows are inserted successfully does it drop the
legacy table and its indexes. A malformed legacy row is skipped with the same
bounded diagnostic behavior as normal reads; migration reports its counts.

The migration is idempotent and guarded by the presence of the legacy table.
It never reads another deployment's database and never merges preview history
into production. A production deployment must take the existing database
backup before allowing the migration to run.

## Legacy ComfyUI telemetry retirement

The Hub no longer creates, samples, writes, or reads
`comfyui_telemetry_samples`. Startup removes that table, the legacy
`h3_telemetry_samples` alias, and their indexes, then compacts the database
once so the reclaimed pages return to the filesystem. This is a deliberate
data deletion; the deployment backup is the recovery path.

The periodic ComfyUI telemetry sampler is removed. ComfyUI jobs, plugin audit,
model/plugin operations, and native workspace behavior remain. The existing
ComfyUI metrics route remains for compatibility and returns an empty sample
array; the status response reports telemetry as disabled rather than querying
the old table. Reintroducing ComfyUI telemetry later requires an explicit new
storage design and migration.

## TDD acceptance criteria

Tests must prove:

1. A fresh database contains normalized hardware tables and no legacy ComfyUI
   telemetry table.
2. A sample with multiple filesystems, accelerators, and sensors round-trips
   through numeric storage with no JSON payload.
3. A resource can appear in a later sample and disappear in a later sample
   without changing or deleting earlier history.
4. Unsupported values, partial samples, unavailable attempts, errors, and
   reboot detection preserve current API behavior.
5. Retention deletes child rows through the base sample cascade.
6. An existing JSON hardware table migrates exactly once and is dropped only
   after normalized rows are complete.
7. Existing ComfyUI telemetry rows are removed, no sampler writes new rows,
   and the compatibility metrics route returns `samples: []`.
8. Existing ComfyUI jobs/plugin/model operations remain unaffected.

## Verification

Run targeted server tests first, then the full server test suite and build:

```text
pnpm --filter @hub/server exec vitest run \
  tests/hardwareMonitor.test.ts \
  tests/hardwareMonitorRoute.test.ts \
  tests/comfyuiOps.test.ts \
  tests/dbSchema.test.ts
pnpm --filter @hub/server test
pnpm --filter @hub/server build
pnpm test:hardware-agent
pnpm test:deploy
```

After a local server is available, verify the Hardware Monitor status/history
routes and the ComfyUI compatibility metrics route. Production deployment is
out of scope for this worktree until the migration has passed these checks.
