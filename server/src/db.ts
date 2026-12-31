import { ensureFleetStorage } from './fleetStorage';
import { DEEPSEEK_OFFICIAL_PRICING } from './auth';
import { emitLogEvent } from './logger';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import type { RequestMetadata } from './requestMetadata';
import { configuredProviderSwitches, type Provider } from './providers';

let db: DatabaseSync | null = null;

function dataDir(): string {
  return process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
}

function hubDbPath(): string {
  return path.join(dataDir(), 'hub.db');
}

function legacyDbPath(): string {
  return path.join(dataDir(), 'requests.db');
}

function legacyStorageFiles(dir: string): string[] {
  return ['api-keys.json', 'requests.db', 'requests.db-wal', 'requests.db-shm']
    .filter((name) => fs.existsSync(path.join(dir, name)));
}

function preMigrationBackupFiles(dir: string, removableLegacyFiles: string[]): string[] {
  const files = new Set(removableLegacyFiles);
  if (fs.existsSync(path.join(dir, 'credentials.json'))) files.add('credentials.json');
  return [...files];
}

function createLegacyBackup(dir: string, files: string[]): void {
  if (files.length === 0) return;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
  const name = `pre-hub-db-migration-${stamp}.tar.gz`;
  const target = path.join(dir, name);
  if (fs.existsSync(target)) return;
  execFileSync('tar', ['-czf', name, ...files], { cwd: dir, stdio: 'ignore' });
}

function removeLooseLegacyFiles(dir: string, files: string[]): void {
  for (const name of files) {
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch (err) {
      console.error(`[db] failed to remove legacy storage file ${name}:`, err);
    }
  }
}

function columnNames(table: string): Set<string> {
  const rows = db!.prepare(`PRAGMA table_info(${table})`).all() as any[];
  return new Set(rows.map((r) => String(r.name)));
}

function tableExists(name: string): boolean {
  const row = db!.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
  return !!row;
}

function ensureAdminPreflightJobSchema(): void {
  if (!tableExists('admin_preflight_job')) return;
  const row = db!.prepare(`
    SELECT sql
    FROM sqlite_master
    WHERE type = 'table' AND name = 'admin_preflight_job'
  `).get() as { sql?: string } | undefined;
  if (row?.sql && /'cancelled'/i.test(row.sql)) return;

  // SQLite cannot alter a CHECK constraint in place. Rebuild this small
  // singleton table so existing installations can adopt cancellation without
  // losing the current diagnostic snapshot.
  db!.exec(`
    ALTER TABLE admin_preflight_job RENAME TO admin_preflight_job_legacy;
    CREATE TABLE admin_preflight_job (
      singleton_id  INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      run_id        TEXT,
      phase         TEXT NOT NULL CHECK (phase IN ('idle', 'running', 'completed', 'failed', 'cancelled')),
      profiles_json TEXT NOT NULL,
      result_status TEXT CHECK (result_status IN ('pass', 'warning', 'fail')),
      started_at    INTEGER,
      updated_at    INTEGER NOT NULL,
      completed_at  INTEGER,
      error         TEXT,
      revision      INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO admin_preflight_job (
      singleton_id, run_id, phase, profiles_json, result_status,
      started_at, updated_at, completed_at, error, revision
    )
    SELECT
      singleton_id, run_id, phase, profiles_json, result_status,
      started_at, updated_at, completed_at, error, revision
    FROM admin_preflight_job_legacy;
    DROP TABLE admin_preflight_job_legacy;
  `);
}

/** Store tab order as integer positions; convert and remove the previous text keys. */
/**
 * Spec 63 structure alignment: an engine device is a row of its own table,
 * structurally parallel to fleet_devices, and the enrollment row keeps only
 * enrollment-protocol state. Databases shaped before the split get their
 * device columns moved and dropped; fresh databases are created slim.
 */
function ensureDeviceRowSchema(): void {
  if (!columnNames('engine_enrollments').has('device_name')) return;
  db!.exec(`CREATE TABLE IF NOT EXISTS engine_devices (
    id TEXT PRIMARY KEY,
    enrollment_id TEXT NOT NULL UNIQUE REFERENCES engine_enrollments(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'Linux',
    device_profile TEXT,
    token_hash TEXT UNIQUE,
    hardware_origin TEXT,
    hardware_hub_id TEXT
  )`);
  db!.exec(`INSERT OR IGNORE INTO engine_devices
    (id, enrollment_id, name, device_profile, token_hash, hardware_origin, hardware_hub_id)
    SELECT id, id, device_name, device_profile, device_token_hash, hardware_origin, hardware_hub_id
    FROM engine_enrollments WHERE used_at IS NOT NULL AND device_name IS NOT NULL`);
  db!.exec('DROP INDEX IF EXISTS idx_engine_device_token');
  for (const column of ['device_profile', 'device_name', 'device_token_hash', 'control_enabled', 'hardware_origin', 'hardware_hub_id']) {
    if (columnNames('engine_enrollments').has(column)) db!.exec(`ALTER TABLE engine_enrollments DROP COLUMN ${column}`);
  }
}

