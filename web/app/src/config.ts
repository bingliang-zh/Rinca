import { useEffect, useState } from 'react';
import { watchCatalogChanges } from '@hub/shared';
import { llmProviderName } from '../../../server/src/providerTypes';
import { API_BASE } from './api';
import type { ChatApiEndpoint } from './chat/types';
import type { TtsCapabilities } from './speechForm';

export type EndpointPath = ChatApiEndpoint;
type EndpointProtocol = 'anthropic-messages' | 'openai-chat-completions' | 'openai-responses';

interface ModelEndpoint {
  path: EndpointPath;
  protocol: EndpointProtocol;
}

interface ModelCatalog {
  object: 'list';
  data: Array<{
    id: string;
    provider: string;
    supported_endpoints?: ModelEndpoint[];
    capabilities?: {
      supports?: {
        reasoning_effort?: unknown;
        reasoning_effort_by_endpoint?: unknown;
        input_images?: unknown;
        input_images_by_endpoint?: unknown;
        vision?: unknown;
      };
    };
    input_modalities?: unknown;
    modalities?: unknown;
    supported_modalities?: unknown;
    supported_reasoning_levels?: unknown;
    default_reasoning_level?: unknown;
  }>;
}

interface ExtraConfig {
  image?: {
    models?: string[];
    defaultModel?: string;
  };
  tts?: {
    models?: string[];
    defaultModel?: string;
    capabilities?: TtsCapabilities;
  };
  breezeTts?: { enabled: boolean; model: string; speechPath: string };
  azureSpeech?: {
    enabled?: boolean;
    speechPath?: string;
  };
  comfyui?: {
    enabled?: boolean;
    capabilities?: { pluginsManage?: boolean; modelsManage?: boolean };
    nativeSessionPath?: string;
    nativePath?: string;
    protocol?: string;
  };
}

export interface ProviderModelOption {
  key: string;
  provider: string;
  modelId: string;
  endpoints: EndpointPath[];
  reasoningOptions: string[];
  reasoningOptionsByEndpoint?: Partial<Record<EndpointPath, string[]>>;
  supportsImagesByEndpoint?: Partial<Record<EndpointPath, boolean>>;
  /** The effort the provider declares for this model, used when a saved pick
   *  cannot be honoured after a model switch. */
  defaultReasoning?: string;
  label: string;
}

export interface ModelDispatchConfig {
  provider: string;
  modelId: string;
  endpoints: EndpointPath[];
  reasoningOptions: string[];
  reasoningOptionsByEndpoint?: Partial<Record<EndpointPath, string[]>>;
  supportsImagesByEndpoint?: Partial<Record<EndpointPath, boolean>>;
  defaultReasoning?: string;
}

export interface AppConfig {
  chat: {
    models: ProviderModelOption[];
    defaultModel: string;
    modelEndpoints: Record<string, EndpointPath[]>;
    modelDispatch: Record<string, ModelDispatchConfig>;
    modelLabels: Record<string, string>;
  };
  image: {
    models: string[];
    defaultModel: string;
  };
  tts: {
    models: string[];
    defaultModel: string;
    capabilities?: TtsCapabilities;
  };
  breezeTts?: { enabled: boolean; model: string; speechPath: string };
  azureSpeech?: {
    enabled: boolean;
    speechPath: string;
  };
  comfyui?: {
    enabled: boolean;
    capabilities: { pluginsManage: boolean; modelsManage: boolean };
    nativeSessionPath: string;
    nativePath: string;
    protocol: string;
  };
}

const EMPTY_CONFIG: AppConfig = {
  chat: { models: [], defaultModel: '', modelEndpoints: {}, modelDispatch: {}, modelLabels: {} },
  image: { models: [], defaultModel: '' },
  tts: { models: [], defaultModel: '' },
};

const cached = new Map<string, AppConfig>();
const inflight = new Map<string, Promise<AppConfig>>();
type ConfigListener = (config: AppConfig) => void;
const configSubscribers = new Map<string, Set<ConfigListener>>();
const refreshRequests = new Map<string, symbol>();
let stopCatalogWatcher: (() => void) | null = null;

