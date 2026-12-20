import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-ops-config-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  vi.resetModules();
});

afterEach(async () => {
  const { closeDbForTests } = await import('../src/db');
  closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dir, { recursive: true, force: true });
});

it('persists an independent Ops connection and shows its token to admin', async () => {
  const { getServiceConfig, publicServiceConfig, saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ comfyuiOpsBaseUrl: 'http://ops.example.test:8190/', comfyuiOpsToken: 'private-token' });
  expect(getServiceConfig()).toMatchObject({
    comfyuiOpsBaseUrl: 'http://ops.example.test:8190',
    comfyuiOpsToken: 'private-token',
  });
  saveServiceConfig({ comfyuiBaseUrl: 'http://localhost:8188' });
  expect(getServiceConfig().comfyuiOpsToken).toBe('private-token');
  expect(publicServiceConfig().comfyuiOps).toEqual({
    apiKey: 'private-token',
    baseUrl: 'http://ops.example.test:8190',
    hasToken: true,
    configured: true,
  });
  saveServiceConfig({ comfyuiOpsToken: '' });
  expect(getServiceConfig().comfyuiOpsToken).toBe('');
  expect(publicServiceConfig().comfyuiOps.configured).toBe(false);
});

it('rejects Ops URLs containing credentials, paths, queries, or fragments', async () => {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  for (const url of ['http://user:pass@localhost:18191', 'http://localhost:18191/v1', 'http://localhost:18191?x=1', 'http://localhost:18191/#x']) {
    expect(() => saveServiceConfig({ comfyuiOpsBaseUrl: url })).toThrow();
  }
});