function ensureFleetWorkspacePositionSchema(): void {
  if (!tableExists('fleet_workspaces')) return;
  const columns = columnNames('fleet_workspaces');
  const hadOrderKeys = columns.has('order_key');
  if (hadOrderKeys) db!.exec('DROP INDEX IF EXISTS fleet_workspace_order');
  if (!columns.has('position')) db!.exec('ALTER TABLE fleet_workspaces ADD COLUMN position INTEGER');
  if (hadOrderKeys) {
    db!.exec(`UPDATE fleet_workspaces SET position = (
      SELECT COUNT(*) FROM fleet_workspaces AS prior
      WHERE prior.api_key_id = fleet_workspaces.api_key_id
        AND (prior.order_key < fleet_workspaces.order_key
          OR (prior.order_key = fleet_workspaces.order_key AND prior.rowid <= fleet_workspaces.rowid))
    ) - 1`);
  } else {
    db!.exec(`UPDATE fleet_workspaces SET position = (
      SELECT COUNT(*) FROM fleet_workspaces AS prior
      WHERE prior.api_key_id = fleet_workspaces.api_key_id
        AND prior.rowid <= fleet_workspaces.rowid
    ) - 1 WHERE position IS NULL`);
  }
  db!.exec('CREATE INDEX IF NOT EXISTS fleet_workspace_position ON fleet_workspaces(api_key_id, position)');
  if (hadOrderKeys) db!.exec('ALTER TABLE fleet_workspaces DROP COLUMN order_key');
}

function columnExpr(columns: Set<string>, name: string, fallback: string): string {
  return columns.has(name) ? name : fallback;
}

function createRequestsTable(name = 'requests'): void {
  db!.exec(`
    CREATE TABLE IF NOT EXISTS ${name} (
      request_id         TEXT PRIMARY KEY,
      timestamp          INTEGER NOT NULL,
      api_key_id         TEXT,
      provider           TEXT,
      public_path        TEXT,
      upstream_path      TEXT,
      model              TEXT,
      input_tokens       INTEGER,
      output_tokens      INTEGER,
      cache_read_tokens  INTEGER,
      cache_write_tokens INTEGER,
      reasoning_enabled  INTEGER,
      reasoning_effort   TEXT,
      status             INTEGER,
      error              TEXT,
      duration_ms        INTEGER,
      stream             INTEGER DEFAULT 0,
      metadata           TEXT
    )
  `);
}

function ensureRequestMetricsColumns(): void {
  // Additive, idempotent: rows written before this exist with the columns
  // NULL, which the read side treats as "metrics unavailable" (legacy rows).
  const columns = columnNames('requests');
  for (const col of ['end_ts_ms', 'first_token_ts_ms', 'last_token_ts_ms'] as const) {
    if (!columns.has(col)) db!.exec(`ALTER TABLE requests ADD COLUMN ${col} INTEGER`);
  }
}

function ensureRequestSchema(): void {
  if (!tableExists('requests')) {
    createRequestsTable('requests');
  } else {
    const columns = columnNames('requests');
    const needsRebuild =
      columns.has('cost_usd') ||
      !columns.has('provider') ||
      !columns.has('public_path') ||
      !columns.has('upstream_path') ||
      !columns.has('reasoning_enabled') ||
      !columns.has('reasoning_effort');

    if (needsRebuild) {
      createRequestsTable('requests_new');
      const selectExprs = [
        columnExpr(columns, 'request_id', "lower(hex(randomblob(16)))"),
        columnExpr(columns, 'timestamp', '0'),
        columnExpr(columns, 'api_key_id', 'NULL'),
        columnExpr(columns, 'provider', 'NULL'),
        columnExpr(columns, 'public_path', 'NULL'),
        columnExpr(columns, 'upstream_path', 'NULL'),
        columnExpr(columns, 'model', 'NULL'),
        columnExpr(columns, 'input_tokens', 'NULL'),
        columnExpr(columns, 'output_tokens', 'NULL'),
        columnExpr(columns, 'cache_read_tokens', 'NULL'),
        columnExpr(columns, 'cache_write_tokens', 'NULL'),
        columnExpr(columns, 'reasoning_enabled', 'NULL'),
        columnExpr(columns, 'reasoning_effort', 'NULL'),
        columnExpr(columns, 'status', 'NULL'),
        columnExpr(columns, 'error', 'NULL'),
        columnExpr(columns, 'duration_ms', 'NULL'),
        columnExpr(columns, 'stream', '0'),
        columnExpr(columns, 'metadata', 'NULL'),
      ];
      db!.exec(`
        INSERT INTO requests_new (
          request_id, timestamp, api_key_id, provider, public_path,
          upstream_path, model, input_tokens, output_tokens, cache_read_tokens,
          cache_write_tokens, reasoning_enabled, reasoning_effort, status,
          error, duration_ms, stream, metadata
        )
        SELECT ${selectExprs.join(', ')}
        FROM requests
      `);
      db!.exec(`DROP TABLE requests`);
      db!.exec(`ALTER TABLE requests_new RENAME TO requests`);
    }
  }

  db!.exec(`
    CREATE INDEX IF NOT EXISTS idx_requests_ts        ON requests(timestamp);
    CREATE INDEX IF NOT EXISTS idx_requests_key       ON requests(api_key_id);
    CREATE INDEX IF NOT EXISTS idx_requests_key_ts    ON requests(api_key_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_status_ts ON requests(status, timestamp);
    CREATE INDEX IF NOT EXISTS idx_requests_model     ON requests(model);
    CREATE INDEX IF NOT EXISTS idx_requests_provider  ON requests(provider);
  `);
}