async function fetchJson<T>(path: string, token: string): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  const text = await resp.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!resp.ok) throw new Error(json?.message ?? json?.error?.message ?? json?.error ?? `Request failed: ${resp.status}`);
  return json as T;
}

export function configFromResponses(models: ModelCatalog, extra: ExtraConfig | null): AppConfig {
  const rows: Array<{
    key: string;
    id: string;
    provider: string;
    endpoints: EndpointPath[];
    reasoningOptions: string[];
    reasoningOptionsByEndpoint?: Partial<Record<EndpointPath, string[]>>;
    supportsImagesByEndpoint?: Partial<Record<EndpointPath, boolean>>;
    defaultReasoning?: string;
  }> = [];

  for (const model of models.data ?? []) {
    const endpoints = (model.supported_endpoints ?? [])
      .map((endpoint) => endpoint.path)
      .filter((path): path is EndpointPath => (
        path === '/messages' ||
        path === '/chat/completions' ||
        path === '/responses'
      ));
    if (endpoints.length === 0) continue;
    const provider = model.provider || 'unknown';
    const key = `${provider}:${model.id}`;
    const uniqueEndpoints = [...new Set(endpoints)];
    const reasoningOptions = reasoningOptionsFromModel(model);
    const reasoningOptionsByEndpoint = reasoningOptionsByEndpointFromModel(model);
    const supportsImagesByEndpoint = imageSupportByEndpointFromModel(model);
    const defaultReasoning = defaultReasoningFromModel(model, reasoningOptions);
    rows.push({
      key,
      id: model.id,
      provider,
      endpoints: uniqueEndpoints,
      reasoningOptions,
      ...(Object.keys(reasoningOptionsByEndpoint).length > 0 ? { reasoningOptionsByEndpoint } : {}),
      ...(Object.keys(supportsImagesByEndpoint).length > 0 ? { supportsImagesByEndpoint } : {}),
      ...(defaultReasoning ? { defaultReasoning } : {}),
    });
  }

  const chatModels: ProviderModelOption[] = rows.map((row) => ({
    key: row.key,
    provider: row.provider,
    modelId: row.id,
    endpoints: row.endpoints,
    reasoningOptions: row.reasoningOptions,
    ...(row.reasoningOptionsByEndpoint ? { reasoningOptionsByEndpoint: row.reasoningOptionsByEndpoint } : {}),
    ...(row.supportsImagesByEndpoint ? { supportsImagesByEndpoint: row.supportsImagesByEndpoint } : {}),
    ...(row.defaultReasoning ? { defaultReasoning: row.defaultReasoning } : {}),
    label: `${llmProviderName(row.provider)} / ${row.id}`,
  }));
  const modelEndpoints: Record<string, EndpointPath[]> = {};
  const modelDispatch: AppConfig['chat']['modelDispatch'] = {};
  const modelLabels: Record<string, string> = {};
  for (const row of rows) {
    modelEndpoints[row.key] = row.endpoints;
    modelDispatch[row.key] = {
      provider: row.provider,
      modelId: row.id,
      endpoints: row.endpoints,
      reasoningOptions: row.reasoningOptions,
      ...(row.reasoningOptionsByEndpoint ? { reasoningOptionsByEndpoint: row.reasoningOptionsByEndpoint } : {}),
      ...(row.supportsImagesByEndpoint ? { supportsImagesByEndpoint: row.supportsImagesByEndpoint } : {}),
      ...(row.defaultReasoning ? { defaultReasoning: row.defaultReasoning } : {}),
    };
    modelLabels[row.key] = `${llmProviderName(row.provider)} / ${row.id}`;
  }

  const imageModels = extra?.image?.models ?? [];
  const imageDefault = extra?.image?.defaultModel ?? imageModels[0] ?? '';
  const ttsModels = extra?.tts?.models ?? [];
  const ttsDefault = extra?.tts?.defaultModel ?? ttsModels[0] ?? '';
  const comfyui = extra?.comfyui;
  const azureSpeech = extra?.azureSpeech?.enabled
    ? {
        enabled: true,
        speechPath: extra.azureSpeech.speechPath ?? '/api/tts/azure-speech',
      }
    : undefined;
  const comfyuiConfig = comfyui?.enabled
    ? {
        enabled: true,
        capabilities: {
          pluginsManage: comfyui.capabilities?.pluginsManage === true,
          modelsManage: comfyui.capabilities?.modelsManage === true,
        },
        nativeSessionPath: comfyui.nativeSessionPath ?? '/api/comfyui/native/session',
        nativePath: comfyui.nativePath ?? '/comfyui/',
        protocol: comfyui.protocol ?? 'comfyui-native',
      }
    : undefined;

  return {
    chat: {
      models: chatModels,
      defaultModel: chatModels[0]?.key ?? '',
      modelEndpoints,
      modelDispatch,
      modelLabels,
    },
    image: {
      models: imageModels,
      defaultModel: imageDefault,
    },
    tts: {
      models: ttsModels,
      defaultModel: ttsDefault,
      ...(extra?.tts?.capabilities ? { capabilities: extra.tts.capabilities } : {}),
    },
    breezeTts: extra?.breezeTts,
    azureSpeech,
    comfyui: comfyuiConfig,
  };
}

