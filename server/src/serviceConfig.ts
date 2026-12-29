import { applySettingsPatch } from './settingsPatch';
import { DEFAULT_LLM_MODEL_ALIAS } from './providerTypes';
import { getDb } from './db';
import { isComfyUIOpsConfigured, listAvailableEngineMediaServices } from './engineMedia';
import { parseTtsModelFamilies, type TtsModelFamilies } from './ttsCatalog';

export interface EngineServiceRef {
  deviceId: string;
  serviceId: string;
}

export interface ServiceConfigValues {
  deepseekApiKey: string;
  defaultLlmModel: string;
  geminiApiKey: string;
  geminiBaseUrl: string;
  azureLlmEndpoint: string;
  azureLlmKey: string;
  azureLlmModels: string[];
  foundryImageEndpoint: string;
  foundryImageKey: string;
  imageModels: string[];
  ttsModels: string[];
  ttsModelFamilies: TtsModelFamilies;
  breezeTtsBaseUrl: string;
  breezeTtsEngine: EngineServiceRef | null;
  azureSpeechRegion: string;
  azureSpeechKey: string;
  comfyuiBaseUrl: string;
  comfyuiEngine: EngineServiceRef | null;
}

function stored(key: keyof ServiceConfigValues): string | undefined {
  const row = getDb().prepare('SELECT value FROM service_config WHERE key = ?').get(key) as { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : undefined;
}

function value(key: keyof ServiceConfigValues): string {
  return stored(key) ?? '';
}

function parseModels(raw: string): string[] {
  return [...new Set(raw.split(',').map((item) => item.trim()).filter(Boolean))];
}

const RETIRED_IMAGE_MODELS = new Set(['gpt-image-2-1']);
const activeImageModels = (models: string[]): string[] =>
  models.filter((model) => !RETIRED_IMAGE_MODELS.has(model));

function migrateAzureLlmConnection(): void {
  if (stored('azureLlmEndpoint') !== undefined && stored('azureLlmKey') !== undefined) return;
  // Persist both values once, including empty values, so media changes cannot
  // silently reconfigure or resurrect the LLM connection later.
  const statement = getDb().prepare(`INSERT OR IGNORE INTO service_config (key,value,updated_at)
    VALUES (?, COALESCE((SELECT value FROM service_config WHERE key = ?), ''), ?)`);
  statement.run('azureLlmEndpoint', 'foundryImageEndpoint', Date.now());
  statement.run('azureLlmKey', 'foundryImageKey', Date.now());
}

export function getServiceConfig(): ServiceConfigValues {
  migrateAzureLlmConnection();
  return {
    deepseekApiKey: value('deepseekApiKey').trim(),
    defaultLlmModel: value('defaultLlmModel').trim(),
    geminiApiKey: value('geminiApiKey').trim(),
    geminiBaseUrl: safeUrlValue(stored('geminiBaseUrl') ?? GEMINI_OPENAI_BASE_URL),
    azureLlmEndpoint: safeUrlValue(value('azureLlmEndpoint')),
    azureLlmKey: value('azureLlmKey').trim(),
    azureLlmModels: storedAzureModels(),
    foundryImageEndpoint: safeUrlValue(value('foundryImageEndpoint')),
    foundryImageKey: value('foundryImageKey').trim(),
    imageModels: activeImageModels(parseModels(value('imageModels'))),
    ttsModels: parseModels(value('ttsModels')),
    ttsModelFamilies: storedTtsModelFamilies(),
    breezeTtsBaseUrl: safeBreezeTtsUrl(stored('breezeTtsBaseUrl') ?? process.env.BREEZE_TTS_BASE_URL ?? ''),
    breezeTtsEngine: storedEngineServiceRef('breezeTtsEngine'),
    azureSpeechRegion: safeRegionValue(value('azureSpeechRegion')),
    azureSpeechKey: value('azureSpeechKey').trim(),
    comfyuiBaseUrl: safeUrlValue(value('comfyuiBaseUrl')),
    comfyuiEngine: storedEngineServiceRef('comfyuiEngine'),
  };
}

export function saveServiceConfig(input: {
  deepseekApiKey?: unknown;
  defaultLlmModel?: unknown;
  geminiApiKey?: unknown;
  geminiBaseUrl?: unknown;
  azureLlmEndpoint?: unknown;
  azureLlmKey?: unknown;
  azureLlmModels?: unknown;
  foundryImageEndpoint?: unknown;
  foundryImageKey?: unknown;
  imageModels?: unknown;
  ttsModels?: unknown;
  ttsModelFamilies?: unknown;
  breezeTtsBaseUrl?: unknown;
  breezeTtsEngine?: unknown;
  azureSpeechRegion?: unknown;
  azureSpeechKey?: unknown;
  comfyuiBaseUrl?: unknown;
  comfyuiEngine?: unknown;
}): void {
  const current = getServiceConfig();
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Settings patch must be an object');
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(current, key)) throw new Error(`Unknown settings field: ${key}`);
  }
  const next: ServiceConfigValues = {
    deepseekApiKey: input.deepseekApiKey === undefined ? current.deepseekApiKey : cleanText(input.deepseekApiKey, 'deepseekApiKey'),
    defaultLlmModel: input.defaultLlmModel === undefined ? current.defaultLlmModel : cleanDefaultLlmModel(input.defaultLlmModel),
    geminiApiKey: input.geminiApiKey === undefined ? current.geminiApiKey : cleanText(input.geminiApiKey, 'geminiApiKey'),
    geminiBaseUrl: input.geminiBaseUrl === undefined ? current.geminiBaseUrl : cleanUrl(input.geminiBaseUrl, 'geminiBaseUrl'),
    azureLlmEndpoint: input.azureLlmEndpoint === undefined ? current.azureLlmEndpoint : cleanUrl(input.azureLlmEndpoint, 'azureLlmEndpoint'),
    azureLlmKey: input.azureLlmKey === undefined ? current.azureLlmKey : cleanText(input.azureLlmKey, 'azureLlmKey'),
    azureLlmModels: input.azureLlmModels === undefined ? current.azureLlmModels : parseAzureModels(input.azureLlmModels),
    foundryImageEndpoint: input.foundryImageEndpoint === undefined ? current.foundryImageEndpoint : cleanUrl(input.foundryImageEndpoint, 'foundryImageEndpoint'),
    foundryImageKey: input.foundryImageKey === undefined ? current.foundryImageKey : cleanText(input.foundryImageKey, 'foundryImageKey'),
    imageModels: input.imageModels === undefined ? current.imageModels : activeImageModels(parseModelInput(input.imageModels)),
    ttsModels: input.ttsModels === undefined ? current.ttsModels : parseModelInput(input.ttsModels),
    ttsModelFamilies: input.ttsModelFamilies === undefined ? current.ttsModelFamilies : parseTtsModelFamilies(applySettingsPatch(current.ttsModelFamilies, input.ttsModelFamilies as Record<string, string>)),
    breezeTtsBaseUrl: input.breezeTtsBaseUrl === undefined ? current.breezeTtsBaseUrl : cleanBreezeTtsUrl(input.breezeTtsBaseUrl),
    breezeTtsEngine: input.breezeTtsEngine === undefined ? current.breezeTtsEngine : cleanEngineServiceRef(input.breezeTtsEngine, 'breezeTtsEngine'),
    azureSpeechRegion: input.azureSpeechRegion === undefined ? current.azureSpeechRegion : cleanRegion(input.azureSpeechRegion, 'azureSpeechRegion'),
    azureSpeechKey: input.azureSpeechKey === undefined ? current.azureSpeechKey : cleanText(input.azureSpeechKey, 'azureSpeechKey'),
    comfyuiBaseUrl: input.comfyuiBaseUrl === undefined ? current.comfyuiBaseUrl : cleanUrl(input.comfyuiBaseUrl, 'comfyuiBaseUrl'),
    comfyuiEngine: input.comfyuiEngine === undefined ? current.comfyuiEngine : cleanEngineServiceRef(input.comfyuiEngine, 'comfyuiEngine'),
  };
  const db = getDb();
  const comfyuiChanged =
    (input.comfyuiEngine !== undefined && JSON.stringify(next.comfyuiEngine) !== JSON.stringify(current.comfyuiEngine))
    || (input.comfyuiBaseUrl !== undefined && next.comfyuiBaseUrl !== current.comfyuiBaseUrl);
  if (comfyuiChanged) {
    const active = db.prepare(
      `SELECT COUNT(*) AS count FROM comfyui_jobs WHERE status IN ('submitting', 'queued', 'running')`,
    ).get() as { count?: number } | undefined;
    if (Number(active?.count ?? 0) > 0) {
      throw new Error('Cannot change ComfyUI runtime while jobs are active');
    }
  }
  const statement = db.prepare(`
    INSERT INTO service_config (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const key of Object.keys(next) as Array<keyof ServiceConfigValues>) {
      if (input[key] === undefined) continue;
      const raw = next[key];
      const serialized = key === 'ttsModelFamilies' || key === 'azureLlmModels' ? JSON.stringify(raw)
        : key === 'breezeTtsEngine' || key === 'comfyuiEngine' ? (raw ? JSON.stringify(raw) : '')
        : Array.isArray(raw) ? raw.join(',') : String(raw);
      statement.run(key, serialized, now);
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function storedTtsModelFamilies(): TtsModelFamilies {
  try { return parseTtsModelFamilies(JSON.parse(value('ttsModelFamilies') || '{}')); }
  catch { return {}; } // Corrupt legacy settings fail closed to exact built-in declarations.
}

function cleanDefaultLlmModel(input: unknown): string {
  const raw = cleanText(input, 'defaultLlmModel');
  // The public API routes the reserved selector 'default' to this setting, so
  // storing it as the setting's own value would make resolution self-referential.
  if (raw.toLowerCase() === DEFAULT_LLM_MODEL_ALIAS) throw new Error('defaultLlmModel must not be the reserved selector "default"');
  return raw;
}

function cleanText(input: unknown, field: string): string {
  // Secret fields use null as the explicit "remove the stored value" signal.
  if (input === null) return '';
  if (typeof input !== 'string') throw new Error(`${field} must be a string`);
  return input.trim().slice(0, 1000);
}

function cleanUrl(input: unknown, field: string): string {
  const raw = cleanText(input, field);
  if (!raw) return '';
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${field} must be a valid URL`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${field} must use http or https`);
  url.username = '';
  url.password = '';
  return url.toString().replace(/\/+$/, '');
}

export function cleanEngineServiceRef(input: unknown, field: string): EngineServiceRef | null {
  if (input === null || input === '') return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${field} must be an object with deviceId and serviceId, or null`);
  }
  const record = input as Record<string, unknown>;
  const deviceId = typeof record.deviceId === 'string' ? record.deviceId.trim() : '';
  const serviceId = typeof record.serviceId === 'string' ? record.serviceId.trim() : '';
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(deviceId) || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(serviceId)) {
    throw new Error(`${field} requires valid deviceId and serviceId`);
  }
  return { deviceId, serviceId };
}

