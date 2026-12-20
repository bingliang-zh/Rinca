import { getDb } from './db';
import { engineHeadscaleConfig, revokeAdmissionKey } from './engineHeadscale';
import { notifyFleetNotice } from './fleetBrowserEvents';
import { fleetConnections } from './fleetConnections';
import { syncTailnetPolicyAfterChange } from './tailnetPolicySync';

const inFlight = new Map<string, Promise<void>>();

/** Fence Fleet access durably before any Headscale I/O. */
export function removeFleetDevice(id: string, owner: string): Promise<void> | null {
  const db = getDb();
  const fenced = db.prepare(`UPDATE fleet_devices SET token_hash = NULL, removing_at = ?
    WHERE id = ? AND api_key_id = ? AND removing_at IS NULL`).run(Date.now(), id, owner);
  if (fenced.changes) {
    // The UI must show the durable fence immediately; the eventual row
    // deletion arrives over the same notice channel after Headscale confirms.
    fleetConnections.closeDevice(id);
    notifyFleetNotice(owner, { kind: 'devices' });
  } else if (!db.prepare('SELECT 1 FROM fleet_devices WHERE id = ? AND api_key_id = ? AND removing_at IS NOT NULL').get(id, owner)) {
    return null;
  }
  const existing = inFlight.get(id);
  if (existing) return existing;
  const operation = (async () => {
    const admissions = db.prepare(`SELECT tailnet_key_id AS keyId, tag FROM fleet_enrollments
      WHERE device_id = ? AND tailnet_key_id IS NOT NULL`).all(id) as Array<{ keyId: string; tag: string }>;
    if (admissions.length) {
      const config = engineHeadscaleConfig();
      if (!config) throw new Error('headscale_unavailable');
      for (const { keyId, tag } of admissions) await revokeAdmissionKey(config, keyId, tag);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE fleet_enrollments SET tailnet_key_id = NULL, tailnet_key_box = NULL,
        tailnet_key_expires_at = NULL WHERE device_id = ?`).run(id);
      db.prepare('DELETE FROM fleet_devices WHERE id = ? AND api_key_id = ? AND removing_at IS NOT NULL').run(id, owner);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    notifyFleetNotice(owner, { kind: 'devices' });
    void syncTailnetPolicyAfterChange();
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, operation);
  return operation;
}

let sweeping = false;
export async function sweepFleetDeviceRemovals(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const rows = getDb().prepare(`SELECT id, api_key_id AS owner FROM fleet_devices
      WHERE removing_at IS NOT NULL ORDER BY removing_at LIMIT 16`).all() as Array<{ id: string; owner: string }>;
    for (const { id, owner } of rows) {
      try {
        await removeFleetDevice(id, owner);
      } catch {
        // Leave the node association available for retry and don't starve
        // newer rows when a particular Headscale lookup is failing.
        getDb().prepare('UPDATE fleet_devices SET removing_at = ? WHERE id = ? AND removing_at IS NOT NULL').run(Date.now(), id);
      }
    }
  } finally { sweeping = false; }
}

export function startFleetDeviceRemovalWorker(): void {
  const sweep = () => { void sweepFleetDeviceRemovals().catch(() => console.error('[hub] Fleet removal sweep failed')); };
  sweep();
  setInterval(sweep, 10_000).unref();
}
