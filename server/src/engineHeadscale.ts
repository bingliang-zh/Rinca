import { readFileSync } from 'node:fs';
import { getDb } from './db';

export interface EngineHeadscaleConfig {
  loginUrl: string;
  apiOrigin: string;
  tokenFile: string;
  userId: string;
  tag: string;
}

const id = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : '';
  return /^[1-9]\d{0,19}$/.test(text) ? text : null;
};

function privateApiHost(host: string): boolean {
  if (host === 'host.docker.internal' || host === '[::1]' || /^[a-z][a-z0-9-]*$/.test(host)) return true;
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function origin(value: string | undefined): URL {
  const url = new URL(value ?? '');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('invalid_headscale_config');
  return url;
}

export function engineHeadscaleConfig(): EngineHeadscaleConfig | null {
  const login = process.env.HUB_HEADSCALE_LOGIN_URL;
  const api = process.env.HUB_HEADSCALE_API_URL;
  const tokenFile = process.env.HUB_HEADSCALE_TOKEN_FILE;
  const userId = id(process.env.HUB_HEADSCALE_USER_ID);
  const tag = process.env.HUB_HEADSCALE_TAG;
  if (!login && !api && !tokenFile && !process.env.HUB_HEADSCALE_USER_ID && !tag) return null;
  const publicUrl = origin(login), apiUrl = origin(api);
  if (publicUrl.protocol !== 'https:' || !/^https:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::\d+)?$/.test(publicUrl.origin)
    || !['http:', 'https:'].includes(apiUrl.protocol) || !privateApiHost(apiUrl.hostname)
    || !tokenFile || !userId || !tag || !/^tag:[a-z][a-z0-9-]{0,62}$/.test(tag)) {
    throw new Error('invalid_headscale_config');
  }
  return { loginUrl: publicUrl.origin, apiOrigin: apiUrl.origin, tokenFile, userId, tag };
}

async function request(config: EngineHeadscaleConfig, path: string, method: string, payload?: object, allowMissing = false): Promise<unknown> {
  const token = readFileSync(config.tokenFile, 'utf8').trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(token)) throw new Error('invalid_headscale_config');
  const response = await fetch(config.apiOrigin + path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined, redirect: 'error', signal: AbortSignal.timeout(5_000),
  });
  if ((allowMissing && response.status === 404) || response.status === 204) return null;
  if (!response.ok) throw new Error('headscale_unavailable');
  return response.json();
}

/**
 * Mints a single-use tagged PreAuthKey (spec 63: tailnet admission). The tag
 * comes from the enrollment row, never from the device: engine enrollments
 * carry the deployment's HUB_HEADSCALE_TAG, fleet enrollments carry the
 * immutable per-owner tag derived from the owner key id.
 */
export async function issueAdmissionKey(config: EngineHeadscaleConfig, expiration: number, tag: string): Promise<{ id: string; key: string }> {
  if (tag !== config.tag && !/^tag:fleet-[a-f0-9]{16}$/.test(tag)) throw new Error('invalid_admission_tag');
  const result = await request(config, '/api/v1/preauthkey', 'POST', {
    user: config.userId, reusable: false, ephemeral: false, expiration: new Date(expiration).toISOString(), aclTags: [tag],
  }) as { preAuthKey?: { id?: unknown; key?: unknown } } | null;
  const keyId = id(result?.preAuthKey?.id);
  const key = result?.preAuthKey?.key;
  if (!keyId || typeof key !== 'string' || !/^[A-Za-z0-9_-]{24,256}$/.test(key)) throw new Error('headscale_invalid_response');
  return { id: keyId, key };
}

