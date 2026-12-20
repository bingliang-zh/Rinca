import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

const KEYS = ['IMAGE_MODELS', 'TTS_MODELS', 'FOUNDRY_IMAGE_DEPLOYMENT', 'COMFYUI_BASE_URL', 'AZURE_SPEECH_REGION', 'AZURE_SPEECH_KEY', 'AI_PROXY_HUB_DATA_DIR'] as const;
const ORIGINAL: Record<string, string | undefined> = {};
for (const k of KEYS) ORIGINAL[k] = process.env[k];
let dataDir = '';

async function loadConfig() {
  return import('../src/config');
}

function defaultExtra(overrides: Record<string, unknown> = {}) {
  return {
    image: {
      models: ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2', 'gpt-image-1.5'],
      defaultModel: 'gpt-image-2.5-flare',
    },
    tts: {
      models: ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'],
      defaultModel: 'gpt-4o-mini-tts',
      capabilities: expect.any(Object),
    },
    breezeTts: { enabled: false, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' },
    azureSpeech: { enabled: false, speechPath: '/api/tts/azure-speech' },
    ...overrides,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-config-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  delete process.env.COMFYUI_BASE_URL;
  delete process.env.TTS_MODELS;
  delete process.env.AZURE_SPEECH_REGION;
  delete process.env.AZURE_SPEECH_KEY;
  vi.resetModules();
});

afterEach(async () => {
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Ignore cleanup failures from a test that failed during module loading.
  }
  for (const k of KEYS) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('extra/media config', () => {
  it('persists, preserves, and clears the default LLM model and rejects the reserved selector', async () => {
    const { getServiceConfig, saveServiceConfig, publicServiceConfig } = await import('../src/serviceConfig');
    expect(getServiceConfig().defaultLlmModel).toBe('');
    saveServiceConfig({ defaultLlmModel: ' gemma-3 ' });
    expect(getServiceConfig().defaultLlmModel).toBe('gemma-3');
    expect(publicServiceConfig().defaultLlmModel).toBe('gemma-3');
    // Unrelated patches never clear the saved default.
    saveServiceConfig({ azureSpeechRegion: 'eastus' });
    expect(getServiceConfig().defaultLlmModel).toBe('gemma-3');
    for (const reserved of ['default', 'Default', ' DEFAULT ']) {
      expect(() => saveServiceConfig({ defaultLlmModel: reserved })).toThrow(/reserved/i);
    }
    expect(getServiceConfig().defaultLlmModel).toBe('gemma-3');
    saveServiceConfig({ defaultLlmModel: '' });
    expect(publicServiceConfig().defaultLlmModel).toBe('');
  });

  it('persists the exact Azure LLM model list independently and clears it explicitly', async () => {
    const { getServiceConfig, saveServiceConfig, publicServiceConfig } = await import('../src/serviceConfig');
    expect(getServiceConfig().azureLlmModels).toEqual([]);
    saveServiceConfig({ azureLlmModels: [' second ', 'first', 'second'] });
    expect(publicServiceConfig().azureLlm.models).toEqual(['second', 'first']);
    saveServiceConfig({ azureSpeechRegion: 'eastus' });
    expect(getServiceConfig().azureLlmModels).toEqual(['second', 'first']);
    expect(() => saveServiceConfig({ azureLlmModels: [123] })).toThrow(/Azure LLM model/i);
    saveServiceConfig({ azureLlmModels: [] });
    expect(publicServiceConfig().azureLlm.models).toEqual([]);
  });
  it('publishes explicit capabilities for custom deployment aliases without name guessing', async () => {
    const { saveServiceConfig, getServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({
      ttsModels: ['narrator', 'misleading-tts-1', 'unknown'],
      ttsModelFamilies: { narrator: 'tts-1', 'misleading-tts-1': 'gpt-4o-mini-tts' },
    });
    const { getExtraConfig } = await loadConfig();
    expect(getExtraConfig().tts.capabilities).toMatchObject({
      narrator: { family: 'tts-1', instructions: false, voices: ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] },
      'misleading-tts-1': { family: 'gpt-4o-mini-tts', instructions: true },
      unknown: { family: 'unknown', instructions: false, voices: [] },
    });
    saveServiceConfig({ azureSpeechRegion: 'eastus' });
    expect(getServiceConfig().ttsModelFamilies).toEqual({ narrator: 'tts-1', 'misleading-tts-1': 'gpt-4o-mini-tts' });
    expect(() => saveServiceConfig({ ttsModels: ['changed'], ttsModelFamilies: { narrator: 'invented' } })).toThrow();
    expect(getServiceConfig().ttsModels).toEqual(['narrator', 'misleading-tts-1', 'unknown']);
  });

  it('ignores legacy service env values when no UI config is saved', async () => {
    process.env.IMAGE_MODELS = 'legacy-image';
    process.env.TTS_MODELS = 'legacy-tts';
    process.env.AZURE_SPEECH_REGION = 'eastus';
    process.env.AZURE_SPEECH_KEY = 'legacy-key';
    process.env.COMFYUI_BASE_URL = 'http://legacy.local';
    const { getExtraConfig } = await loadConfig();
    const extra = getExtraConfig();
    expect(extra.image.defaultModel).toBe('gpt-image-2.5-flare');
    expect(extra.tts.defaultModel).toBe('gpt-4o-mini-tts');
    expect(extra.azureSpeech.enabled).toBe(false);
    expect(extra.comfyui).toBeUndefined();
  });

  it('removes a retired image model from existing saved config and the picker', async () => {
    const { getDb } = await import('../src/db');
    getDb().prepare('INSERT INTO service_config (key, value, updated_at) VALUES (?, ?, ?)').run(
      'imageModels', 'gpt-image-2-1,gpt-image-1.5', Date.now(),
    );
    const { getDefaultImageModel, getExtraConfig, getImageModels } = await loadConfig();

    expect(getImageModels()).toEqual(['gpt-image-1.5']);
    expect(getDefaultImageModel()).toBe('gpt-image-1.5');
    expect(getExtraConfig()).toEqual(defaultExtra({
      image: { models: ['gpt-image-1.5'], defaultModel: 'gpt-image-1.5' },
    }));
  });

  it('deduplicates, trims, and rejects retired IMAGE_MODELS on save', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ imageModels: ' gpt-image-2-1, ,gpt-image-2-1,gpt-image-1.5 ' });
    const { getImageModels } = await loadConfig();
    const { publicServiceConfig } = await import('../src/serviceConfig');

    expect(getImageModels()).toEqual(['gpt-image-1.5']);
    expect(publicServiceConfig().azure.imageModels).toEqual(['gpt-image-1.5']);
  });

  it('falls back to the inspected Foundry image catalog when IMAGE_MODELS is empty', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ imageModels: ', ,' });
    const { getDefaultImageModel, getImageModels } = await loadConfig();

    expect(getImageModels()).toEqual([
      'gpt-image-2.5-flare',
      'gpt-image-2.5-sunburst',
      'gpt-image-2',
      'gpt-image-1.5',
    ]);
    expect(getDefaultImageModel()).toBe('gpt-image-2.5-flare');
  });

  it('ignores legacy FOUNDRY_IMAGE_DEPLOYMENT', async () => {
    delete process.env.IMAGE_MODELS;
    process.env.FOUNDRY_IMAGE_DEPLOYMENT = 'legacy-deployment';
    const { getExtraConfig } = await loadConfig();

    expect(getExtraConfig()).toEqual(defaultExtra());
  });

  it('uses and normalizes TTS_MODELS independently of the image catalog', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ imageModels: 'image-a,image-b', ttsModels: ' tts-a, ,tts-a,tts-b ' });
    const { getExtraConfig } = await loadConfig();

    expect(getExtraConfig()).toEqual(defaultExtra({
      image: { models: ['image-a', 'image-b'], defaultModel: 'image-a' },
      tts: { models: ['tts-a', 'tts-b'], defaultModel: 'tts-a', capabilities: expect.any(Object) },
    }));
  });

  it('advertises Azure AI Speech independently without returning its key', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ azureSpeechRegion: 'EastUS', azureSpeechKey: 'speech-secret' });
    const { getExtraConfig } = await loadConfig();
    const config = getExtraConfig();

    expect(config.azureSpeech).toEqual({
      enabled: true,
      speechPath: '/api/tts/azure-speech',
    });
    expect(JSON.stringify(config)).not.toContain('speech-secret');
  });

  it('advertises ComfyUI as a separate native media capability without leaking its upstream URL', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl: 'http://user:secret@rebecca.local:8188/' });
    const { getExtraConfig } = await loadConfig();

    expect(getExtraConfig()).toEqual(defaultExtra({
      comfyui: {
        capabilities: { pluginsManage: false, modelsManage: false },
        enabled: true,
        modelsPath: '/api/comfyui/models',
        modelDownloadPath: '/api/comfyui/models/download',
        modelDeletePath: '/api/comfyui/models/delete',
        nativeSessionPath: '/api/comfyui/native/session',
        agentWebSocketPath: '/api/comfyui/ws',
        nativePath: '/comfyui/',
        protocol: 'comfyui-native',
      },
    }));
    expect(JSON.stringify(getExtraConfig())).not.toContain('secret');
  });
});
