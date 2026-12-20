import { getDb } from './db';
import { engineEndpointId } from './engineEndpointId';
import { engineLinkOrigin } from './engineInstance';

interface ManagedRow {
  id: string;
  label: string;
  baseUrl: string | null;
  monitorToken: string | null;
  controlToken: string | null;
  controlEnabled: number;
  hubId: string | null;
}

/**
 * Pairing-owned targets are derived on read, so completion and revocation need
 * no restart. Every finalized engine device row is a hardware target: dialed
 * devices (spec 63) answer on the frame plane, transitional LAN enrollments
 * still carry monitor/control credentials for direct probes.
 */
export function engineHardwareTargets() {
  const rows = getDb().prepare(`SELECT e.id, e.device_name AS label, e.hardware_origin AS baseUrl,
      e.monitor_token AS monitorToken, e.control_token AS controlToken, e.control_enabled AS controlEnabled,
      e.hardware_hub_id AS hubId
    FROM engine_enrollments e
    WHERE e.used_at IS NOT NULL AND e.revoked_at IS NULL
      AND (e.monitor_token IS NOT NULL OR e.hardware_hub_id IS NOT NULL)
      AND e.device_name IS NOT NULL
    ORDER BY e.created_at, e.id`).all() as unknown as ManagedRow[];
  return rows.map(({ id, hubId, baseUrl, ...row }) => ({
    ...row, baseUrl: baseUrl ?? '', id: `compat-${id}`, endpointId: engineEndpointId(id),
    requestBaseUrl: hubId && baseUrl ? engineLinkOrigin(hubId, baseUrl) : baseUrl,
  }));
}