function storedEngineServiceRef(key: 'breezeTtsEngine' | 'comfyuiEngine'): EngineServiceRef | null {
  const raw = value(key).trim();
  if (!raw) return null;
  try {
    return cleanEngineServiceRef(JSON.parse(raw), key);
  } catch {
    return null;
  }
}

export function cleanBreezeTtsUrl(input: unknown): string {
  return cleanServiceOrigin(input, 'breezeTtsBaseUrl');
}

function cleanServiceOrigin(input: unknown, field: string): string {
  if (typeof input !== 'string' || input.length > 1000) throw new Error(`${field} must be a bounded string`);
  const raw = input.trim();
  if (!raw) return '';
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${field} must be a valid URL`); }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${field} must be an HTTP(S) origin without credentials, path, query, or fragment`);
  }
  return url.origin;
}

function safeBreezeTtsUrl(raw: string): string {
  try { return cleanBreezeTtsUrl(raw); } catch { return ''; }
}

function safeUrlValue(raw: string): string {
  if (!raw.trim()) return '';
  try { return cleanUrl(raw, 'service URL'); }
  catch { return ''; }
}

function cleanRegion(input: unknown, field: string): string {
  const raw = cleanText(input, field).toLowerCase();
  if (!raw) return '';
  if (!/^[a-z0-9-]{2,40}$/.test(raw)) throw new Error(`${field} must be an Azure region name such as eastus or chinaeast2`);
  return raw;
}

