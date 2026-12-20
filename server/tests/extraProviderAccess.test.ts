import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dir: string;
let server: Server;
let base: string;
let key: string;
let keyId: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hub-extra-access-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('TRUSTED_LAN_MODE', '0');
  vi.resetModules();
  const auth = await import('../src/auth');
  const created = auth.createKey('extra');
  key = created.key;
  keyId = created.id;
  server = (await import('../src/server')).createRuntimeServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing address');
  base = `http://127.0.0.1:${addr.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('extra provider authorization', () => {
  it.each([
    ['azure-foundry', '/api/image/gen'],
    ['azure-foundry', '/api/tts/foundry'],
    ['azure-speech', '/api/tts/azure-speech'],
    ['breeze-tts', '/api/tts/breeze'],
    ['comfyui', '/api/comfyui/native/session'],
    ['comfyui', '/api/comfyui/plugins/actions'],
    ['comfyui', '/api/comfyui/models/download'],
  ])('blocks %s route %s before invoking upstreams', async (provider, path) => {
    const { updateKey } = await import('../src/auth');
    updateKey(keyId, { extraProviders: { [provider]: false } });
    const result = await fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: 'extra_provider_disabled' });
  });

  it.each([
    ['/api/comfyui/models', 'GET'],
    ['/api/comfyui/models/downloads', 'GET'],
    ['/api/comfyui/models/download/job', 'GET'],
    ['/api/comfyui/models/download/job/cancel', 'POST'],
    ['/api/comfyui/models/delete', 'POST'],
  ])('blocks disabled ComfyUI route %s', async (path, method) => {
    (await import('../src/auth')).updateKey(keyId, { extraProviders: { comfyui: false } });
    const result = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}` } });
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: 'extra_provider_disabled' });
  });

  it('filters inaccessible services from extra discovery', async () => {
    const { updateKey } = await import('../src/auth');
    updateKey(keyId, { extraProviders: { 'azure-foundry': false, 'azure-speech': false, 'breeze-tts': false, comfyui: false } });
    const responses = await Promise.all(['image', 'tts', 'comfyui'].map(catalog => fetch(`${base}/api/${catalog}/config`, { headers: { authorization: `Bearer ${key}` } })));
    const body = Object.assign({}, ...await Promise.all(responses.map(response => response.json())));
    expect(body.image.models).toEqual([]);
    expect(body.tts.models).toEqual([]);
    expect(body.azureSpeech.enabled).toBe(false);
    expect(body.breezeTts.enabled).toBe(false);
    expect(body.comfyui).toBeUndefined();
  });
});
