import * as crypto from 'crypto';
import { timingSafeEqualHex } from './security';
import { getDb } from './db';
import { deleteClientHistoryForKey } from './historyStore';
import { configuredProviderSwitches, getActiveProviders, isProvider, type Provider } from './providers';
import { EXTRA_PROVIDERS, type ExtraProvider } from './providerTypes';

// ─── Pricing table (USD per million tokens) ─────────────────────────────────
// Every billed model id needs its own exact row; lookups never fall back to
// a family prefix, so a deployment variant that differs in price (e.g.
// qwen3.8-27b vs qwen3.8-flash-next) can never inherit another model's rate.
export interface RateSet {
  input: number;        // base input $/MTok
  output: number;       // output $/MTok
  cacheRead: number;    // cache hit $/MTok
  cacheWrite: number;   // cache write (5-min) $/MTok
}

export interface ModelPricing extends RateSet {
  longContext?: {
    inputTokensThreshold: number;
    inputMultiplier: number;
    outputMultiplier: number;
  };
}

// Rates verified 2026-12-18. OpenAI/Microsoft/xAI rows follow the GitHub
// Copilot per-token pricing reference (the served copilot/openai-codex
// channel): https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
// `longContext` is the provider's long-context tier above the threshold; the
// Copilot thresholds are 200K (GPT-5.6 Luna, Grok 4.7) or 272K (the rest).
// Self-host and DeepSeek rows cite the OpenRouter listings named in the
// comment above each row.
export const MODEL_PRICING: Record<string, ModelPricing> = {
  // GitHub Copilot OpenAI table (2026-12-18).
  'gpt-5.3-codex':      { input: 1.75, output: 14.00, cacheRead: 0.175, cacheWrite: 0 },
  'gpt-5.4-nano':       { input: 0.20, output: 1.25,  cacheRead: 0.02,  cacheWrite: 0 },
  'gpt-5.6-luna':       {
    input: 0.20, output: 1.20, cacheRead: 0.02, cacheWrite: 0.25,
    longContext: { inputTokensThreshold: 200_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-5.6-sol':        {
    input: 4, output: 20, cacheRead: 0.40, cacheWrite: 5,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  // Sol (Fast) preview: the Copilot table has no row yet; Vercel AI Gateway
  // lists 2x Sol: https://vercel.com/ai-gateway/models/openai/gpt-5.6-sol-fast
  'gpt-5.6-sol-fast':   {
    input: 10, output: 60, cacheRead: 1, cacheWrite: 12.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6-luna':         {
    input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6-sol':          {
    input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6-astra':        {
    input: 10, output: 50, cacheRead: 1, cacheWrite: 12.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.1-sol':        {
    input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.1-terra':      {
    input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.2-sol':        {
    input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.2-astra':      {
    input: 8, output: 40, cacheRead: 0.40, cacheWrite: 10,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.3-astra':      {
    input: 8, output: 40, cacheRead: 0.40, cacheWrite: 10,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  // GitHub Copilot Microsoft table (2026-12-18). The MAI Code 2 rows are
  // promotional until 2027-05-17, then 1.00/0.05/5.00 and 0.10/0.01/0.50.
  'mai-code-1.1-flash': { input: 0.20, output: 1.20, cacheRead: 0.02,  cacheWrite: 0 },
  'mai-code-2':         { input: 0.50, output: 2.50, cacheRead: 0.025, cacheWrite: 0 },
  'mai-code-2-flash':   { input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0 },
  // GitHub Copilot xAI table (2026-12-18), matching xAI's own rates.
  'grok-4.7':           {
    input: 2, output: 6, cacheRead: 0.50, cacheWrite: 0,
    longContext: { inputTokensThreshold: 200_000, inputMultiplier: 2, outputMultiplier: 2 },
  },
  // Historical hub models (verified 2026-12-18 against the 365-day prod
  // usage list): no longer served by /api/v1/models, but their logged
  // requests still bill from their own exact rows — estimates are derived
  // at query time, so a missing row here silently zeroes real history.
  // Retired from the public catalog; see PUBLIC_CATALOG_EXCLUDED.
  // GitHub Copilot OpenAI table for the retired GPT-5.4/5.5/5.6-terra
  // ids (no cache-write line: pre-GPT-6 surfaces billed none).
  'gpt-5.4':            { input: 2.50, output: 15.00, cacheRead: 0.25,  cacheWrite: 0 },
  'gpt-5.4-mini':       { input: 0.75, output: 4.50,  cacheRead: 0.075, cacheWrite: 0 },
  'gpt-5.5':            { input: 5.00, output: 30.00, cacheRead: 0.50,  cacheWrite: 0 },
  'gpt-5.6-terra':      {
    input: 2, output: 12, cacheRead: 0.20, cacheWrite: 2.50,
    longContext: { inputTokensThreshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  // GitHub Copilot Google table (2026-12-18): Gemini rows have no cache-write line.
  'gemini-4-neon':      { input: 3.00, output: 15.00, cacheRead: 0.15, cacheWrite: 0 },
  // Retired self-host deployment ids, each citing its own OpenRouter
  // listing: qwen/qwen3.8-27b (0.04/1.35), DeepSeek V4.1 Flash 1017 and the
  // 0731 v4-flash build. The qwen3.6 deployments were intentionally free.
  'qwen3.8-27b-fp8':    { input: 0.04, output: 1.35, cacheRead: 0.018, cacheWrite: 0 },
  'qwen3.8-27b-nvfp4':  { input: 0.04, output: 1.35, cacheRead: 0.018, cacheWrite: 0 },
  'qwen3.6-27b-fp8':    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  'qwen3.6-27b-fp8-mtp': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  'qwen3.6-27b-nvfp4':  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  'DeepSeek-V4.1-Flash-1017': { input: 0.10, output: 0.40, cacheRead: 0.002, cacheWrite: 0 },
  'deepseek-v4-flash-0731':   { input: 0.06, output: 0.18, cacheRead: 0.015, cacheWrite: 0 },
  // Self-hosted deployment ids. Each served deployment id bills on its own
  // row (no family fallback): qwen3.8-flash-next cites OpenRouter's
  // qwen/qwen3.8-flash and GLM-5.3-Flash-EXL3 cites z-ai/glm-5.3-flash
  // (verified 2026-12-18, https://openrouter.ai/models).
  'qwen3.8-flash-next': { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.20 },
  'GLM-5.3-Flash-EXL3': { input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0 },
  // The served 1214 dual-Spark build bills on the 1017 deployment row's
  // listing (same model family and rates).
  'DeepSeek-V4.1-Flash-1214': { input: 0.10, output: 0.40, cacheRead: 0.002, cacheWrite: 0 },
  // DeepSeek rows match DEEPSEEK_OFFICIAL_PRICING so the same model bills the
  // same on the deepseek provider and as a self-host deployment
  // (OpenRouter deepseek/deepseek-flash-latest and deepseek/deepseek-v4-pro,
  // flat rates, verified 2026-12-18).
  'deepseek-flash':     { input: 0.034, output: 0.46,  cacheRead: 0.009, cacheWrite: 0 },
  'deepseek-v4-pro':    { input: 0.8882, output: 1.5082, cacheRead: 0.20, cacheWrite: 0 },
};

// Official DeepSeek API rates are the same table the self-host rows use;
// kept as its own map so the deepseek provider path stays an exact-match
// lookup that never falls back to MODEL_PRICING.
export const DEEPSEEK_OFFICIAL_PRICING: Record<string, ModelPricing> = {
  'deepseek-flash':  MODEL_PRICING['deepseek-flash'],
  'deepseek-v4-pro': MODEL_PRICING['deepseek-v4-pro'],
};

// Current official API rates are separate from the legacy self-host model table.
// Source: https://api-docs.deepseek.com/quick_start/pricing/ (2026-10-28).
export interface AzureImageTokenRates {
  inputText: number | null;
  cachedInputText: number | null;
  inputImage: number | null;
  cachedInputImage: number | null;
  outputText: number | null;
  outputImage: number | null;
}

// Azure Global standard-tier rates in USD per 1M tokens, verified
// 2026-09-30 at https://azure.microsoft.com/en-us/pricing/details/cognitive-services/openai-service/.
export const AZURE_IMAGE_TOKEN_PRICING: Record<string, AzureImageTokenRates> = {
  'gpt-image-2':      { inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: null, outputImage: 30 },
  'gpt-image-1.5':    { inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: 10, outputImage: 32 },
};

export const GPT_IMAGE_PRICING_MODE = 'azure_token_usage';

function isImageModel(model: string): boolean {
  return model.startsWith('gpt-image');
}

/** Exact-match lookup only: an unknown model id is unpriced, never a family. */
export function getPricing(model: string, provider?: string | null): ModelPricing | null {
  if (provider === 'deepseek') return Object.hasOwn(DEEPSEEK_OFFICIAL_PRICING, model) ? DEEPSEEK_OFFICIAL_PRICING[model] : null;
  if (Object.hasOwn(MODEL_PRICING, model)) return MODEL_PRICING[model];
  return null;
}

export function calcCost(
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  metadata?: Record<string, unknown> | null,
  // Time the request consumed the tokens. All rows are flat today; kept so a
  // future time-based billing period evaluates per historical request.
  atTimeMs: number = Date.now(),
  provider?: string | null,
): number {
  // Every current row is flat; the timestamp only matters once a row gains
  // time-based rates. Referenced to keep the positional signature stable.
  void atTimeMs;
  if (isImageModel(model)) {
    const hasPricingMode = metadata !== null
      && metadata !== undefined
      && Object.prototype.hasOwnProperty.call(metadata, 'image_pricing_mode');
    if (hasPricingMode) {
      if (metadata!.image_pricing_mode !== GPT_IMAGE_PRICING_MODE) return 0;
      const rates = AZURE_IMAGE_TOKEN_PRICING[model];
      if (!rates) return 0;

      const usage = metadata!.usage;
      if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return 0;
      const usageRecord = usage as Record<string, unknown>;
      const inputDetails = usageRecord.input_tokens_details;
      const outputDetails = usageRecord.output_tokens_details;
      if (!inputDetails || typeof inputDetails !== 'object' || Array.isArray(inputDetails)
        || !outputDetails || typeof outputDetails !== 'object' || Array.isArray(outputDetails)) return 0;
      const input = inputDetails as Record<string, unknown>;
      const outputUsage = outputDetails as Record<string, unknown>;
      const inputText = input.text_tokens;
      const inputImage = input.image_tokens;
      const outputText = outputUsage.text_tokens;
      const outputImage = outputUsage.image_tokens;
      const isTokenCount = (value: unknown): value is number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
      if (!isTokenCount(inputText) || !isTokenCount(inputImage)
        || !isTokenCount(outputText) || !isTokenCount(outputImage)) return 0;

      return (
        inputText * (rates.inputText ?? 0)
        + inputImage * (rates.inputImage ?? 0)
        + outputText * (rates.outputText ?? 0)
        + outputImage * (rates.outputImage ?? 0)
      ) / 1_000_000;
    }
    // Historical rows without complete token usage retain their image count
    // but have no verifiable Azure token rate or usage breakdown.
    return 0;
  }
  const p = getPricing(model, provider);
  if (!p) return 0;
  const r = p;
  const longContext = p.longContext
    && input + cacheRead + cacheWrite > p.longContext.inputTokensThreshold
    ? p.longContext
    : null;
  return (
    input * r.input * (longContext?.inputMultiplier ?? 1)
    + cacheRead * r.cacheRead * (longContext?.inputMultiplier ?? 1)
    + cacheWrite * r.cacheWrite * (longContext?.inputMultiplier ?? 1)
    + output * r.output * (longContext?.outputMultiplier ?? 1)
  ) / 1_000_000;
}

export type ProviderSwitches = Partial<Record<Provider, boolean>>;
export type ExtraProviderSwitches = Record<ExtraProvider, boolean>;
const keyChangeListeners = new Map<string, Set<() => void>>();

export function onApiKeyChange(id: string, listener: () => void): () => void {
  const listeners = keyChangeListeners.get(id) ?? new Set<() => void>();
  listeners.add(listener);
  keyChangeListeners.set(id, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && keyChangeListeners.get(id) === listeners) keyChangeListeners.delete(id);
  };
}

function notifyApiKeyChange(id: string): void {
  for (const listener of keyChangeListeners.get(id) ?? []) listener();
}

/** Internal owner for explicit trusted-LAN requests; never expose as a key. */
export const TRUSTED_LAN_API_KEY_ID = '__ai_proxy_hub_trusted_lan__';

export const API_KEY_CAPABILITIES = ['comfyui.plugins.manage', 'comfyui.models.manage'] as const;
export type ApiKeyCapability = typeof API_KEY_CAPABILITIES[number];
export type CapabilitySwitches = Record<ApiKeyCapability, boolean>;

export interface ApiKey {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  enabled: boolean;
  providers: ProviderSwitches;
  extraProviders: ExtraProviderSwitches;
  capabilities: CapabilitySwitches;
}

export type ApiKeyPublic = Omit<ApiKey, 'keyHash'>;

export type VerifyKeyResult =
  | { ok: true; key: ApiKey }
  | { ok: false; reason: 'invalid' | 'key_disabled' };

function providerSwitchesForKey(id: string): ProviderSwitches {
  const rows = getDb().prepare(`
    SELECT provider_id AS providerId, enabled
    FROM api_key_providers
    WHERE api_key_id = ?
  `).all(id) as Array<{ providerId: string; enabled: number }>;

  const byProvider = new Map(rows.map((r) => [r.providerId, !!r.enabled]));
  const switches: ProviderSwitches = {};
  for (const provider of getActiveProviders()) {
    switches[provider] = byProvider.get(provider) ?? true;
  }
  return switches;
}

function capabilitySwitchesForKey(id: string): CapabilitySwitches {
  const rows = getDb().prepare(`
    SELECT capability, enabled
    FROM api_key_capabilities
    WHERE api_key_id = ?
  `).all(id) as Array<{ capability: string; enabled: number }>;
  const byCapability = new Map(rows.map((row) => [row.capability, !!row.enabled]));
  return Object.fromEntries(
    API_KEY_CAPABILITIES.map((capability) => [capability, byCapability.get(capability) ?? false]),
  ) as CapabilitySwitches;
}

function extraProviderSwitchesForKey(id: string): ExtraProviderSwitches {
  const rows = getDb().prepare(`
    SELECT provider_id AS providerId, enabled FROM api_key_extra_providers WHERE api_key_id = ?
  `).all(id) as Array<{ providerId: string; enabled: number }>;
  const byProvider = new Map(rows.map((row) => [row.providerId, !!row.enabled]));
  return Object.fromEntries(EXTRA_PROVIDERS.map((provider) => [provider, byProvider.get(provider) ?? true])) as ExtraProviderSwitches;
}

function rowToKey(row: any): ApiKey {
  return {
    id: String(row.id),
    name: String(row.name),
    keyHash: String(row.key_hash),
    keyPrefix: String(row.key_prefix),
    createdAt: Number(row.created_at),
    lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : null,
    enabled: !!row.enabled,
    providers: providerSwitchesForKey(String(row.id)),
    extraProviders: extraProviderSwitchesForKey(String(row.id)),
    capabilities: capabilitySwitchesForKey(String(row.id)),
  };
}

function insertConfiguredProviderRows(apiKeyId: string): void {
  const stmt = getDb().prepare(`
    INSERT OR IGNORE INTO api_key_providers (api_key_id, provider_id, enabled)
    VALUES (?, ?, 1)
  `);
  for (const provider of configuredProviderSwitches()) {
    stmt.run(apiKeyId, provider);
  }
}

function insertDefaultCapabilityRows(apiKeyId: string): void {
  const stmt = getDb().prepare(`
    INSERT OR IGNORE INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
    VALUES (?, ?, ?, ?)
  `);
  const now = Date.now();
  for (const capability of API_KEY_CAPABILITIES) {
    // Model storage is a shared, recoverable asset store. The product policy
    // allows every trusted Hub user to manage those files; plugin mutations
    // remain opt-in because they execute code and restart the runtime.
    stmt.run(apiKeyId, capability, capability === 'comfyui.models.manage' ? 1 : 0, now);
  }
}

export function createKey(name: string): { key: string; id: string; name: string; keyPrefix: string; createdAt: number } {
  const raw = 'cpx_' + crypto.randomBytes(32).toString('hex');
  const id = crypto.randomUUID();
  const keyHash = crypto.createHash('sha256').update(raw).digest('hex');
  const keyPrefix = raw.slice(0, 8);
  const createdAt = Date.now();

  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO api_keys
        (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
      VALUES (?, ?, ?, ?, ?, NULL, 1)
    `).run(id, name, keyHash, keyPrefix, createdAt);
    insertConfiguredProviderRows(id);
    insertDefaultCapabilityRows(id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { key: raw, id, name, keyPrefix, createdAt };
}

export function deleteKey(id: string): void {
  if (id === TRUSTED_LAN_API_KEY_ID) return;
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    // Keep the exact admissions for durable cleanup, including joined but
    // unredeemed enrollments. Commit the queue and the local cascade together.
    db.prepare(`INSERT INTO tailnet_node_retirements (key_id, tag, not_before)
      SELECT tailnet_key_id, tag, ? FROM fleet_enrollments
      WHERE api_key_id = ? AND tailnet_key_id IS NOT NULL
      ON CONFLICT (key_id) DO UPDATE SET not_before = MIN(not_before, excluded.not_before)`).run(Date.now(), id);
    db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    deleteClientHistoryForKey(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  notifyApiKeyChange(id);
  // Their fleet tag leaves the rendered tailnet policy with the last row.
  void import('./tailnetPolicySync').then(sync => sync.syncTailnetPolicyAfterChange()).catch(() => undefined);
}

export function updateKey(
  id: string,
  patch: {
    name?: string;
    enabled?: boolean;
    lastUsedAt?: number;
    providers?: Record<string, boolean>;
    extraProviders?: Record<string, boolean>;
    capabilities?: Record<string, boolean>;
  },
): void {
  if (id === TRUSTED_LAN_API_KEY_ID) return;
  const providerPatch = patch.providers ?? {};
  for (const provider of Object.keys(providerPatch)) {
    if (!isProvider(provider)) throw new Error(`unknown provider: ${provider}`);
  }
  const capabilityPatch = patch.capabilities ?? {};
  const extraProviderPatch = patch.extraProviders ?? {};
  for (const provider of Object.keys(extraProviderPatch)) {
    if (!(EXTRA_PROVIDERS as readonly string[]).includes(provider)) throw new Error(`unknown extra provider: ${provider}`);
    if (typeof extraProviderPatch[provider] !== 'boolean') throw new Error(`extra provider ${provider} must be a boolean`);
  }
  for (const capability of Object.keys(capabilityPatch)) {
    if (!(API_KEY_CAPABILITIES as readonly string[]).includes(capability)) {
      throw new Error(`unknown capability: ${capability}`);
    }
  }

  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare(`SELECT id FROM api_keys WHERE id = ?`).get(id);
    if (!existing) {
      db.exec('COMMIT');
      return;
    }
    if (patch.name !== undefined) {
      db.prepare(`UPDATE api_keys SET name = ? WHERE id = ?`).run(patch.name, id);
    }
    if (patch.enabled !== undefined) {
      db.prepare(`UPDATE api_keys SET enabled = ? WHERE id = ?`).run(patch.enabled ? 1 : 0, id);
    }
    if (patch.lastUsedAt !== undefined) {
      db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).run(patch.lastUsedAt, id);
    }
    const upsertProvider = db.prepare(`
      INSERT INTO api_key_providers (api_key_id, provider_id, enabled)
      VALUES (?, ?, ?)
      ON CONFLICT(api_key_id, provider_id) DO UPDATE SET enabled = excluded.enabled
    `);
    const upsertExtraProvider = db.prepare(`
      INSERT INTO api_key_extra_providers (api_key_id, provider_id, enabled)
      VALUES (?, ?, ?)
      ON CONFLICT(api_key_id, provider_id) DO UPDATE SET enabled = excluded.enabled
    `);
    for (const [provider, enabled] of Object.entries(extraProviderPatch)) {
      upsertExtraProvider.run(id, provider, enabled ? 1 : 0);
    }
    for (const [provider, enabled] of Object.entries(providerPatch)) {
      upsertProvider.run(id, provider, enabled ? 1 : 0);
    }
    const upsertCapability = db.prepare(`
      INSERT INTO api_key_capabilities (api_key_id, capability, enabled, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(api_key_id, capability) DO UPDATE SET
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `);
    for (const [capability, enabled] of Object.entries(capabilityPatch)) {
      upsertCapability.run(id, capability, enabled ? 1 : 0, Date.now());
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (patch.enabled !== undefined || Object.keys(extraProviderPatch).length > 0) notifyApiKeyChange(id);
}

export function verifyKeyDetailed(rawKey: string): VerifyKeyResult {
  const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
  const keys = getDb().prepare(`
    SELECT id, name, key_hash, key_prefix, created_at, last_used_at, enabled
    FROM api_keys
    WHERE id NOT LIKE '__ai_proxy_hub_%'
  `).all() as any[];
  // Constant-time scan: compare against every key to avoid leaking which
  // slot (if any) matched via timing. Enabled status is not secret, so it is
  // returned after a hash match to let API middleware choose 401 vs 403.
  let found: ApiKey | null = null;
  for (const k of keys) {
    if (timingSafeEqualHex(k.key_hash, hash)) {
      found = rowToKey(k);
    }
  }
  if (!found) return { ok: false, reason: 'invalid' };
  if (!found.enabled) return { ok: false, reason: 'key_disabled' };
  return { ok: true, key: found };
}

export function verifyKey(rawKey: string): ApiKey | null {
  const result = verifyKeyDetailed(rawKey);
  return result.ok ? result.key : null;
}

/** Internal capability revalidation; never returns a raw API key. */
export function getApiKeyById(id: string): ApiKey | null {
  const row = getDb().prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  return row ? rowToKey(row) : null;
}

export function canUseExtraProvider(key: ApiKey, provider: ExtraProvider): boolean {
  return key.enabled && key.extraProviders[provider] !== false;
}

export function isProviderEnabledForKey(apiKeyId: string, provider: Provider): boolean {
  const row = getDb().prepare(`
    SELECT enabled
    FROM api_key_providers
    WHERE api_key_id = ? AND provider_id = ?
  `).get(apiKeyId, provider) as { enabled: number } | undefined;
  return row ? !!row.enabled : true;
}

export function listKeys(): ApiKeyPublic[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, name, key_hash, key_prefix, created_at, last_used_at, enabled
    FROM api_keys
    WHERE id NOT LIKE '__ai_proxy_hub_%'
    ORDER BY created_at DESC
  `).all() as any[];
  if (rows.length === 0) return [];

  const activeProviders = getActiveProviders();
  const providersByKey = new Map<string, Map<string, boolean>>();
  for (const r of db.prepare(`
    SELECT api_key_id AS apiKeyId, provider_id AS providerId, enabled
    FROM api_key_providers
  `).all() as Array<{ apiKeyId: string; providerId: string; enabled: number }>) {
    let map = providersByKey.get(r.apiKeyId);
    if (!map) { map = new Map(); providersByKey.set(r.apiKeyId, map); }
    map.set(r.providerId, !!r.enabled);
  }

  const extraByKey = new Map<string, Map<string, boolean>>();
  for (const r of db.prepare(`
    SELECT api_key_id AS apiKeyId, provider_id AS providerId, enabled
    FROM api_key_extra_providers
  `).all() as Array<{ apiKeyId: string; providerId: string; enabled: number }>) {
    let map = extraByKey.get(r.apiKeyId);
    if (!map) { map = new Map(); extraByKey.set(r.apiKeyId, map); }
    map.set(r.providerId, !!r.enabled);
  }

  const capsByKey = new Map<string, Map<string, boolean>>();
  for (const r of db.prepare(`
    SELECT api_key_id AS apiKeyId, capability, enabled
    FROM api_key_capabilities
  `).all() as Array<{ apiKeyId: string; capability: string; enabled: number }>) {
    let map = capsByKey.get(r.apiKeyId);
    if (!map) { map = new Map(); capsByKey.set(r.apiKeyId, map); }
    map.set(r.capability, !!r.enabled);
  }

  return rows.map((row) => {
    const id = String(row.id);
    const pMap = providersByKey.get(id);
    const providers: ProviderSwitches = {};
    for (const provider of activeProviders) {
      providers[provider] = pMap?.get(provider) ?? true;
    }
    const eMap = extraByKey.get(id);
    const extraProviders = Object.fromEntries(
      EXTRA_PROVIDERS.map((provider) => [provider, eMap?.get(provider) ?? true]),
    ) as ExtraProviderSwitches;
    const cMap = capsByKey.get(id);
    const capabilities = Object.fromEntries(
      API_KEY_CAPABILITIES.map((capability) => [capability, cMap?.get(capability) ?? false]),
    ) as CapabilitySwitches;

    return {
      id,
      name: String(row.name),
      keyPrefix: String(row.key_prefix),
      createdAt: Number(row.created_at),
      lastUsedAt: typeof row.last_used_at === 'number' ? row.last_used_at : null,
      enabled: !!row.enabled,
      providers,
      extraProviders,
      capabilities,
    };
  });
}
