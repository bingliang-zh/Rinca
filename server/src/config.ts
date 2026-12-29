/**
 * Authenticated, non-sensitive catalog configuration exposed through the image, TTS and ComfyUI APIs.
 *
 * NEVER include secrets (Foundry keys, GitHub tokens, session secrets).
 */

import { isComfyUIConfigured } from './engineMedia';
import { getServiceConfig } from './serviceConfig';
import { breezeTtsEnabled, BREEZE_MODEL, BREEZE_SPEECH_PATH } from './breezeTts';
import type { ApiKey } from './auth';
import { ttsModelCapabilities, type TtsModelCapabilities } from './ttsCatalog';
import { EXTRA_PROVIDER } from './providerTypes';

const IMAGE_MODEL_FALLBACK = [
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2',
  'gpt-image-1.5',
];
const TTS_MODEL_FALLBACK = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'];

export interface ExtraConfig {
  image: {
    models: string[];
    defaultModel: string;
  };
  tts: {
    models: string[];
    defaultModel: string;
    capabilities: Record<string, TtsModelCapabilities>;
  };
  breezeTts: { enabled: boolean; model: string; speechPath: string };
  azureSpeech: {
    enabled: boolean;
    speechPath: '/api/tts/azure-speech';
  };
  comfyui?: {
    enabled: true;
    modelsPath: '/api/comfyui/models';
    modelDownloadPath: '/api/comfyui/models/download';
    modelDeletePath: '/api/comfyui/models/delete';
    nativeSessionPath: '/api/comfyui/native/session';
    nativePath: '/comfyui/';
    agentWebSocketPath: '/api/comfyui/ws';
    protocol: 'comfyui-native';
    capabilities: { pluginsManage: boolean; modelsManage: boolean };
  };
}

export function getImageModels(): string[] {
  const configured = getServiceConfig().imageModels;
  return configured.length > 0 ? configured : IMAGE_MODEL_FALLBACK;
}

export function getDefaultImageModel(): string {
  return getImageModels()[0];
}

export function getTTSModels(): string[] {
  const configured = getServiceConfig().ttsModels;
  return configured.length > 0 ? configured : TTS_MODEL_FALLBACK;
}

export function getDefaultTTSModel(): string {
  return getTTSModels()[0];
}

export function getExtraConfig(apiKey?: ApiKey): ExtraConfig {
  const serviceConfig = getServiceConfig();
  const foundryAllowed = apiKey?.extraProviders?.[EXTRA_PROVIDER.azureFoundry] !== false;
  const imageModels = foundryAllowed ? getImageModels() : [];
  const ttsModels = foundryAllowed ? getTTSModels() : [];
  const config: ExtraConfig = {
    image: { models: imageModels, defaultModel: imageModels[0] ?? '' },
    tts: {
      models: ttsModels, defaultModel: ttsModels[0] ?? '',
      capabilities: Object.fromEntries(ttsModels.map((model) => [model, ttsModelCapabilities(model, serviceConfig.ttsModelFamilies)])),
    },
    breezeTts: { enabled: apiKey?.extraProviders?.[EXTRA_PROVIDER.breezeTts] !== false && breezeTtsEnabled(), model: BREEZE_MODEL, speechPath: BREEZE_SPEECH_PATH },
    azureSpeech: {
      enabled: apiKey?.extraProviders?.[EXTRA_PROVIDER.azureSpeech] !== false && Boolean(serviceConfig.azureSpeechRegion && serviceConfig.azureSpeechKey),
      speechPath: '/api/tts/azure-speech',
    },
  };
  if (isComfyUIConfigured() && apiKey?.extraProviders?.[EXTRA_PROVIDER.comfyui] !== false) {
    config.comfyui = {
      enabled: true,
      modelsPath: '/api/comfyui/models',
      modelDownloadPath: '/api/comfyui/models/download',
      modelDeletePath: '/api/comfyui/models/delete',
      nativeSessionPath: '/api/comfyui/native/session',
      nativePath: '/comfyui/',
      agentWebSocketPath: '/api/comfyui/ws',
      protocol: 'comfyui-native',
      capabilities: {
        pluginsManage: apiKey?.capabilities['comfyui.plugins.manage'] === true,
        modelsManage: apiKey?.capabilities['comfyui.models.manage'] === true,
      },
    };
  }
  return config;
}
