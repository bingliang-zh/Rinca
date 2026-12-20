/**
 * Renders the tailnet policy from Hub tables and uploads it to the
 * Hub-managed Headscale (spec 63). Every enrollment-completing or
 * device-removing path calls syncTailnetPolicy after its transaction; the
 * upload is best-effort-for-retry: a failure is returned to the caller,
 * which already fences its own lifecycle on headscale availability. Without
 * a configured Headscale (auth-off / trusted-LAN) there is no tailnet and
 * the sync is a no-op.
 */
import { getDb } from './db';
import { engineHeadscaleConfig, uploadAclPolicy } from './engineHeadscale';
import { renderTailnetPolicy, tailnetPolicyJson } from './tailnetPolicy';

/** Tag of this Hub's own tailnet node; provisioned alongside the deployment. */
export function hubTailnetTag(): string {
  return process.env.HUB_HEADSCALE_HUB_TAG || 'tag:hub';
}

export function currentTailnetPolicy(): string {
  const config = engineHeadscaleConfig();
  const owners = getDb().prepare(`SELECT DISTINCT api_key_id AS id FROM fleet_devices
    UNION SELECT api_key_id FROM fleet_enrollments WHERE used_at IS NULL AND revoked_at IS NULL`)
    .all() as Array<{ id: string }>;
  return tailnetPolicyJson(renderTailnetPolicy({
    hubTag: hubTailnetTag(),
    engineTag: config?.tag ?? 'tag:engine',
    fleetOwnerKeyIds: owners.map(owner => owner.id),
  }));
}

/** Returns false when no Headscale is configured (nothing to sync). */
export async function syncTailnetPolicy(): Promise<boolean> {
  const config = engineHeadscaleConfig();
  if (!config) return false;
  await uploadAclPolicy(config, currentTailnetPolicy());
  return true;
}
