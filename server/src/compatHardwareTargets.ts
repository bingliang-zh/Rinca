import { getDb } from './db';
import { compatEndpointId } from './compatEndpointId';
import { compatLinkOrigin } from './compatLink';

interface ManagedRow {
  id: string;
  label: string;
  baseUrl: string;
  monitorToken: string;
  controlToken: string | null;
  hubId: string | null;
}

/** Pairing-owned targets are derived on read, so completion and revocation need no restart. */
export function compatHardwareTargets() {
  const rows = getDb().prepare(`SELECT e.id, e.device_name AS label, e.hardware_origin AS baseUrl,
      e.monitor_token AS monitorToken, e.control_token AS controlToken, e.hardware_hub_id AS hubId
    FROM device_compat_enrollments e
    WHERE e.used_at IS NOT NULL AND e.revoked_at IS NULL AND e.monitor_token IS NOT NULL
      AND e.hardware_origin IS NOT NULL AND e.device_name IS NOT NULL
    ORDER BY e.created_at, e.id`).all() as unknown as ManagedRow[];
  return rows.map(({ id, hubId, ...row }) => ({ ...row, id: `compat-${id}`, endpointId: compatEndpointId(id),
    requestBaseUrl: hubId ? compatLinkOrigin(hubId, row.baseUrl) : row.baseUrl }));
}
