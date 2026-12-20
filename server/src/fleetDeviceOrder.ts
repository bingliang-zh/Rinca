import { getDb } from './db';

export function getFleetDeviceOrder(owner: string): unknown {
  const row = getDb().prepare('SELECT data FROM fleet_device_order WHERE api_key_id = ?').get(owner) as { data: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

export function putFleetDeviceOrder(owner: string, value: unknown): void {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > 4 * 1024 * 1024) {
    throw Object.assign(new Error('Workspace document too large'), { statusCode: 413 });
  }
  getDb().prepare(`INSERT INTO fleet_device_order (api_key_id, data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(api_key_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
    .run(owner, data, Date.now());
}
