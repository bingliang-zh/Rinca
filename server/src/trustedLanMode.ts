import * as crypto from 'node:crypto';
import { getDb } from './db';
import {
  API_KEY_CAPABILITIES,
  TRUSTED_LAN_API_KEY_ID,
  type ApiKey,
  type CapabilitySwitches,
} from './auth';
import { getActiveProviders } from './providers';
import { EXTRA_PROVIDERS } from './providerTypes';
import type { ExtraProviderSwitches } from './auth';

/** Explicit opt-in mode for a private, access-controlled LAN deployment. */
export function isTrustedLanMode(): boolean {
  return process.env.TRUSTED_LAN_MODE === '1';
}

/**
 * The pi bridge registers credential-free upstreams under this fixed
 * placeholder (deploy/pi-agent/src/piAdapter.ts CREDENTIAL_FREE_API_KEY), and
 * pi-ai's OpenAI client unconditionally sends it as `Authorization: Bearer`.
 * In trusted-LAN mode that exact bearer means "no credential" and maps to the
 * trusted-LAN owner instead of failing key verification.
 */
export const CREDENTIAL_FREE_BEARER_PLACEHOLDER = 'unused';

let ensuredDb: unknown;

function ensureTrustedLanOwner(): void {
  const db = getDb();
  if (ensuredDb === db) return;
  const unusableHash = crypto.randomBytes(32).toString('hex');
  db.prepare(`
    INSERT INTO api_keys
      (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
    VALUES (?, 'Trusted LAN (internal)', ?, 'lan', ?, NULL, 1)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      key_hash = excluded.key_hash,
      key_prefix = excluded.key_prefix,
      enabled = 1
  `).run(
    TRUSTED_LAN_API_KEY_ID,
    unusableHash,
    Date.now(),
  );
  const insertProvider = db.prepare(`
    INSERT OR IGNORE INTO api_key_providers (api_key_id, provider_id, enabled)
    VALUES (?, ?, 1)
  `);
  for (const provider of getActiveProviders()) insertProvider.run(TRUSTED_LAN_API_KEY_ID, provider);
  const insertCapability = db.prepare(`
    INSERT INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(api_key_id, capability) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at
  `);
  for (const capability of API_KEY_CAPABILITIES) {
    insertCapability.run(TRUSTED_LAN_API_KEY_ID, capability, Date.now());
  }
  ensuredDb = db;
}

export function trustedLanApiKey(): ApiKey {
  ensureTrustedLanOwner();
  return {
    id: TRUSTED_LAN_API_KEY_ID,
    name: 'Trusted LAN',
    keyHash: '',
    keyPrefix: 'lan',
    createdAt: 0,
    lastUsedAt: null,
    enabled: true,
    providers: Object.fromEntries(getActiveProviders().map((provider) => [provider, true])),
    extraProviders: Object.fromEntries(EXTRA_PROVIDERS.map((provider) => [provider, true])) as ExtraProviderSwitches,
    capabilities: Object.fromEntries(
      API_KEY_CAPABILITIES.map((capability) => [capability, true]),
    ) as CapabilitySwitches,
  };
}