async function nodesForKey(config: EngineHeadscaleConfig, keyId: string, tag = config.tag): Promise<Array<{ id: string; addresses: string[] }>> {
  const result = await request(config, '/api/v1/node', 'GET') as { nodes?: Array<{
    id?: unknown; tags?: unknown; ipAddresses?: unknown; preAuthKey?: { id?: unknown };
  }> } | null;
  // A proto-JSON gateway may omit empty repeated fields.
  if (!result || typeof result !== 'object' || (result.nodes !== undefined && !Array.isArray(result.nodes))) {
    throw new Error('headscale_invalid_response');
  }
  return (result.nodes ?? []).flatMap(node => {
    const nodeId = id(node.id);
    if (id(node.preAuthKey?.id) !== keyId) return [];
    if (!nodeId || !Array.isArray(node.tags) || !node.tags.includes(tag) || !Array.isArray(node.ipAddresses)) {
      throw new Error('headscale_invalid_response');
    }
    return [{ id: nodeId, addresses: node.ipAddresses.filter((address): address is string => typeof address === 'string') }];
  });
}

export async function admissionKeyNodeAddresses(config: EngineHeadscaleConfig, keyId: string, tag = config.tag): Promise<string[] | null> {
  const nodes = await nodesForKey(config, keyId, tag);
  if (nodes.length > 1) throw new Error('headscale_admission_has_multiple_nodes');
  return nodes[0]?.addresses ?? null;
}

export async function admissionKeyOwnsAddress(config: EngineHeadscaleConfig, keyId: string, address: string, tag = config.tag): Promise<boolean> {
  return (await admissionKeyNodeAddresses(config, keyId, tag))?.includes(address) ?? false;
}

/**
 * Spec 63 step 5 for fleet devices: the Hub verifies a Headscale node
 * carrying the enrollment's tag owns the claimed address before consuming
 * the token. The tag, not the key id, is the isolation decision — a node of
 * this owner's tag that joined with an earlier admission of the same key is
 * still this owner's device.
 */
export async function tagOwnsAddress(config: EngineHeadscaleConfig, tag: string, address: string): Promise<boolean> {
  if (!/^tag:[a-z][a-z0-9-]{0,62}$/.test(tag) && !/^tag:fleet-[a-f0-9]{16}$/.test(tag)) throw new Error('invalid_admission_tag');
  const result = await request(config, '/api/v1/node', 'GET') as { nodes?: Array<{
    tags?: unknown; ipAddresses?: unknown;
  }> } | null;
  if (!result || typeof result !== 'object' || (result.nodes !== undefined && !Array.isArray(result.nodes))) {
    throw new Error('headscale_invalid_response');
  }
  return (result.nodes ?? []).some(node => Array.isArray(node.tags) && node.tags.includes(tag)
    && Array.isArray(node.ipAddresses) && node.ipAddresses.includes(address));
}

export async function expireAdmissionKey(config: EngineHeadscaleConfig, keyId: string): Promise<void> {
  await request(config, '/api/v1/preauthkey/expire', 'POST', { id: keyId }, true);
}

/**
 * Unenroll a device that may still be ONLINE (spec 63): expiring the key and
 * deleting the node in the same breath would cut the tailnet out from under
 * the very connection the Hub uses to deliver the authoritative 401 — a
 * blinded device never writes its retirement receipt. Expire the admission
 * now, and delete the node only after a grace period, by which time the
 * closed device connection can authenticate against the retired row.
 * Durable cleanup survives restarts and temporary Headscale failures.
 */
/** Grace window before an unenrolled device's node is swept (env-tunable). */
export function nodeRetirementGraceMs(): number {
  const raw = process.env.HUB_TAILNET_NODE_GRACE_MS;
  if (raw === undefined || raw === '') return 30_000;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 15 * 60_000) throw new Error('invalid_node_retirement_grace');
  return value;
}

export async function retireDeviceNode(config: EngineHeadscaleConfig, keyId: string, tag = config.tag): Promise<void> {
  const graceMs = nodeRetirementGraceMs();
  // If expiry fails, the caller still owns the admission record. Otherwise
  // store the cleanup before the caller removes its own key reference.
  await expireAdmissionKey(config, keyId);
  getDb().prepare(`INSERT INTO tailnet_node_retirements (key_id, tag, not_before)
    VALUES (?, ?, ?) ON CONFLICT (key_id) DO NOTHING`).run(keyId, tag, Date.now() + graceMs);
}

export const DEVICE_ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000;

