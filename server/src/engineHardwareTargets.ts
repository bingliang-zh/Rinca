import { getDb } from './db';
import { engineEndpointId } from './engineEndpointId';
import { engineLinkOrigin } from './engineInstance';

interface ManagedRow {
  id: string;
  label: string;
  baseUrl: string | null;
  controlEnabled: number;
  hubId: string | null;
}

/**
 * Pairing-owned targets are derived on read, so completion and revocation need
 * no restart. Every finalized engine device is reached over the
 * device-initiated frame plane (spec 63); the inbound credentials are retired.
 */
export function engineHardwareTargets() {
  const rows = getDb().prepare(`SELECT d.id, d.name AS label, d.hardware_origin AS baseUrl,
      CASE WHEN d.hardware_origin IS NULL THEN 0 ELSE d.control_enabled END AS controlEnabled,
      d.hardware_hub_id AS hubId
    FROM engine_devices d JOIN engine_enrollments e ON e.id = d.enrollment_id
    WHERE e.used_at IS NOT NULL AND e.revoked_at IS NULL
    ORDER BY e.created_at, d.id`).all() as unknown as ManagedRow[];
  return rows.map(({ id, hubId, baseUrl: rawBaseUrl, ...row }) => {
    const baseUrl = rawBaseUrl ?? '';
    // The card id carries the engine- namespace; frame lookups ride the raw
    // enrollment id, the same key the dialed connection registers under.
    return { ...row, baseUrl, deviceId: id, id: `engine-${id}`, endpointId: engineEndpointId(id),
      requestBaseUrl: hubId && baseUrl ? engineLinkOrigin(hubId, baseUrl) : baseUrl };
  });
}
