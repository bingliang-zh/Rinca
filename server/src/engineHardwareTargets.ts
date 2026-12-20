import { getDb } from './db';
import { engineEndpointId } from './engineEndpointId';
import { engineLinkOrigin } from './engineInstance';

interface ManagedRow {
  id: string;
  label: string;
  baseUrl: string;
  monitorToken: string;
  controlToken: string | null;
  hubId: string | null;
}

/** Pairing-owned targets are derived on read, so completion and revocation need no restart. */
export function engineHardwareTargets() {
  const rows = getDb().prepare(`SELECT e.id, e.device_name AS label, e.hardware_origin AS baseUrl,
      e.monitor_token AS monitorToken, e.control_token AS controlToken, e.hardware_hub_id AS hubId
    FROM engine_enrollments e
    WHERE e.used_at IS NOT NULL AND e.revoked_at IS NULL AND e.monitor_token IS NOT NULL
      AND e.hardware_origin IS NOT NULL AND e.device_name IS NOT NULL
    ORDER BY e.created_at, e.id`).all() as unknown as ManagedRow[];
  return rows.map(({ id, hubId, ...row }) => ({ ...row, id: `compat-${id}`, endpointId: engineEndpointId(id),
    requestBaseUrl: hubId ? engineLinkOrigin(hubId, row.baseUrl) : row.baseUrl }));
}
