import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

async function loadDbModule() {
  return import('../src/db');
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-db-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const mod = await loadDbModule();
    mod.closeDbForTests?.();
  } catch {
    // ignore failed cleanup imports
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('target app DB schema', () => {
  it('creates hub.db with provider-aware API key and request tables', async () => {
    const { getDb, closeDbForTests } = await loadDbModule();
    const db = getDb();

    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
      ORDER BY name
    `).all().map((r: any) => r.name);

    expect(tables).toContain('api_keys');
    expect(tables).toContain('api_key_providers');
    expect(tables).toContain('api_key_capabilities');
    expect(tables).toContain('requests');
    expect(tables).toContain('sessions');
    expect(tables).toContain('client_history');
    expect(tables).toContain('client_history_image');
    expect(tables).toContain('tts_history');
    expect(tables).toContain('comfyui_jobs');
    expect(tables).toContain('comfyui_users');
    expect(tables).toContain('comfyui_plugin_audit');
    expect(tables).not.toContain('comfyui_telemetry_samples');
    expect(tables).not.toContain('hardware_telemetry_samples');
    expect(tables).toEqual(expect.arrayContaining([
      'hardware_target_dim',
      'hardware_boot_dim',
      'hardware_collection_error_dim',
      'hardware_filesystem_dim',
      'hardware_accelerator_dim',
      'hardware_temperature_dim',
      'hardware_sample',
      'hardware_filesystem_value',
      'hardware_accelerator_value',
      'hardware_temperature_value',
      'hardware_sample_error',
    ]));
    expect(tables).toContain('admin_preflight_job');
    expect(tables).toContain('admin_preflight_job_nodes');

    const hardwareColumns = db.prepare(`PRAGMA table_info(hardware_sample)`).all()
      .map((column: any) => column.name);
    expect(hardwareColumns).toEqual([
      'sample_id',
      'target_key',
      'collected_at',
      'source_sampled_at',
      'state',
      'collection_error_key',
      'boot_key',
      'uptime_seconds',
      'logical_cores',
      'cpu_util_milli',
      'load1_milli',
      'load5_milli',
      'load15_milli',
      'cpu_power_milli',
      'memory_architecture',
      'memory_used_bytes',
      'memory_total_bytes',
      'payload_version',
    ]);

    const requestColumns = db.prepare(`PRAGMA table_info(requests)`).all() as any[];
    const names = requestColumns.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining([
      'provider',
      'public_path',
      'upstream_path',
      'reasoning_enabled',
      'reasoning_effort',
    ]));
    expect(names).not.toContain('cost_usd');
    expect(requestColumns.find((c) => c.name === 'input_tokens')?.notnull).toBe(0);

    const comfyuiJobColumns = db.prepare(`PRAGMA table_info(comfyui_jobs)`).all().map((column: any) => column.name);
    expect(comfyuiJobColumns).toEqual(expect.arrayContaining([
      'id',
      'api_key_id',
      'prompt_id',
      'status',
      'outputs',
      'last_checked_at',
      'completed_at',
      'source',
      'payload',
      'submitted_at',
      'started_at',
    ]));

    const comfyuiJobSql = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'comfyui_jobs'`).get() as { sql: string };
    expect(comfyuiJobSql.sql).toContain("'cancelled'");
    expect(comfyuiJobSql.sql).toContain("'timed_out'");

    const comfyuiUserColumns = db.prepare(`PRAGMA table_info(comfyui_users)`).all().map((column: any) => column.name);
    expect(comfyuiUserColumns).toEqual(expect.arrayContaining(['api_key_id', 'comfy_user_id', 'created_at']));

    const ttsHistoryColumns = db.prepare(`PRAGMA table_info(tts_history)`).all()
      .map((column: any) => column.name);
    expect(ttsHistoryColumns).toEqual([
      'api_key_id',
      'entry_id',
      'created_at',
      'engine',
      'model',
      'input_text',
      'voice',
      'output_format',
      'content_type',
      'parameters',
      'audio',
    ]);
    expect(db.prepare(`PRAGMA foreign_key_list(tts_history)`).all()).toEqual([]);
    expect(db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name = 'idx_tts_history_owner_created'
    `).get()).toEqual({ name: 'idx_tts_history_owner_created' });

    closeDbForTests();
  });

  it('backfills default ComfyUI model management for existing keys without a capability table', async () => {
    const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
    legacy.exec(`
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL, created_at INTEGER NOT NULL,
        last_used_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO api_keys VALUES ('existing-key', 'existing', 'hash-existing', 'cpx_old', 10, NULL, 1);
    `);
    legacy.close();

    const { getDb, closeDbForTests } = await loadDbModule();
    const db = getDb();

    expect(db.prepare(`
      SELECT enabled
      FROM api_key_capabilities
      WHERE api_key_id = ? AND capability = 'comfyui.models.manage'
    `).get('existing-key')).toEqual({ enabled: 1 });

    closeDbForTests();
  });

  it('imports legacy api-keys.json once and stores provider switches as rows', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'gh_test' }));
    writeFileSync(join(dataDir, 'api-keys.json'), JSON.stringify([
      {
        id: 'key_legacy',
        name: 'legacy',
        keyHash: 'hash_legacy',
        keyPrefix: 'cpx_abcd',
        createdAt: 1000,
        lastUsedAt: 2000,
        enabled: false,
      },
    ]));

    const { getDb, closeDbForTests } = await loadDbModule();
    const db = getDb();

    expect(db.prepare(`SELECT id, name, key_hash AS keyHash, key_prefix AS keyPrefix, enabled FROM api_keys`).all()).toEqual([
      {
        id: 'key_legacy',
        name: 'legacy',
        keyHash: 'hash_legacy',
        keyPrefix: 'cpx_abcd',
        enabled: 0,
      },
    ]);
    expect(db.prepare(`SELECT provider_id AS providerId, enabled FROM api_key_providers WHERE api_key_id = ? ORDER BY provider_id`).all('key_legacy')).toEqual([
      { providerId: 'copilot', enabled: 1 },
    ]);

    closeDbForTests();
  });

  it('converts workspace order keys to integer positions', async () => {
    const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
    legacy.exec(`
      CREATE TABLE fleet_workspaces (
        api_key_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0, data TEXT, order_key TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY (api_key_id, id), UNIQUE (api_key_id, name_key)
      );
      INSERT INTO fleet_workspaces VALUES ('owner', 'a', 'A', 'a', 1, NULL, 'z', 1);
      INSERT INTO fleet_workspaces VALUES ('owner', 'b', 'B', 'b', 0, NULL, 'm0m', 1);
      INSERT INTO fleet_workspaces VALUES ('owner', 'c', 'C', 'c', 0, NULL, 'mm', 1);
    `);
    legacy.close();

    const { getDb, closeDbForTests } = await loadDbModule();
    const db = getDb();
    const columns = db.prepare('PRAGMA table_info(fleet_workspaces)').all().map((column: any) => column.name);
    expect(columns).toContain('position');
    expect(columns).not.toContain('order_key');
    expect(db.prepare('SELECT id FROM fleet_workspaces ORDER BY position').all()).toEqual([
      { id: 'b' }, { id: 'c' }, { id: 'a' },
    ]);

    closeDbForTests();
  });

  it('migrates existing durable ComfyUI jobs into the shared scheduler schema without losing ownership', async () => {
    const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
    legacy.exec(`
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL, created_at INTEGER NOT NULL,
        last_used_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO api_keys VALUES ('owner-1', 'owner', 'hash-1', 'cpx_old', 10, NULL, 1);
      CREATE TABLE comfyui_jobs (
        id TEXT PRIMARY KEY,
        api_key_id TEXT NOT NULL,
        prompt_id TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('submitting', 'queued', 'running', 'completed', 'failed')),
        outputs TEXT NOT NULL DEFAULT '[]',
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_checked_at INTEGER,
        completed_at INTEGER,
        FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
      );
      INSERT INTO comfyui_jobs VALUES (
        'job-1', 'owner-1', 'prompt-1', 'completed', '[{"filename":"video.mp4"}]',
        NULL, 100, 200, 190, 200
      );
    `);
    legacy.close();

    const { getDb, closeDbForTests } = await loadDbModule();
    const migrated = getDb().prepare(`
      SELECT id, api_key_id AS apiKeyId, prompt_id AS promptId, status, source,
             payload, outputs, submitted_at AS submittedAt,
             started_at AS startedAt, completed_at AS completedAt
      FROM comfyui_jobs
    `).get();
    expect(migrated).toEqual({
      id: 'job-1',
      apiKeyId: 'owner-1',
      promptId: 'prompt-1',
      status: 'completed',
      source: 'durable',
      payload: null,
      outputs: '[{"filename":"video.mp4"}]',
      submittedAt: 200,
      startedAt: 200,
      completedAt: 200,
    });
    closeDbForTests();
  });

  it('renames legacy product storage and preserves ComfyUI ownership, settings, and grants', async () => {
    const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
    legacy.exec(`
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL, created_at INTEGER NOT NULL,
        last_used_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO api_keys VALUES ('owner-legacy', 'legacy owner', 'hash-legacy', 'cpx_old', 10, NULL, 1);
      CREATE TABLE service_config (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO service_config VALUES ('h3BaseUrl', 'http://127.0.0.1:8188', 20);
      CREATE TABLE api_key_capabilities (
        api_key_id TEXT NOT NULL, capability TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
        PRIMARY KEY (api_key_id, capability)
      );
      INSERT INTO api_key_capabilities VALUES ('owner-legacy', 'h3.plugins.manage', 1, 21);
      CREATE TABLE h3_comfy_users (
        api_key_id TEXT PRIMARY KEY, comfy_user_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
      INSERT INTO h3_comfy_users VALUES ('owner-legacy', 'comfy-user-legacy', 22);
      CREATE TABLE h3_plugin_audit (
        id TEXT PRIMARY KEY, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL,
        action TEXT NOT NULL, package_id TEXT, requested_version TEXT,
        previous_version TEXT, status TEXT NOT NULL, detail TEXT,
        created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER
      );
      INSERT INTO h3_plugin_audit VALUES (
        'audit-1', 'admin', 'admin', 'install', 'node-a', '1.0.0',
        NULL, 'completed', NULL, 23, 23, 24
      );
      CREATE TABLE h3_telemetry_samples (
        sampled_at INTEGER PRIMARY KEY, payload TEXT NOT NULL
      );
      INSERT INTO h3_telemetry_samples VALUES (25, '{"gpu":{"powerW":350}}');
      CREATE TABLE comfyui_telemetry_samples (
        sampled_at INTEGER PRIMARY KEY, payload TEXT NOT NULL
      );
      INSERT INTO comfyui_telemetry_samples VALUES (26, '{"gpu":{"powerW":351}}');
      CREATE TABLE h3_jobs (
        id TEXT PRIMARY KEY, api_key_id TEXT NOT NULL, prompt_id TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('submitting', 'queued', 'running', 'completed', 'failed')),
        outputs TEXT NOT NULL DEFAULT '[]', error TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        last_checked_at INTEGER, completed_at INTEGER,
        FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
      );
      INSERT INTO h3_jobs VALUES (
        'legacy-job', 'owner-legacy', 'legacy-prompt', 'completed',
        '[{"filename":"legacy.mp4"}]', NULL, 30, 40, 39, 40
      );
    `);
    legacy.close();

    const { getDb, closeDbForTests } = await loadDbModule();
    const db = getDb();

    expect(db.prepare('SELECT value FROM service_config WHERE key = ?').get('comfyuiBaseUrl')).toEqual({
      value: 'http://127.0.0.1:8188',
    });
    expect(db.prepare('SELECT enabled FROM api_key_capabilities WHERE api_key_id = ? AND capability = ?')
      .get('owner-legacy', 'comfyui.plugins.manage')).toEqual({ enabled: 1 });
    expect(db.prepare('SELECT comfy_user_id AS comfyUserId FROM comfyui_users WHERE api_key_id = ?')
      .get('owner-legacy')).toEqual({ comfyUserId: 'comfy-user-legacy' });
    expect(db.prepare('SELECT id FROM comfyui_plugin_audit').get()).toEqual({ id: 'audit-1' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('comfyui_telemetry_samples', 'h3_telemetry_samples')").all()).toEqual([]);
    expect(db.prepare('SELECT id, source, prompt_id AS promptId FROM comfyui_jobs').get()).toEqual({
      id: 'legacy-job',
      source: 'durable',
      promptId: 'legacy-prompt',
    });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'h3_%'").all()).toEqual([]);

    closeDbForTests();
  });

  it('backs up all pre-migration data files and removes loose legacy storage', async () => {
    writeFileSync(join(dataDir, 'api-keys.json'), JSON.stringify([
      {
        id: 'key_legacy',
        name: 'legacy',
        keyHash: 'hash_legacy',
        keyPrefix: 'cpx_abcd',
        createdAt: 1000,
        lastUsedAt: null,
        enabled: true,
      },
    ]));
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
      githubToken: 'gh_test',
      copilotPlan: '',
      setupAt: new Date().toISOString(),
      adminUsername: 'admin',
      adminPasswordHash: 'hash',
    }));
    const legacyDb = new DatabaseSync(join(dataDir, 'requests.db'));
    legacyDb.exec(`
      CREATE TABLE requests (
        request_id TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        api_key_id TEXT,
        model TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        cost_usd REAL,
        status INTEGER,
        error TEXT,
        duration_ms INTEGER,
        stream INTEGER DEFAULT 0,
        metadata TEXT
      )
    `);
    legacyDb.close();

    const { getDb, closeDbForTests } = await loadDbModule();
    getDb();
    closeDbForTests();

    const files = readdirSync(dataDir);
    const backup = files.find((name) => /^pre-hub-db-migration-.*\.tar\.gz$/.test(name));
    expect(backup).toBeTruthy();
    expect(files).toContain('hub.db');
    expect(files).toContain('credentials.json');
    expect(files).not.toContain('api-keys.json');
    expect(files).not.toContain('requests.db');
    expect(existsSync(join(dataDir, 'credentials.json'))).toBe(true);

    const contents = execFileSync('tar', ['-tzf', join(dataDir, backup!)], { encoding: 'utf-8' })
      .trim()
      .split('\n')
      .sort();
    expect(contents).toEqual(expect.arrayContaining([
      'api-keys.json',
      'credentials.json',
      'requests.db',
    ]));
  });

  it('logs raw request facts without storing authoritative cost', async () => {
    const { getDb, logRequest, closeDbForTests } = await loadDbModule();

    logRequest({
      requestId: 'req_1',
      timestamp: 123,
      apiKeyId: 'key_1',
      provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      upstreamPath: '/chat/completions',
      model: 'gemma-3',
      inputTokens: null,
      outputTokens: 7,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningEnabled: true,
      reasoningEffort: 'medium',
      status: 200,
      error: null,
      durationMs: 42,
      stream: false,
      metadata: { reasoning_effort: 'medium' },
    });

    const row = getDb().prepare(`
      SELECT provider AS provider,
             public_path AS publicPath,
             upstream_path AS upstreamPath,
             input_tokens AS inputTokens,
             cache_read_tokens AS cacheReadTokens,
             reasoning_enabled AS reasoningEnabled,
             reasoning_effort AS reasoningEffort
      FROM requests
      WHERE request_id = 'req_1'
    `).get() as any;

    expect(row).toEqual({
      provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      upstreamPath: '/chat/completions',
      inputTokens: null,
      cacheReadTokens: null,
      reasoningEnabled: 1,
      reasoningEffort: 'medium',
    });

    closeDbForTests();
  });
});
