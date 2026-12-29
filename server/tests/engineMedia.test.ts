import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPairedEngineMedia } from './helpers/engineMediaFixture';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hub-engine-media-'));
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

describe('Engine media service resolution', () => {
  it('resolves Engine-bound Breeze TTS and fails closed without falling back to Direct URL', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { listAvailableEngineMediaServices, resolveBreezeTtsTarget } = await import('../src/engineMedia');

    const engine = await registerPairedEngineMedia({
      name: 'Rebecca',
      origin: 'http://127.0.0.1:18192',
      dataToken: 'pair-token-breeze',
      media: [{ id: 'breeze', name: 'Breeze TTS 2', kind: 'breeze-tts', ops: false }],
    });

    expect(listAvailableEngineMediaServices('breeze-tts')).toEqual([{
      deviceId: engine.deviceId,
      deviceName: 'Rebecca',
      serviceId: 'breeze',
      serviceName: 'Breeze TTS 2',
      kind: 'breeze-tts',
      ops: false,
    }]);

    saveServiceConfig({
      breezeTtsBaseUrl: 'http://direct-breeze:7860',
      breezeTtsEngine: { deviceId: engine.deviceId, serviceId: 'breeze' },
    });

    expect(resolveBreezeTtsTarget()).toEqual({
      mode: 'engine',
      baseUrl: 'http://127.0.0.1:18192/services/breeze',
      headers: { Authorization: 'Bearer pair-token-breeze' },
      deviceId: engine.deviceId,
      serviceId: 'breeze',
    });

    // Offline Engine must fail closed rather than silently falling back to breezeTtsBaseUrl.
    engine.close();
    expect(resolveBreezeTtsTarget()).toBeNull();

    // Explicit switch back to Direct URL restores Direct fallback.
    saveServiceConfig({ breezeTtsEngine: null });
    expect(resolveBreezeTtsTarget()).toEqual({
      mode: 'direct',
      baseUrl: 'http://direct-breeze:7860',
      headers: {},
    });
  });

  it('resolves Engine-bound ComfyUI and gates Ops on Engine announcement', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { resolveComfyUITarget, resolveComfyUIOpsTarget } = await import('../src/engineMedia');

    const withOps = await registerPairedEngineMedia({
      name: 'Rebecca',
      origin: 'http://127.0.0.1:18192',
      dataToken: 'pair-token-comfy',
      media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
    });
    const withoutOps = await registerPairedEngineMedia({
      name: 'Spark',
      origin: 'http://127.0.0.1:18193',
      dataToken: 'pair-token-no-ops',
      media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: false }],
    });

    saveServiceConfig({ comfyuiEngine: { deviceId: withOps.deviceId, serviceId: 'comfyui' } });
    expect(resolveComfyUITarget()).toEqual({
      mode: 'engine',
      baseUrl: 'http://127.0.0.1:18192/services/comfyui',
      opsBaseUrl: 'http://127.0.0.1:18192/ops/comfyui',
      headers: { Authorization: 'Bearer pair-token-comfy' },
      deviceId: withOps.deviceId,
      serviceId: 'comfyui',
    });
    expect(resolveComfyUIOpsTarget()).toEqual({
      baseUrl: 'http://127.0.0.1:18192/ops/comfyui',
      headers: { Authorization: 'Bearer pair-token-comfy' },
    });

    saveServiceConfig({ comfyuiEngine: { deviceId: withoutOps.deviceId, serviceId: 'comfyui' } });
    expect(resolveComfyUITarget()?.baseUrl).toBe('http://127.0.0.1:18193/services/comfyui');
    expect(resolveComfyUIOpsTarget()).toBeNull();
  });
});
