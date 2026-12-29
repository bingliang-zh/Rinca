import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LLM_PROVIDERS, EXTRA_PROVIDERS } from '../src/providerTypes';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'provider-ping-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.resetModules();
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllGlobals(); vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('reports every registered provider even when unconfigured, without generating requests', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const results = await (await import('../src/providerPing')).pingProviders();
  expect(new Set(results.map(row => row.provider))).toEqual(new Set([...LLM_PROVIDERS, ...EXTRA_PROVIDERS]));
  expect(results.every(row => typeof row.checkedAt === 'string' && typeof row.detail === 'string')).toBe(true);
});

it('actually contacts Azure LLM with its independent key and never runs inference', async () => {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ azureLlmEndpoint: 'https://llm.test', azureLlmKey: 'llm-secret',
    foundryImageEndpoint: 'https://media.test', foundryImageKey: 'media-secret' });
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'model' }] })));
  vi.stubGlobal('fetch', fetcher);
  const [result] = await (await import('../src/providerPing')).pingProvider('azure');
  expect(result.ok).toBe(true);
  expect(fetcher).toHaveBeenCalledWith('https://llm.test/openai/v1/models', expect.objectContaining({
    method: 'GET', headers: expect.objectContaining({ 'api-key': 'llm-secret' }),
  }));
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(fetcher.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
});

it('checks a draft without saving it and does not expose credential-bearing errors', async () => {
  const { getServiceConfig } = await import('../src/serviceConfig');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('draft-secret', { status: 401 })));
  const [result] = await (await import('../src/providerPing')).pingProvider('azure', {
    azureLlmEndpoint: 'https://draft.test', azureLlmKey: 'draft-secret',
  });
  expect(result.ok).toBe(false);
  expect(getServiceConfig().azureLlmEndpoint).toBe('');
  expect(JSON.stringify(result)).not.toContain('draft-secret');
});

it('pings Gemini with the typed draft key and endpoint before anything is saved', async () => {
  const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ geminiApiKey: 'stored-gemini', geminiBaseUrl: 'https://stored.test/v1beta/openai' });
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'gemini-x' }] })));
  vi.stubGlobal('fetch', fetcher);
  const [result] = await (await import('../src/providerPing')).pingProvider('gemini', {
    geminiBaseUrl: 'https://draft.test/v1beta/openai', geminiApiKey: 'typed-gemini',
  });
  expect(result.ok).toBe(true);
  expect(fetcher).toHaveBeenCalledWith('https://draft.test/v1beta/openai/models', expect.objectContaining({
    method: 'GET', headers: expect.objectContaining({ Authorization: 'Bearer typed-gemini' }),
  }));
  expect(JSON.stringify(result)).not.toContain('typed-gemini');
  const saved = getServiceConfig();
  expect(saved.geminiApiKey).toBe('stored-gemini');
  expect(saved.geminiBaseUrl).toBe('https://stored.test/v1beta/openai');
});

it('pings Gemini with the stored key when no draft is submitted', async () => {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ geminiApiKey: 'stored-gemini', geminiBaseUrl: 'https://stored.test/v1beta/openai' });
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ data: [{ id: 'gemini-x' }] })));
  vi.stubGlobal('fetch', fetcher);
  const [result] = await (await import('../src/providerPing')).pingProvider('gemini', {});
  expect(result.ok).toBe(true);
  expect(fetcher).toHaveBeenCalledWith('https://stored.test/v1beta/openai/models', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer stored-gemini' }),
  }));
});

it('preserves untouched settings fields and rejects unknown or invalid nested patches atomically', async () => {
  const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ ttsModelFamilies: { first: 'tts-1', second: 'tts-1-hd' }, comfyuiBaseUrl: 'http://saved:8188' });
  saveServiceConfig({ ttsModelFamilies: { first: 'gpt-4o-mini-tts' } });
  expect(getServiceConfig().ttsModelFamilies).toEqual({ first: 'gpt-4o-mini-tts', second: 'tts-1-hd' });
  expect(() => saveServiceConfig({ unexpected: true } as never)).toThrow('Unknown settings field');
  expect(() => saveServiceConfig({ comfyuiBaseUrl: 'http://changed', ttsModelFamilies: { first: 'invalid' } })).toThrow();
  expect(getServiceConfig().comfyuiBaseUrl).toBe('http://saved:8188');
});

it('reports unavailable when a draft switches ComfyUI off Engine mode for Ops ping', async () => {
  const { registerPairedEngineMedia } = await import('./helpers/engineMediaFixture');
  const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
  const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
  const engine = await registerPairedEngineMedia({
    origin: 'http://ops.test:18191',
    dataToken: 'stored-secret',
    media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
  });
  saveServiceConfig({ comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' } });
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  try {
    const checked = await (await import('../src/servicePing')).pingService('comfyui-ops', { comfyuiEngine: null });
    expect(checked.ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(getServiceConfig().comfyuiEngine).toEqual({ deviceId: engine.deviceId, serviceId: 'comfyui' });
  } finally {
    closeAllEngineHardwareConnectionsForTests();
  }
});
