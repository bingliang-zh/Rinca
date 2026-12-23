import { existsSync, mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

async function startTestServer(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-trusted-lan-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  delete process.env.GUEST_MODE;
  delete process.env.TRUSTED_LAN_MODE;
  delete process.env.SELF_HOST_BASE_URL;
  delete process.env.OPENAI_CODEX_AUTH_FILE;
  delete process.env.DEV_PROXY;
  vi.resetModules();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.GUEST_MODE;
  delete process.env.TRUSTED_LAN_MODE;
  const db = await import('../src/db');
  db.closeDbForTests();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('trusted LAN access mode', () => {
  it('saves API-key providers in a fresh instance without initializing Admin credentials', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();
    const response = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { 'x-csrf-token': 'trusted-lan', 'content-type': 'application/json' },
      body: JSON.stringify({ deepseekApiKey: 'test-key', geminiApiKey: 'test-key' }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ deepseek: { configured: true }, gemini: { configured: true } });
    expect(existsSync(join(dataDir, 'credentials.json'))).toBe(false);
  });
  it('rejects hardware mode requests, even when accompanied by a service action', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();
    const result = await realFetch(`${baseUrl}/admin/api/hardware/control/rebecca`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': 'trusted-lan' },
      body: JSON.stringify({ mode: 'basalt', service: { id: 'basalt', action: 'start' } }),
    });
    expect(result.status).toBe(400);
    await expect(result.json()).resolves.toMatchObject({ error: { code: 'invalid_action' } });
>>>>>>> a55d1a2 (feat(engine)!: remove legacy hardware mode switching)
  });
  it('serves the unsigned-in shell Fleet installer with the requesting Hub origin', async () => {
    await startTestServer();
    const response = await realFetch(`${baseUrl}/connect.sh`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toContain(`HUB_FLEET_GATEWAY_ORIGIN_B64='${Buffer.from(baseUrl).toString('base64')}'`);
  });
  it('serves the unsigned-in Windows Fleet installer with the requesting Hub origin', async () => {
    await startTestServer();
    const response = await realFetch(`${baseUrl}/connect.ps1`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const script = await response.text();
    expect(script).toContain(Buffer.from(baseUrl).toString('base64'));
    expect(script).toContain('hub-fleet-gateway.tar.gz');
    expect(script).not.toContain('--configure-pi-provider');
  });
  it('validates explicit credentials rather than silently promoting them to the LAN identity', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();
    const { createKey, updateKey } = await import('../src/auth');
    const owner = createKey('Explicit isolated LAN owner');
    const get = (key: string) => realFetch(`${baseUrl}/api/pricing`, { headers: { authorization: `Bearer ${key}` } });
    expect((await get('invalid-explicit-key')).status).toBe(401);
    expect((await get(owner.key)).status).toBe(200);
    updateKey(owner.id, { enabled: false });
    expect((await get(owner.key)).status).toBe(403);
    expect((await realFetch(`${baseUrl}/api/pricing`)).status).toBe(200);
  });
  it('treats the pi bridge credential-free placeholder bearer as the LAN identity', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();
    // The pi bridge cannot suppress the Authorization header on its model
    // calls, so its credential-free relay arrives as this exact placeholder.
    const get = (key: string | null) => realFetch(`${baseUrl}/api/pricing`, key ? { headers: { authorization: `Bearer ${key}` } } : {});
    await expect(get('unused')).resolves.toMatchObject({ status: 200 });
    // A different junk bearer still fails closed.
    await expect(get('unused-but-typoed')).resolves.toMatchObject({ status: 401 });
    // Headerless calls keep working.
    await expect(get(null)).resolves.toMatchObject({ status: 200 });
  });
  it('ignores stale GUEST_MODE and fails closed into normal authentication', async () => {
    process.env.GUEST_MODE = '1';
    await startTestServer();

    const health = await realFetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    const runtime = await health.json() as Record<string, unknown>;
    expect(runtime).not.toHaveProperty('guestMode');
    expect(runtime).not.toHaveProperty('accessMode');

    expect((await realFetch(`${baseUrl}/api/pricing`)).status).toBe(401);
    expect((await realFetch(`${baseUrl}/admin/api/csrf`, { redirect: 'manual' })).status).toBe(302);
  });

  it('uses one private fully-capable identity when TRUSTED_LAN_MODE=1', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();

    const health = await realFetch(`${baseUrl}/health`);
    await expect(health.json()).resolves.toMatchObject({ ok: true, accessMode: 'trusted-lan' });
    const models = await realFetch(`${baseUrl}/api/v1/models`);
    expect(models.status).toBe(200);

    const extra = await realFetch(`${baseUrl}/api/image/config`);
    expect(extra.status).toBe(200);
    const csrf = await realFetch(`${baseUrl}/admin/api/csrf`);
    await expect(csrf.json()).resolves.toMatchObject({ csrfToken: 'trusted-lan' });

    const withoutCsrf = await realFetch(`${baseUrl}/admin/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'missing-csrf' }),
    });
    expect(withoutCsrf.status).toBe(403);

    const withCsrf = await realFetch(`${baseUrl}/admin/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': 'trusted-lan' },
      body: JSON.stringify({ name: 'trusted-lan-operator' }),
    });
    expect(withCsrf.status).toBe(200);
  });

  it('does not expose legacy device registration in trusted-LAN mode', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    process.env.SESSION_SECRET = 'trusted-lan-registration-secret-at-least-32';
    await startTestServer();

    const response = await realFetch(`${baseUrl}/api/agent/harness/runtime/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'a'.repeat(64), name: 'LAN device', platform: 'macOS' }),
    });
    expect(response.status).toBe(404);
  });

  it('hides its durable internal owner from API key listings', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    await startTestServer();
    await realFetch(`${baseUrl}/api/pricing`);

    const { TRUSTED_LAN_API_KEY_ID } = await import('../src/auth');
    const { getDb } = await import('../src/db');
    getDb().prepare(`
      INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, enabled)
      VALUES ('__ai_proxy_hub_legacy_internal__', 'Legacy internal', '00', 'internal', ?, 1)
    `).run(Date.now());
    const owner = getDb().prepare('SELECT id FROM api_keys WHERE id = ?').get(TRUSTED_LAN_API_KEY_ID) as { id: string } | undefined;
    expect(owner?.id).toBe(TRUSTED_LAN_API_KEY_ID);
    expect((await import('../src/auth')).verifyKey('trusted-lan-internal-owner-v1')).toBeNull();

    const keys = await realFetch(`${baseUrl}/admin/api/keys`);
    const listed = await keys.json() as Array<{ id: string }>;
    expect(listed.some((key) => key.id === TRUSTED_LAN_API_KEY_ID)).toBe(false);
    expect(listed.some((key) => key.id.startsWith('__ai_proxy_hub_'))).toBe(false);
  });
});