function safeRegionValue(raw: string): string {
  try { return cleanRegion(raw, 'azureSpeechRegion'); }
  catch { return ''; }
}

function parseModelInput(input: unknown): string[] {
  if (Array.isArray(input)) {
    return [...new Set(input.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))].slice(0, 50);
  }
  if (typeof input === 'string') return [...new Set(input.split(',').map((item) => item.trim()).filter(Boolean))].slice(0, 50);
  throw new Error('imageModels must be a list or comma-separated string');
}

function parseAzureModels(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 1000 || input.some(item => typeof item !== 'string'
    || !item.trim() || item.trim().length > 512 || /[\x00-\x1f\x7f]/.test(item))) {
    throw new Error('Azure LLM models must be an array of up to 1000 nonempty model IDs');
  }
  return [...new Set(input.map(item => item.trim()))];
}

function storedAzureModels(): string[] {
  try { return parseAzureModels(JSON.parse(value('azureLlmModels') || '[]')); }
  catch { return []; }
}

export function getDeepSeekConfig(): { baseUrl: string; apiKey: string } | null {
  const apiKey = getServiceConfig().deepseekApiKey;
  return apiKey ? { baseUrl: 'https://api.deepseek.com', apiKey } : null;
}

export const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export function getGeminiConfig(): { baseUrl: string; apiKey: string } | null {
  const { geminiApiKey, geminiBaseUrl } = getServiceConfig();
  if (!geminiApiKey) return null;
  const root = (geminiBaseUrl || GEMINI_OPENAI_BASE_URL).replace(/\/+$/, '');
  return { baseUrl: root, apiKey: geminiApiKey };
}

