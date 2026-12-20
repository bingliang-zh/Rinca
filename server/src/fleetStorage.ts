import type { DatabaseSync } from 'node:sqlite';
import migration from './fleet-storage-migration.json';
import policy from './storage-policy.json';

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Also handles pre-versioned local databases; deployments use migrate-data.sh. */
export function ensureFleetStorage(db: DatabaseSync): void {
  const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(migration.createOrder);
    if (hasTable('workspace_state')) {
      if (db.prepare("SELECT 1 FROM workspace_state WHERE name NOT IN ('shell', 'device-order', 'kanban') LIMIT 1").get()) {
        throw new Error('Unrecognized legacy workspace surface');
      }
      db.exec(`CREATE TABLE IF NOT EXISTS workspace_transaction_clients (
        api_key_id TEXT NOT NULL, client_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload_hash TEXT,
        PRIMARY KEY (api_key_id, client_id))`);
      if (!db.prepare('PRAGMA table_info(workspace_transaction_clients)').all().some(row => row.name === 'payload_hash')) {
        db.exec('ALTER TABLE workspace_transaction_clients ADD COLUMN payload_hash TEXT');
      }
      db.exec(migration.migrate.join('\n'));
    }
    if (hasTable('workspace_transaction_clients') && !db.prepare('SELECT 1 FROM workspace_transaction_clients LIMIT 1').get()) {
      db.exec('DROP TABLE workspace_transaction_clients');
    }
    const rows = Object.entries(policy.tables).map(([name, fields]) => `(${[name, ...fields].map(literal).join(', ')})`).join(', ');
    const scopedRows = policy.serviceConfigImportKeys.map(key =>
      `(${[key, 'shared catalog', 'import', 'snapshot before change'].map(literal).join(', ')})`).join(', ');
    db.exec(`DROP VIEW IF EXISTS data_inventory;
      CREATE VIEW data_inventory AS
        WITH inventory(object_name, data_owner, preview_refresh, backup_policy) AS (VALUES ${rows}),
             settings(object_name, data_owner, preview_refresh, backup_policy) AS (VALUES ${scopedRows})
        SELECT m.name AS object_name, 'table' AS object_type,
               coalesce(i.data_owner, 'unclassified') AS data_owner,
               coalesce(i.preview_refresh, 'block') AS preview_refresh,
               coalesce(i.backup_policy, 'unclassified') AS backup_policy
        FROM sqlite_master m LEFT JOIN inventory i ON i.object_name = m.name
        WHERE m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
        UNION ALL SELECT object_name, 'service_config key', data_owner, preview_refresh, backup_policy FROM settings;`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
