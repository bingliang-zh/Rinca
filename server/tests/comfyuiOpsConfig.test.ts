import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerPairedEngineMedia } from './helpers/engineMediaFixture';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-ops-config-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  vi.resetModules();
});

afterEach(async () => {
  const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
  closeAllEngineHardwareConnectionsForTests();
  const { closeDbForTests } = await import('../src/db');
  closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dir, { recursive: true, force: true });
});

it('derives ComfyUI Ops availability from the bound Engine service and rejects retired Ops fields', async () => {
  const { getServiceConfig, publicServiceConfig, saveServiceConfig } = await import('../src/serviceConfig');
  expect(() => saveServiceConfig({ comfyuiOpsBaseUrl: 'http://ops.example.test:8190/' } as never)).toThrow('Unknown settings field');

  const engine = await registerPairedEngineMedia({
    origin: 'http://127.0.0.1:18192',
    dataToken: 'engine-secret',
    media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
  });

  saveServiceConfig({ comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' } });
  expect(getServiceConfig().comfyuiEngine).toEqual({ deviceId: engine.deviceId, serviceId: 'comfyui' });
  expect(publicServiceConfig().comfyuiOps).toEqual({ configured: true });

  engine.close();
  expect(publicServiceConfig().comfyuiOps).toEqual({ configured: false });

  saveServiceConfig({ comfyuiEngine: null, comfyuiBaseUrl: 'http://localhost:8188' });
  expect(publicServiceConfig().comfyui).toMatchObject({ baseUrl: 'http://localhost:8188', engine: null, configured: true });
  expect(publicServiceConfig().comfyuiOps).toEqual({ configured: false });
});

it('rejects malformed Engine service bindings and changing ComfyUI runtime while jobs are active', async () => {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  const { getDb } = await import('../src/db');
  for (const bad of ['bad', {}, { deviceId: 'dev', serviceId: '../oops' }, { deviceId: '', serviceId: 'comfyui' }]) {
    expect(() => saveServiceConfig({ comfyuiEngine: bad })).toThrow();
  }
  const owner = (await import('../src/auth')).createKey('job-owner');
  getDb().prepare(`INSERT INTO comfyui_jobs (id, api_key_id, status, source, payload, created_at, updated_at)
    VALUES ('active-job', ?, 'running', 'native', '{}', 1, 1)`).run(owner.id);
  expect(() => saveServiceConfig({ comfyuiBaseUrl: 'http://other:8188' })).toThrow('Cannot change ComfyUI runtime while jobs are active');
});