function fromValues(raw: unknown): string[] {
  if (!Array.isArray(raw)) return typeof raw === 'string' ? [raw] : [];
  return raw.flatMap((value) => {
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object' && typeof (value as { effort?: unknown }).effort === 'string') {
      return [(value as { effort: string }).effort];
    }
    return [];
  });
}

function normalizeReasoning(values: string[]): string[] {
  return unique(values.map((value) => value.trim()).filter((value) => value && value !== 'off'));
}

/** The provider's declared default effort, kept only when it is offerable. */
function defaultReasoningFromModel(model: ModelCatalog['data'][number], options: string[]): string | undefined {
  const declared = typeof model.default_reasoning_level === 'string' ? model.default_reasoning_level.trim() : '';
  return declared && options.includes(declared) ? declared : undefined;
}

export function reasoningOptionsFromModel(model: ModelCatalog['data'][number], endpoint?: EndpointPath): string[] {
  const supports = model.capabilities?.supports;
  if (endpoint && supports?.reasoning_effort_by_endpoint && typeof supports.reasoning_effort_by_endpoint === 'object') {
    const endpointValues = (supports.reasoning_effort_by_endpoint as Record<string, unknown>)[endpoint];
    return endpointValues === undefined ? [] : normalizeReasoning(fromValues(endpointValues));
  }

  // OpenAI Codex puts this model-specific list directly on each /models row;
  // capabilities.supports.reasoning_effort is retained for other providers.
  const upstream = [
    ...fromValues(model.supported_reasoning_levels),
    ...fromValues(supports?.reasoning_effort),
  ];
  return normalizeReasoning(upstream);
}

function reasoningOptionsByEndpointFromModel(model: ModelCatalog['data'][number]): Partial<Record<EndpointPath, string[]>> {
  const raw = model.capabilities?.supports?.reasoning_effort_by_endpoint;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Partial<Record<EndpointPath, string[]>> = {};
  for (const endpoint of ['/messages', '/chat/completions', '/responses'] as EndpointPath[]) {
    const values = reasoningOptionsFromModel(model, endpoint);
    if (Object.prototype.hasOwnProperty.call(raw, endpoint)) result[endpoint] = values;
  }
  return result;
}