function createStructuredTables(): void {
  db!.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      key_hash     TEXT NOT NULL UNIQUE,
      key_prefix   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      last_used_at INTEGER,
      enabled      INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS api_key_providers (
      api_key_id  TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      enabled     INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (api_key_id, provider_id),
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS api_key_extra_providers (
      api_key_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (api_key_id, provider_id),
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS api_key_capabilities (
      api_key_id TEXT NOT NULL,
      capability TEXT NOT NULL,
      enabled    INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (api_key_id, capability),
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sessions (
      sid     TEXT PRIMARY KEY,
      expires INTEGER NOT NULL,
      data    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS engine_enrollments (
      id         TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name_hint  TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      used_at    INTEGER,
      device_id  TEXT,
      tailnet_key_id TEXT,
      continuation_token_hash TEXT,
      tailnet_key_box TEXT,
      tailnet_key_expires_at INTEGER,
      tailnet_recovering INTEGER,
      finalize_token_box TEXT,
      revoked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS tailnet_node_retirements (
      key_id TEXT PRIMARY KEY,
      tag TEXT NOT NULL,
      not_before INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS engine_devices (
      id TEXT PRIMARY KEY,
      enrollment_id TEXT NOT NULL UNIQUE REFERENCES engine_enrollments(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'Linux',
      device_profile TEXT,
      token_hash TEXT UNIQUE,
      hardware_origin TEXT,
      hardware_hub_id TEXT
    );

    CREATE TABLE IF NOT EXISTS self_host_endpoints (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      base_url   TEXT NOT NULL,
      api_key    TEXT NOT NULL DEFAULT '',
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS service_config (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comfyui_users (
      api_key_id       TEXT PRIMARY KEY,
      comfy_user_id    TEXT NOT NULL UNIQUE,
      created_at       INTEGER NOT NULL,
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS comfyui_plugin_audit (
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

    CREATE TABLE IF NOT EXISTS hardware_target_dim (
      target_key INTEGER PRIMARY KEY,
      target_id  TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS hardware_boot_dim (
      boot_key   INTEGER PRIMARY KEY,
      target_key INTEGER NOT NULL,
      boot_id    TEXT NOT NULL,
      UNIQUE (target_key, boot_id),
      FOREIGN KEY (target_key) REFERENCES hardware_target_dim(target_key)
    );

    CREATE TABLE IF NOT EXISTS hardware_collection_error_dim (
      error_key INTEGER PRIMARY KEY,
      code      TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS hardware_filesystem_dim (
      filesystem_key INTEGER PRIMARY KEY,
      target_key    INTEGER NOT NULL,
      filesystem_id TEXT NOT NULL,
      label         TEXT NOT NULL,
      mount_point   TEXT NOT NULL,
      UNIQUE (target_key, filesystem_id),
      FOREIGN KEY (target_key) REFERENCES hardware_target_dim(target_key)
    );

    CREATE TABLE IF NOT EXISTS hardware_accelerator_dim (
      accelerator_key INTEGER PRIMARY KEY,
      target_key      INTEGER NOT NULL,
      accelerator_id  TEXT NOT NULL,
      name            TEXT NOT NULL,
      supported_mask  INTEGER NOT NULL,
      memory_pool     INTEGER NOT NULL,
      UNIQUE (target_key, accelerator_id),
      FOREIGN KEY (target_key) REFERENCES hardware_target_dim(target_key)
    );

    CREATE TABLE IF NOT EXISTS hardware_temperature_dim (
      temperature_key INTEGER PRIMARY KEY,
      target_key      INTEGER NOT NULL,
      temperature_id  TEXT NOT NULL,
      label           TEXT NOT NULL,
      component_type  INTEGER NOT NULL,
      warning_milli   INTEGER,
      critical_milli  INTEGER,
      UNIQUE (target_key, temperature_id),
      FOREIGN KEY (target_key) REFERENCES hardware_target_dim(target_key)
    );

    CREATE TABLE IF NOT EXISTS hardware_sample (
      sample_id             INTEGER PRIMARY KEY,
      target_key            INTEGER NOT NULL,
      collected_at          INTEGER NOT NULL,
      source_sampled_at     INTEGER,
      state                 INTEGER NOT NULL CHECK (state IN (0, 1, 2)),
      collection_error_key  INTEGER,
      boot_key              INTEGER,
      uptime_seconds        INTEGER,
      logical_cores         INTEGER,
      cpu_util_milli        INTEGER,
      load1_milli           INTEGER,
      load5_milli           INTEGER,
      load15_milli          INTEGER,
      cpu_power_milli       INTEGER,
      memory_architecture   INTEGER,
      memory_used_bytes     INTEGER,
      memory_total_bytes    INTEGER,
      payload_version       INTEGER,
      UNIQUE (target_key, collected_at),
      FOREIGN KEY (target_key) REFERENCES hardware_target_dim(target_key),
      FOREIGN KEY (collection_error_key) REFERENCES hardware_collection_error_dim(error_key),
      FOREIGN KEY (boot_key) REFERENCES hardware_boot_dim(boot_key)
    );

    CREATE TABLE IF NOT EXISTS hardware_filesystem_value (
      sample_id      INTEGER NOT NULL,
      filesystem_key INTEGER NOT NULL,
      used_bytes     INTEGER NOT NULL,
      total_bytes    INTEGER NOT NULL,
      PRIMARY KEY (sample_id, filesystem_key),
      FOREIGN KEY (sample_id) REFERENCES hardware_sample(sample_id) ON DELETE CASCADE,
      FOREIGN KEY (filesystem_key) REFERENCES hardware_filesystem_dim(filesystem_key)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS hardware_accelerator_value (
      sample_id          INTEGER NOT NULL,
      accelerator_key    INTEGER NOT NULL,
      memory_used_bytes  INTEGER,
      memory_total_bytes INTEGER,
      utilization_milli  INTEGER,
      temperature_milli  INTEGER,
      power_milli        INTEGER,
      power_limit_milli  INTEGER,
      PRIMARY KEY (sample_id, accelerator_key),
      FOREIGN KEY (sample_id) REFERENCES hardware_sample(sample_id) ON DELETE CASCADE,
      FOREIGN KEY (accelerator_key) REFERENCES hardware_accelerator_dim(accelerator_key)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS hardware_temperature_value (
      sample_id       INTEGER NOT NULL,
      temperature_key INTEGER NOT NULL,
      temperature_milli INTEGER,
      PRIMARY KEY (sample_id, temperature_key),
      FOREIGN KEY (sample_id) REFERENCES hardware_sample(sample_id) ON DELETE CASCADE,
      FOREIGN KEY (temperature_key) REFERENCES hardware_temperature_dim(temperature_key)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS hardware_sample_error (
      sample_id INTEGER NOT NULL,
      component TEXT NOT NULL,
      code      TEXT NOT NULL,
      PRIMARY KEY (sample_id, component, code),
      FOREIGN KEY (sample_id) REFERENCES hardware_sample(sample_id) ON DELETE CASCADE
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS client_history (
      api_key_id   TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('chat', 'image')),
      data         TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      PRIMARY KEY (api_key_id, kind)
    );

    CREATE TABLE IF NOT EXISTS fleet_devices (
      id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL, name TEXT NOT NULL,
      platform TEXT NOT NULL, token_hash TEXT UNIQUE, removing_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS fleet_devices_owner ON fleet_devices(api_key_id);

    CREATE TABLE IF NOT EXISTS fleet_enrollments (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      tag TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER,
      revoked_at INTEGER,
      device_id TEXT,
      staged_token_hash TEXT,
      tailnet_key_id TEXT,
      tailnet_key_box TEXT,
      tailnet_key_expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS fleet_enrollments_owner ON fleet_enrollments(api_key_id);

    CREATE TABLE IF NOT EXISTS fleet_workspaces (
      api_key_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      data TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (api_key_id, id),
      UNIQUE (api_key_id, name_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_default ON fleet_workspaces(api_key_id) WHERE is_default = 1;
    CREATE TABLE IF NOT EXISTS fleet_workspace_clients (
      api_key_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      payload_hash TEXT NOT NULL,
      PRIMARY KEY (api_key_id, workspace_id, client_id)
    );

    CREATE TABLE IF NOT EXISTS client_history_image (
      api_key_id   TEXT NOT NULL,
      entry_id     TEXT NOT NULL,
      image_index  INTEGER NOT NULL,
      mime         TEXT NOT NULL,
      data         BLOB NOT NULL,
      PRIMARY KEY (api_key_id, entry_id, image_index)
    );

    CREATE TABLE IF NOT EXISTS tts_history (
      api_key_id    TEXT NOT NULL,
      entry_id      TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      engine        TEXT NOT NULL CHECK (engine IN ('foundry', 'azure-speech', 'breeze')),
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

    CREATE TABLE IF NOT EXISTS admin_preflight_job (
      singleton_id  INTEGER PRIMARY KEY CHECK (singleton_id = 1),
      run_id        TEXT,
      phase         TEXT NOT NULL CHECK (phase IN ('idle', 'running', 'completed', 'failed', 'cancelled')),
      profiles_json TEXT NOT NULL,
      result_status TEXT CHECK (result_status IN ('pass', 'warning', 'fail')),
      started_at    INTEGER,
      updated_at    INTEGER NOT NULL,
      completed_at  INTEGER,
      error         TEXT,
      revision      INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS admin_preflight_job_nodes (
      node_id     TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL,
      sequence    INTEGER NOT NULL,
      group_name  TEXT NOT NULL,
      label       TEXT NOT NULL,
      parent_id   TEXT,
      status      TEXT NOT NULL CHECK (status IN ('running', 'pass', 'warning', 'fail', 'skipped')),
      reason      TEXT,
      duration_ms INTEGER,
      updated_at  INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_client_history_image_entry
      ON client_history_image(api_key_id, entry_id);
    CREATE INDEX IF NOT EXISTS idx_tts_history_owner_created
      ON tts_history(api_key_id, created_at DESC, entry_id DESC);
    CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
    CREATE INDEX IF NOT EXISTS idx_api_key_capabilities_key ON api_key_capabilities(api_key_id);
    CREATE INDEX IF NOT EXISTS idx_comfyui_plugin_audit_created ON comfyui_plugin_audit(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_hardware_sample_collected
      ON hardware_sample(collected_at DESC);
    CREATE INDEX IF NOT EXISTS idx_hardware_sample_target_collected
      ON hardware_sample(target_key, collected_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_preflight_job_nodes_sequence
      ON admin_preflight_job_nodes(sequence);
  `);

  // Extend the existing CHECK without losing any history or its owner index.
  const ttsSchema = db!.prepare("SELECT sql FROM sqlite_master WHERE name = 'tts_history'").get() as { sql: string };
  if (!ttsSchema.sql.includes("'breeze'")) {
    db!.exec('BEGIN IMMEDIATE');
    try {
      db!.exec('ALTER TABLE tts_history RENAME TO tts_history_before_breeze');
      db!.exec(ttsSchema.sql.replace(/'azure-speech'/, "'azure-speech', 'breeze'"));
      db!.exec('INSERT INTO tts_history SELECT * FROM tts_history_before_breeze');
      db!.exec('DROP TABLE tts_history_before_breeze');
      db!.exec('CREATE INDEX idx_tts_history_owner_created ON tts_history(api_key_id, created_at DESC, entry_id DESC)');
      db!.exec('COMMIT');
    } catch (error) {
      db!.exec('ROLLBACK');
      throw error;
    }
  }

  db!.prepare(`
    INSERT OR IGNORE INTO admin_preflight_job (
      singleton_id, run_id, phase, profiles_json, result_status,
      started_at, updated_at, completed_at, error, revision
    ) VALUES (1, NULL, 'idle', '{}', NULL, NULL, ?, NULL, NULL, 0)
  `).run(Date.now());

  ensureComfyUIJobsSchema();
  ensureRequestSchema();
  ensureRequestMetricsColumns();
}

/**
 * Preserve data created by the earlier product-specific naming. This runs
 * before the current tables are created so an existing installation keeps its
 * key ownership, queue history, and plugin audit records. ComfyUI telemetry
 * is retired separately below and is deliberately not migrated.
 */
function migrateLegacyComfyUIStorage(): void {
  const tablePairs = [
    ['h3_jobs', 'comfyui_jobs'],
    ['h3_comfy_users', 'comfyui_users'],
    ['h3_plugin_audit', 'comfyui_plugin_audit'],
  ] as const;
  for (const [legacy, current] of tablePairs) {
    if (!tableExists(legacy)) continue;
    if (!tableExists(current)) {
      db!.exec(`ALTER TABLE ${legacy} RENAME TO ${current}`);
    } else {
      // A partially completed upgrade may have created both tables. Keep all
      // rows from the old table, preferring rows already present in the new one.
      db!.exec(`INSERT OR IGNORE INTO ${current} SELECT * FROM ${legacy}`);
      db!.exec(`DROP TABLE ${legacy}`);
    }
  }
  if (tableExists('service_config')) {
    db!.exec(`
      UPDATE service_config
      SET key = 'comfyuiBaseUrl'
      WHERE key = 'h3BaseUrl'
        AND NOT EXISTS (SELECT 1 FROM service_config WHERE key = 'comfyuiBaseUrl');
      DELETE FROM service_config WHERE key = 'h3BaseUrl';
    `);
  }
  if (tableExists('api_key_capabilities')) {
    db!.exec(`
      UPDATE api_key_capabilities
      SET capability = 'comfyui.plugins.manage'
      WHERE capability = 'h3.plugins.manage'
        AND NOT EXISTS (
          SELECT 1 FROM api_key_capabilities current
          WHERE current.api_key_id = api_key_capabilities.api_key_id
            AND current.capability = 'comfyui.plugins.manage'
        );
      DELETE FROM api_key_capabilities WHERE capability = 'h3.plugins.manage';
      INSERT OR IGNORE INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
      SELECT id, 'comfyui.models.manage', 1, strftime('%s','now') * 1000
      FROM api_keys
      WHERE id NOT LIKE '__ai_proxy_hub_%';
    `);
  }
}

/**
 * ComfyUI telemetry history is intentionally retired for now. This removes
 * both the current and pre-rename table names before the new schema starts
 * serving requests. The one-time VACUUM is what returns their freed pages to
 * the filesystem instead of leaving them on SQLite's freelist.
 */
function dropRetiredComfyUITelemetry(): void {
  const retiredTables = ['comfyui_telemetry_samples', 'h3_telemetry_samples'];
  const hadRetiredStorage = retiredTables.some((name) => tableExists(name));
  if (!hadRetiredStorage) return;

  db!.exec(`
    DROP INDEX IF EXISTS idx_comfyui_telemetry_sampled;
    DROP INDEX IF EXISTS idx_h3_telemetry_sampled;
    DROP TABLE IF EXISTS comfyui_telemetry_samples;
    DROP TABLE IF EXISTS h3_telemetry_samples;
  `);
  try {
    db!.exec('VACUUM');
  } catch (err) {
    // Deletion is complete even if compaction is deferred by a transient
    // lock; the next explicit maintenance run can reclaim the freelist.
    console.error('[db] failed to compact after retiring ComfyUI telemetry:', err);
  }
}

/**
 * Model management is enabled by default for existing Hub keys. Run this
 * after the structured tables have been created so installations that predate
 * the capability table are upgraded as well as installations that already
 * had the table.
 */
function ensureDefaultComfyUICapabilities(): void {
  db!.prepare(`
    INSERT OR IGNORE INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
    SELECT id, 'comfyui.models.manage', 1, ?
    FROM api_keys
    WHERE id NOT LIKE '__ai_proxy_hub_%'
  `).run(Date.now());
}

function createComfyUIJobsTable(name = 'comfyui_jobs'): void {
  db!.exec(`
    CREATE TABLE IF NOT EXISTS ${name} (
      id              TEXT PRIMARY KEY,
      api_key_id      TEXT NOT NULL,
      prompt_id       TEXT UNIQUE,
      status          TEXT NOT NULL CHECK (status IN ('submitting', 'queued', 'running', 'completed', 'failed', 'cancelled', 'timed_out')),
      source          TEXT NOT NULL DEFAULT 'durable' CHECK (source IN ('durable', 'native', 'preflight')),
      payload         TEXT,
      outputs         TEXT NOT NULL DEFAULT '[]',
      error           TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      submitted_at    INTEGER,
      started_at      INTEGER,
      last_checked_at INTEGER,
      completed_at    INTEGER,
      FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    )
  `);
}

function ensureComfyUIJobsSchema(): void {
  if (!tableExists('comfyui_jobs')) {
    createComfyUIJobsTable();
  } else {
    const columns = columnNames('comfyui_jobs');
    const sql = String((db!.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comfyui_jobs'`).get() as any)?.sql ?? '');
    const needsRebuild =
      !columns.has('source') ||
      !columns.has('payload') ||
      !columns.has('submitted_at') ||
      !columns.has('started_at') ||
      !sql.includes("'cancelled'") ||
      !sql.includes("'timed_out'");
    if (needsRebuild) {
      createComfyUIJobsTable('comfyui_jobs_new');
      db!.exec(`
        INSERT INTO comfyui_jobs_new (
          id, api_key_id, prompt_id, status, source, payload, outputs, error,
          created_at, updated_at, submitted_at, started_at, last_checked_at, completed_at
        )
        SELECT id, api_key_id, prompt_id, status, 'durable', NULL, outputs, error,
               created_at, updated_at,
               CASE WHEN prompt_id IS NOT NULL THEN updated_at ELSE NULL END,
               CASE WHEN status IN ('running', 'completed', 'failed') THEN updated_at ELSE NULL END,
               last_checked_at, completed_at
        FROM comfyui_jobs
      `);
      db!.exec(`DROP TABLE comfyui_jobs`);
      db!.exec(`ALTER TABLE comfyui_jobs_new RENAME TO comfyui_jobs`);
    }
  }
  db!.exec(`
    CREATE INDEX IF NOT EXISTS idx_comfyui_jobs_owner_created ON comfyui_jobs(api_key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_comfyui_jobs_active ON comfyui_jobs(status) WHERE status IN ('submitting', 'queued', 'running');
  `);
}

function importLegacyApiKeys(dir: string): void {
  const legacyPath = path.join(dir, 'api-keys.json');
  if (!fs.existsSync(legacyPath)) return;
  const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf-8')) as any[];
  if (!Array.isArray(raw)) return;

  db!.exec('BEGIN IMMEDIATE');
  try {
    const insertKey = db!.prepare(`
      INSERT OR IGNORE INTO api_keys
        (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertProvider = db!.prepare(`
      INSERT OR IGNORE INTO api_key_providers (api_key_id, provider_id, enabled)
      VALUES (?, ?, 1)
    `);
    const insertModelCapability = db!.prepare(`
      INSERT OR IGNORE INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
      VALUES (?, 'comfyui.models.manage', 1, ?)
    `);

    for (const key of raw) {
      if (
        typeof key?.id !== 'string' ||
        typeof key?.name !== 'string' ||
        typeof key?.keyHash !== 'string' ||
        typeof key?.keyPrefix !== 'string' ||
        typeof key?.createdAt !== 'number'
      ) {
        continue;
      }
      insertKey.run(
        key.id,
        key.name,
        key.keyHash,
        key.keyPrefix,
        key.createdAt,
        typeof key.lastUsedAt === 'number' ? key.lastUsedAt : null,
        key.enabled === false ? 0 : 1,
      );
      for (const provider of configuredProviderSwitches()) {
        insertProvider.run(key.id, provider);
      }
      insertModelCapability.run(key.id, Date.now());
    }
    db!.exec('COMMIT');
  } catch (err) {
    db!.exec('ROLLBACK');
    throw err;
  }
}

function prepareDbFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const files = legacyStorageFiles(dir);
  if (files.length > 0) {
    createLegacyBackup(dir, preMigrationBackupFiles(dir, files));
    if (!fs.existsSync(hubDbPath()) && fs.existsSync(legacyDbPath())) {
      fs.copyFileSync(legacyDbPath(), hubDbPath());
    }
  }
  return files;
}

export function getDb(): DatabaseSync {
  if (db) return db;

  const dir = dataDir();
  const removableLegacyFiles = prepareDbFiles(dir);
  db = new DatabaseSync(hubDbPath());
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');

  migrateLegacyComfyUIStorage();
  dropRetiredComfyUITelemetry();
  ensureAdminPreflightJobSchema();
  createStructuredTables();
  if (!columnNames('hardware_sample').has('cpu_power_milli')) {
    db!.exec('ALTER TABLE hardware_sample ADD COLUMN cpu_power_milli INTEGER');
  }
  const engineColumns = columnNames('engine_enrollments');
  for (const [column, type] of [
    ['continuation_token_hash', 'TEXT'], ['tailnet_key_box', 'TEXT'],
    ['tailnet_key_expires_at', 'INTEGER'], ['tailnet_recovering', 'INTEGER'], ['finalize_token_box', 'TEXT'],
  ]) {
    if (!engineColumns.has(column)) db.exec(`ALTER TABLE engine_enrollments ADD COLUMN ${column} ${type}`);
  }
  ensureDeviceRowSchema();
  if (tableExists('engine_devices')) {
    const deviceColumns = columnNames('engine_devices');
    for (const column of ['control_enabled', 'control_grant_revoked']) {
      if (deviceColumns.has(column)) db!.exec(`ALTER TABLE engine_devices DROP COLUMN ${column}`);
    }
  }
  // Fleet tailnet admission (spec 63): the enrollment row holds the minted
  // PreAuthKey id plus the key sealed to the enrollment-token holder, so a
  // lost admission reply replays and the join stays verifiable.
  if (!columnNames('fleet_devices').has('removing_at')) {
    db!.exec('ALTER TABLE fleet_devices ADD COLUMN removing_at INTEGER');
  }
  const fleetAdmission = columnNames('fleet_enrollments');
  for (const [column, type] of [
    ['tailnet_key_id', 'TEXT'], ['tailnet_key_box', 'TEXT'], ['tailnet_key_expires_at', 'INTEGER'], ['staged_token_hash', 'TEXT'],
  ] as const) {
    if (!fleetAdmission.has(column)) db!.exec(`ALTER TABLE fleet_enrollments ADD COLUMN ${column} ${type}`);
  }
  db!.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_engine_device_token
    ON engine_devices(token_hash) WHERE token_hash IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_staged_token
    ON fleet_enrollments(staged_token_hash) WHERE staged_token_hash IS NOT NULL`);
  ensureFleetWorkspacePositionSchema();
  ensureFleetStorage(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS comfyui_input_blobs (
      digest TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS comfyui_input_files (
      id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL, digest TEXT NOT NULL,
      filename TEXT NOT NULL, created_at INTEGER NOT NULL, attached INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE,
      FOREIGN KEY(digest) REFERENCES comfyui_input_blobs(digest)
    );
    CREATE INDEX IF NOT EXISTS idx_comfyui_input_owner ON comfyui_input_files(api_key_id,digest);
    CREATE TABLE IF NOT EXISTS comfyui_task_inputs (
      job_id TEXT NOT NULL, file_id TEXT NOT NULL, PRIMARY KEY(job_id,file_id),
      FOREIGN KEY(job_id) REFERENCES comfyui_jobs(id) ON DELETE CASCADE,
      FOREIGN KEY(file_id) REFERENCES comfyui_input_files(id)
    );
    CREATE INDEX IF NOT EXISTS idx_comfyui_task_input_file ON comfyui_task_inputs(file_id);
    CREATE TABLE IF NOT EXISTS comfyui_submission_ids (
      api_key_id TEXT NOT NULL, submission_id TEXT NOT NULL, digest TEXT NOT NULL,
      job_id TEXT NOT NULL UNIQUE, PRIMARY KEY(api_key_id,submission_id),
      FOREIGN KEY(job_id) REFERENCES comfyui_jobs(id) ON DELETE CASCADE,
      FOREIGN KEY(api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_comfyui_jobs_retention
      ON comfyui_jobs(COALESCE(completed_at,updated_at))
      WHERE status IN ('completed','failed','cancelled','timed_out');
  `);
  ensureDefaultComfyUICapabilities();
  importLegacyApiKeys(dir);
  removeLooseLegacyFiles(dir, removableLegacyFiles);

  return db;
}

export interface RequestRow {
  requestId: string;
  timestamp: number;
  apiKeyId: string | null;
  provider?: Provider | null;
  publicPath?: string | null;
  upstreamPath?: string | null;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningEnabled?: boolean | null;
  reasoningEffort?: string | null;
  status: number;
  error: string | null;
  durationMs: number;
  stream: boolean;
  /** Free-form per-request context (e.g. image size/quality). */
  metadata?: RequestMetadata | null;
  /** Completion moment, ms epoch (LLM reads only; null on legacy rows). */
  endTsMs?: number | null;
  /** First output-token frame moment, ms epoch (streaming LLM only). */
  firstTokenTsMs?: number | null;
  /** Last observed token moment, ms epoch (streaming LLM only). */
  lastTokenTsMs?: number | null;
}

const INSERT_SQL = `
  INSERT INTO requests
    (request_id, timestamp, api_key_id, provider, public_path, upstream_path, model,
     input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
     reasoning_enabled, reasoning_effort, status, error, duration_ms, stream, metadata,
     end_ts_ms, first_token_ts_ms, last_token_ts_ms)
  VALUES
    (@requestId, @timestamp, @apiKeyId, @provider, @publicPath, @upstreamPath, @model,
     @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens,
     @reasoningEnabled, @reasoningEffort, @status, @error, @durationMs, @stream, @metadata,
     @endTsMs, @firstTokenTsMs, @lastTokenTsMs)
`;

let requestsLogGeneration = 0;
let historyRevision = 0;

// Call after any in-process mutation other than an ordinary append.
export function invalidateRequestHistory() {
  historyRevision++;
  requestsLogGeneration++;
}

export function requestHistoryEpoch(): string {
  // data_version on the writer changes only for commits by other connections.
  return `${historyRevision}:${getDb().prepare('PRAGMA data_version').get()!.data_version}`;
}

export function getRequestsLogGeneration(): number {
  return requestsLogGeneration;
}

export function logRequest(row: RequestRow): void {
  try {
    const metadata = row.metadata ? JSON.stringify(row.metadata) : null;
    // node:sqlite rejects unknown named parameters and non-primitive values,
    // so build the params object explicitly rather than spreading `row`.
    getDb().prepare(INSERT_SQL).run({
      requestId: row.requestId,
      timestamp: row.timestamp,
      apiKeyId: row.apiKeyId,
      provider: row.provider ?? null,
      publicPath: row.publicPath ?? null,
      upstreamPath: row.upstreamPath ?? null,
      model: row.model,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      reasoningEnabled: row.reasoningEnabled == null ? null : row.reasoningEnabled ? 1 : 0,
      reasoningEffort: row.reasoningEffort ?? null,
      status: row.status,
      error: row.error,
      durationMs: row.durationMs,
      stream: row.stream ? 1 : 0,
      metadata,
      endTsMs: row.endTsMs ?? null,
      firstTokenTsMs: row.firstTokenTsMs ?? null,
      lastTokenTsMs: row.lastTokenTsMs ?? null,
    });
    requestsLogGeneration += 1;
    if (row.provider === 'deepseek' && row.model && !Object.hasOwn(DEEPSEEK_OFFICIAL_PRICING, row.model)
      && row.status >= 200 && row.status < 300 && !row.error
      && [row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens].some(value => value != null && value > 0)) {
      emitLogEvent({ level: 'warn', event: 'pricing.unavailable', message: 'No pricing configured for DeepSeek official model',
        provider: 'deepseek', model: row.model, requestId: row.requestId });
    }
  } catch (err) {
    console.error('[db] logRequest failed:', err);
  }
}

export function closeDbForTests(): void {
  if (!db) return;
  db.close();
  db = null;
}
