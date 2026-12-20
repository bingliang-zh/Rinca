import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

async function loadModules() {
  const db = await import('../src/db');
  const auth = await import('../src/auth');
  return { db, auth };
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-auth-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.SELF_HOST_BASE_URL = 'http://127.0.0.1:8000/v1';
  vi.resetModules();
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'gh_test' }));
  (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: 'http://127.0.0.1:8000/v1' });
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  try {
    const { db } = await loadModules();
    db.closeDbForTests?.();
  } catch {
    // ignore failed cleanup imports
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('DB-backed API keys and provider switches', () => {
  it('defaults extra provider access to allowed and persists independent switches', async () => {
    const { auth } = await loadModules();
    const created = auth.createKey('extra access');
    expect(auth.verifyKey(created.key)?.extraProviders).toEqual({
      'azure-foundry': true, 'azure-speech': true, 'breeze-tts': true, comfyui: true,
    });
    auth.updateKey(created.id, {
      extraProviders: { 'azure-foundry': false, comfyui: false },
      capabilities: { 'comfyui.plugins.manage': true },
    });
    expect(auth.verifyKey(created.key)).toMatchObject({
      extraProviders: { 'azure-foundry': false, 'azure-speech': true, 'breeze-tts': true, comfyui: false },
      capabilities: { 'comfyui.models.manage': true, 'comfyui.plugins.manage': true },
    });
    expect(() => auth.updateKey(created.id, { extraProviders: { unknown: false } })).toThrow(/unknown extra provider/i);
    expect(() => auth.updateKey(created.id, { extraProviders: { comfyui: 'false' } as any })).toThrow(/boolean/i);
    expect(auth.verifyKey(created.key)?.extraProviders?.comfyui).toBe(false);
  });

  it('keeps Azure LLM and Azure / Foundry Extra access independent', async () => {
    const { auth } = await loadModules();
    const created = auth.createKey('separate azure access');
    auth.updateKey(created.id, { providers: { azure: false }, extraProviders: { 'azure-foundry': true } });
    expect(auth.isProviderEnabledForKey(created.id, 'azure')).toBe(false);
    expect(auth.canUseExtraProvider(auth.verifyKey(created.key)!, 'azure-foundry')).toBe(true);
    auth.updateKey(created.id, { providers: { azure: true }, extraProviders: { 'azure-foundry': false } });
    expect(auth.isProviderEnabledForKey(created.id, 'azure')).toBe(true);
    expect(auth.canUseExtraProvider(auth.verifyKey(created.key)!, 'azure-foundry')).toBe(false);
  });

  it('migrates an existing database without changing keys or capabilities', async () => {
    const { auth, db } = await loadModules();
    const created = auth.createKey('legacy');
    auth.updateKey(created.id, { capabilities: { 'comfyui.plugins.manage': true }, providers: { copilot: false } });
    db.getDb().exec('DROP TABLE api_key_extra_providers');
    db.closeDbForTests();
    const migrated = auth.verifyKey(created.key);
    expect(migrated).toMatchObject({
      id: created.id, providers: { copilot: false },
      extraProviders: { 'azure-foundry': true, 'azure-speech': true, 'breeze-tts': true, comfyui: true },
      capabilities: { 'comfyui.plugins.manage': true },
    });
    auth.updateKey(created.id, { extraProviders: { comfyui: false } });
    db.closeDbForTests();
    expect(auth.verifyKey(created.key)?.extraProviders.comfyui).toBe(false);
  });

  it('creates provider switch rows for configured providers', async () => {
    const { auth, db } = await loadModules();

    const created = auth.createKey('demo');
    const rows = db.getDb().prepare(`
      SELECT provider_id AS providerId, enabled
      FROM api_key_providers
      WHERE api_key_id = ?
      ORDER BY provider_id
    `).all(created.id);

    expect(rows).toEqual([
      { providerId: 'copilot', enabled: 1 },
      { providerId: 'self-host', enabled: 1 },
    ]);
  });

  it('treats a missing provider row as enabled', async () => {
    const { auth, db } = await loadModules();
    const created = auth.createKey('demo');
    db.getDb().prepare(`DELETE FROM api_key_providers WHERE api_key_id = ? AND provider_id = ?`).run(created.id, 'self-host');

    expect(auth.isProviderEnabledForKey(created.id, 'self-host')).toBe(true);
  });

  it('updates one provider switch atomically and rejects unknown providers', async () => {
    const { auth, db } = await loadModules();
    const created = auth.createKey('demo');

    expect(() => auth.updateKey(created.id, { providers: { 'self-host': false } })).not.toThrow();
    expect(db.getDb().prepare(`
      SELECT enabled FROM api_key_providers
      WHERE api_key_id = ? AND provider_id = ?
    `).get(created.id, 'self-host')).toEqual({ enabled: 0 });

    expect(() => auth.updateKey(created.id, { providers: { nope: true } as any })).toThrow(/unknown provider/i);
  });

  it('stores ComfyUI plugin management as an independent, default-off capability', async () => {
    const { auth, db } = await loadModules();
    const created = auth.createKey('demo');

    expect(auth.verifyKey(created.key)).toMatchObject({
      capabilities: { 'comfyui.plugins.manage': false },
    });
    expect(() => auth.updateKey(created.id, {
      capabilities: { 'comfyui.plugins.manage': true },
    })).not.toThrow();
    expect(db.getDb().prepare(`
      SELECT enabled FROM api_key_capabilities
      WHERE api_key_id = ? AND capability = 'comfyui.plugins.manage'
    `).get(created.id)).toEqual({ enabled: 1 });
    expect(auth.listKeys()[0]).toMatchObject({
      capabilities: { 'comfyui.plugins.manage': true },
    });
  });

  it('grants trusted users shared ComfyUI model management by default', async () => {
    const { auth, db } = await loadModules();
    const created = auth.createKey('model-user');

    expect(auth.verifyKey(created.key)).toMatchObject({
      capabilities: { 'comfyui.models.manage': true },
    });
    expect(db.getDb().prepare(`
      SELECT enabled FROM api_key_capabilities
      WHERE api_key_id = ? AND capability = 'comfyui.models.manage'
    `).get(created.id)).toEqual({ enabled: 1 });

    auth.updateKey(created.id, { capabilities: { 'comfyui.models.manage': false } });
    expect(auth.verifyKey(created.key)).toMatchObject({
      capabilities: { 'comfyui.models.manage': false },
    });
  });

  it('rejects unknown API key capabilities', async () => {
    const { auth } = await loadModules();
    const created = auth.createKey('demo');
    expect(() => auth.updateKey(created.id, {
      capabilities: { 'comfyui.shell': true } as any,
    })).toThrow(/unknown capability/i);
  });

  it('distinguishes invalid, disabled, and enabled keys', async () => {
    const { auth } = await loadModules();
    const created = auth.createKey('demo');

    expect(auth.verifyKeyDetailed('bad')).toEqual({ ok: false, reason: 'invalid' });
    expect(auth.verifyKeyDetailed(created.key)).toMatchObject({ ok: true, key: { id: created.id } });

    auth.updateKey(created.id, { enabled: false });
    expect(auth.verifyKeyDetailed(created.key)).toEqual({ ok: false, reason: 'key_disabled' });
  });

  it('does not invent pricing for unknown models', async () => {
    const { auth } = await loadModules();
    expect(auth.calcCost('unknown-self-host-model', 1_000_000, 1_000_000, 0, 0)).toBe(0);
  });
});