// Transfer ownership to the durable queue before clearing the admissions.
function queueExpiredAdmissions(config: EngineHeadscaleConfig): void {
  const db = getDb(), now = Date.now(), cutoff = now - DEVICE_ENROLLMENT_TTL_MS;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const table of ['fleet_enrollments', 'engine_enrollments']) {
      const fleet = table === 'fleet_enrollments';
      const tag = fleet ? 'tag' : '?';
      const extra = fleet ? ', staged_token_hash = NULL' : ', tailnet_recovering = NULL';
      const args = fleet ? [now, cutoff] : [config.tag, now, cutoff];
      const expired = 'used_at IS NULL AND revoked_at IS NULL AND tailnet_key_id IS NOT NULL AND created_at <= ?';
      db.prepare(`INSERT INTO tailnet_node_retirements (key_id, tag, not_before)
        SELECT tailnet_key_id, ${tag}, ? FROM ${table} WHERE ${expired}
        ON CONFLICT (key_id) DO NOTHING`).run(...args);
      db.prepare(`UPDATE ${table} SET revoked_at = ?, tailnet_key_id = NULL,
        tailnet_key_box = NULL, tailnet_key_expires_at = NULL${extra} WHERE ${expired}`).run(now, cutoff);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

let retirementSweep: Promise<void> | undefined;
export function sweepTailnetNodeRetirements(config: EngineHeadscaleConfig): Promise<void> {
  return retirementSweep ??= (async () => {
    queueExpiredAdmissions(config);
    const db = getDb();
    const rows = db.prepare(`SELECT key_id, tag FROM tailnet_node_retirements
      WHERE not_before <= ? ORDER BY not_before LIMIT 16`).all(Date.now()) as Array<{ key_id: string; tag: string }>;
    for (const { key_id: keyId, tag } of rows) {
      try {
        // Both enqueuers land here: retireDeviceNode already expired the key
        // (engine grace path), while an API-key deletion enqueues a live
        // admission. Expiring again is idempotent; delete-and-read-back is the
        // point.
        await revokeAdmissionKey(config, keyId, tag);
        db.prepare('DELETE FROM tailnet_node_retirements WHERE key_id = ?').run(keyId);
        continue;
      } catch { /* Headscale or the device may not be ready for cleanup yet. */ }
      // A failing record must not block the next batch of due entries.
      db.prepare('UPDATE tailnet_node_retirements SET not_before = ? WHERE key_id = ?').run(Date.now() + 30_000, keyId);
    }
  })().finally(() => { retirementSweep = undefined; });
}

export function startTailnetNodeRetirementWorker(): void {
  const config = engineHeadscaleConfig();
  if (!config) return;
  const sweep = () => { void sweepTailnetNodeRetirements(config).catch(() => undefined); };
  sweep();
  setInterval(sweep, 5_000).unref();
}

export async function drainNodeRetirementsForTests(): Promise<void> {
  const config = engineHeadscaleConfig();
  if (config) await sweepTailnetNodeRetirements(config);
}

/** SetPolicy: replaces the whole ACL document with Hub-rendered policy (spec 63). */
export async function uploadAclPolicy(config: EngineHeadscaleConfig, policyJson: string): Promise<void> {
  await request(config, '/api/v1/policy', 'PUT', { policy: policyJson });
}

export async function readAclPolicy(config: EngineHeadscaleConfig): Promise<string> {
  const result = await request(config, '/api/v1/policy', 'GET') as { policy?: unknown } | null;
  if (typeof result?.policy !== 'string') throw new Error('headscale_invalid_policy_response');
  return result.policy;
}

export async function revokeAdmissionKey(config: EngineHeadscaleConfig, keyId: string, tag = config.tag): Promise<void> {
  if (!id(keyId)) throw new Error('headscale_invalid_key_id');
  await expireAdmissionKey(config, keyId);
  for (const node of await nodesForKey(config, keyId, tag)) await request(config, `/api/v1/node/${node.id}`, 'DELETE', undefined, true);
  if ((await nodesForKey(config, keyId, tag)).length !== 0) throw new Error('headscale_node_removal_unconfirmed');
}