function imageSupportByEndpointFromModel(model: ModelCatalog['data'][number]): Partial<Record<EndpointPath, boolean>> {
  const supports = model.capabilities?.supports;
  const raw = supports?.input_images_by_endpoint;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const result: Partial<Record<EndpointPath, boolean>> = {};
    for (const endpoint of ['/messages', '/chat/completions', '/responses'] as EndpointPath[]) {
      if ((raw as Record<string, unknown>)[endpoint] === true) result[endpoint] = true;
    }
    return result;
  }
  if (supports?.input_images === true) {
    return Object.fromEntries(
      (model.supported_endpoints ?? []).map((endpoint) => [endpoint.path, true]),
    ) as Partial<Record<EndpointPath, boolean>>;
  }
  if (supports?.vision === true) {
    return Object.fromEntries(
      (model.supported_endpoints ?? []).map((endpoint) => [endpoint.path, true]),
    ) as Partial<Record<EndpointPath, boolean>>;
  }
  for (const value of [model.input_modalities, model.modalities, model.supported_modalities]) {
    const modalities = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    if (modalities.length === 0) continue;
    if (!modalities.some((item) => typeof item === 'string' && /image|vision|visual/i.test(item))) return {};
    return Object.fromEntries(
      (model.supported_endpoints ?? []).map((endpoint) => [endpoint.path, true]),
    ) as Partial<Record<EndpointPath, boolean>>;
  }
  return {};
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function fetchConfig(token: string): Promise<AppConfig> {
  const cachedConfig = cached.get(token);
  if (cachedConfig) return Promise.resolve(cachedConfig);
  const active = inflight.get(token);
  if (active) return active;

  const promise = Promise.all([
    fetchJson<ModelCatalog>('/api/v1/models', token),
    fetchJson<Partial<ExtraConfig>>('/api/image/config', token).catch(() => null),
    fetchJson<Partial<ExtraConfig>>('/api/tts/config', token).catch(() => null),
    fetchJson<Partial<ExtraConfig>>('/api/comfyui/config', token).catch(() => null),
  ])
    .then(([models, image, tts, comfyui]) => {
      const cfg = configFromResponses(models, { ...image, ...tts, ...comfyui } as ExtraConfig);
      if (inflight.get(token) === promise) {
        cached.set(token, cfg);
        inflight.delete(token);
      }
      return cfg;
    })
    .catch((err) => {
      if (inflight.get(token) === promise) inflight.delete(token);
      throw err;
    });
  inflight.set(token, promise);
  return promise;
}

function publishConfig(token: string, config: AppConfig): void {
  for (const listener of configSubscribers.get(token) ?? []) listener(config);
}

function refreshConfig(token: string, invalidate = false): Promise<void> {
  if (invalidate) clearConfigCache(token);
  const request = Symbol('config-refresh');
  refreshRequests.set(token, request);
  return fetchConfig(token)
    .then((next) => {
      if (refreshRequests.get(token) === request) publishConfig(token, next);
    })
    .catch(() => {
      if (refreshRequests.get(token) === request) publishConfig(token, EMPTY_CONFIG);
    })
    .finally(() => {
      if (refreshRequests.get(token) === request) refreshRequests.delete(token);
    });
}

async function refreshSubscribedConfigs(): Promise<void> {
  await Promise.all([...configSubscribers.keys()].map(token => refreshConfig(token, true)));
}

function ensureCatalogWatcher(): void {
  if (stopCatalogWatcher || configSubscribers.size === 0) return;
  stopCatalogWatcher = watchCatalogChanges(refreshSubscribedConfigs);
}

function subscribeConfig(token: string, listener: ConfigListener): () => void {
  const listeners = configSubscribers.get(token) ?? new Set<ConfigListener>();
  listeners.add(listener);
  configSubscribers.set(token, listeners);
  ensureCatalogWatcher();

  return () => {
    const current = configSubscribers.get(token);
    current?.delete(listener);
    if (current && current.size === 0) configSubscribers.delete(token);
    if (configSubscribers.size === 0) {
      stopCatalogWatcher?.();
      stopCatalogWatcher = null;
    }
  };
}

export function clearConfigCache(token?: string): void {
  if (token) {
    cached.delete(token);
    inflight.delete(token);
    refreshRequests.delete(token);
    return;
  }
  cached.clear();
  inflight.clear();
  refreshRequests.clear();
}

export function useConfig(token: string): AppConfig | null {
  const [cfg, setCfg] = useState<AppConfig | null>(() => cached.get(token) ?? null);

  useEffect(() => {
    const stop = subscribeConfig(token, setCfg);
    const current = cached.get(token) ?? null;
    setCfg(current);
    if (!current) void refreshConfig(token);
    return stop;
  }, [token]);

  return cfg;
}
