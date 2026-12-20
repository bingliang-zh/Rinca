import { isDeepStrictEqual } from 'node:util';
import { getDb } from './db';
import { DEVICE_ENROLLMENT_TTL_MS, engineHeadscaleConfig, readAclPolicy, uploadAclPolicy } from './engineHeadscale';
import { hubTailnetDevicePort } from './networkMode';
import { renderTailnetPolicy, tailnetPolicyJson } from './tailnetPolicy';

export function hubTailnetTag(): string {
  return process.env.HUB_HEADSCALE_HUB_TAG || 'tag:hub';
}

export function currentTailnetPolicy(): string {
  const config = engineHeadscaleConfig();
  const owners = getDb().prepare(`SELECT DISTINCT api_key_id AS id FROM fleet_devices
    UNION SELECT api_key_id FROM fleet_enrollments WHERE used_at IS NULL AND revoked_at IS NULL
      AND created_at > ?`).all(Date.now() - DEVICE_ENROLLMENT_TTL_MS) as Array<{ id: string }>;
  return tailnetPolicyJson(renderTailnetPolicy({
    hubTag: hubTailnetTag(),
    hubPort: hubTailnetDevicePort(),
    engineTag: config?.tag ?? 'tag:engine',
    fleetOwnerKeyIds: owners.map(owner => owner.id),
  }));
}

let tail: Promise<unknown> = Promise.resolve();
let retry: ReturnType<typeof setTimeout> | undefined;

/** Serialize reconciliation so an earlier snapshot cannot overwrite a newer one. */
export function syncTailnetPolicy(): Promise<boolean> {
  const operation = tail.then(async () => {
    const config = engineHeadscaleConfig();
    if (!config) return false;
    const expected = currentTailnetPolicy();
    await uploadAclPolicy(config, expected);
    const actual = await readAclPolicy(config);
    if (!isDeepStrictEqual(JSON.parse(expected), JSON.parse(actual))) throw new Error('headscale_policy_readback_mismatch');
    if (retry) { clearTimeout(retry); retry = undefined; }
    return true;
  });
  tail = operation.catch(() => undefined);
  return operation;
}

/** Runtime callers get failure feedback; a timed retry also repairs drift. */
export async function syncTailnetPolicyAfterChange(): Promise<boolean> {
  try {
    return await syncTailnetPolicy();
  } catch {
    console.error('[hub] Tailnet policy synchronization failed; retrying');
    retry ??= setTimeout(() => {
      retry = undefined;
      void syncTailnetPolicyAfterChange();
    }, 30_000).unref();
    return false;
  }
}

/**
 * Auth-on startup is fail-closed. A short reconciliation window tolerates
 * container start ordering without ever listening on an unconfirmed policy.
 */
export async function syncTailnetPolicyAtStartup(): Promise<true> {
  const raw = process.env.HUB_TAILNET_POLICY_STARTUP_TIMEOUT_MS;
  const timeout = raw === undefined || raw === '' ? 60_000 : Number(raw);
  if (!Number.isInteger(timeout) || timeout < 0 || timeout > 300_000) throw new Error('invalid_tailnet_policy_startup_timeout');
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      if (await syncTailnetPolicy()) return true;
      throw new Error('tailnet_policy_unconfigured');
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 1_000));
    }
  }
}