export function getAzureOpenAiConfig(): { baseUrl: string; apiKey: string } | null {
  const { azureLlmEndpoint, azureLlmKey } = getServiceConfig();
  if (!azureLlmEndpoint || !azureLlmKey) return null;
  const root = azureLlmEndpoint.replace(/\/+$/, '');
  return {
    baseUrl: /\/openai\/v1$/i.test(root) ? root : `${root}/openai/v1`,
    apiKey: azureLlmKey,
  };
}

export function publicServiceConfig() {
  const config = getServiceConfig();
  return {
    deepseek: { apiKey: config.deepseekApiKey, configured: Boolean(config.deepseekApiKey), hasKey: Boolean(config.deepseekApiKey) },
    gemini: { apiKey: config.geminiApiKey, endpoint: config.geminiBaseUrl, configured: Boolean(config.geminiApiKey), hasKey: Boolean(config.geminiApiKey) },
    azureLlm: { apiKey: config.azureLlmKey, endpoint: config.azureLlmEndpoint, models: config.azureLlmModels, hasKey: Boolean(config.azureLlmKey), configured: Boolean(config.azureLlmEndpoint && config.azureLlmKey) },
    azure: {
      apiKey: config.foundryImageKey,
      endpoint: config.foundryImageEndpoint,
      configured: Boolean(config.foundryImageEndpoint && config.foundryImageKey),
      hasKey: Boolean(config.foundryImageKey),
      imageModels: config.imageModels,
      ttsModels: config.ttsModels,
      ttsModelFamilies: config.ttsModelFamilies,
    },
    azureSpeech: {
      apiKey: config.azureSpeechKey,
      region: config.azureSpeechRegion,
      configured: Boolean(config.azureSpeechRegion && config.azureSpeechKey),
      hasKey: Boolean(config.azureSpeechKey),
    },
    defaultLlmModel: config.defaultLlmModel,
    breezeTts: {
      baseUrl: config.breezeTtsBaseUrl,
      engine: config.breezeTtsEngine,
      configured: Boolean(config.breezeTtsEngine || config.breezeTtsBaseUrl),
    },
    comfyui: {
      baseUrl: config.comfyuiBaseUrl,
      engine: config.comfyuiEngine,
      configured: Boolean(config.comfyuiEngine || config.comfyuiBaseUrl),
    },
    comfyuiOps: {
      configured: isComfyUIOpsConfigured(),
    },
    engineMediaServices: listAvailableEngineMediaServices(),
  };
}
