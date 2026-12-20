import { readFileSync } from 'node:fs';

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

export async function issueAdmissionKey(config: EngineHeadscaleConfig, expiration: number): Promise<{ id: string; key: string }> {
  const result = await request(config, '/api/v1/preauthkey', 'POST', {
    user: config.userId, reusable: false, ephemeral: false, expiration: new Date(expiration).toISOString(), aclTags: [config.tag],
  }) as { preAuthKey?: { id?: unknown; key?: unknown } } | null;
  const keyId = id(result?.preAuthKey?.id);
  const key = result?.preAuthKey?.key;
  if (!keyId || typeof key !== 'string' || !/^[A-Za-z0-9_-]{24,256}$/.test(key)) throw new Error('headscale_invalid_response');
  return { id: keyId, key };
}

async function nodesForKey(config: EngineHeadscaleConfig, keyId: string): Promise<Array<{ id: string; addresses: string[] }>> {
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
    if (!nodeId || !Array.isArray(node.tags) || !node.tags.includes(config.tag) || !Array.isArray(node.ipAddresses)) {
      throw new Error('headscale_invalid_response');
    }
    return [{ id: nodeId, addresses: node.ipAddresses.filter((address): address is string => typeof address === 'string') }];
  });
}

export async function engineKeyNodeAddresses(config: EngineHeadscaleConfig, keyId: string): Promise<string[] | null> {
  const nodes = await nodesForKey(config, keyId);
  if (nodes.length > 1) throw new Error('headscale_admission_has_multiple_nodes');
  return nodes[0]?.addresses ?? null;
}

export async function engineKeyOwnsAddress(config: EngineHeadscaleConfig, keyId: string, address: string): Promise<boolean> {
  return (await engineKeyNodeAddresses(config, keyId))?.includes(address) ?? false;
}

export async function expireAdmissionKey(config: EngineHeadscaleConfig, keyId: string): Promise<void> {
  await request(config, '/api/v1/preauthkey/expire', 'POST', { id: keyId }, true);
}

/** SetPolicy: replaces the whole ACL document with Hub-rendered policy (spec 63). */
export async function uploadAclPolicy(config: EngineHeadscaleConfig, policyJson: string): Promise<void> {
  await request(config, '/api/v1/policy', 'PUT', { policy: policyJson });
}

export async function revokeAdmissionKey(config: EngineHeadscaleConfig, keyId: string): Promise<void> {
  if (!id(keyId)) throw new Error('headscale_invalid_key_id');
  await expireAdmissionKey(config, keyId);
  for (const node of await nodesForKey(config, keyId)) await request(config, `/api/v1/node/${node.id}`, 'DELETE', undefined, true);
}
