import { cleanBreezeTtsUrl, cleanEngineServiceRef, getServiceConfig } from './serviceConfig';
import { resolveBreezeTtsTarget, resolveComfyUIOpsTarget, resolveComfyUITarget } from './engineMedia';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';

export type PingableService = 'azure-llm' | 'deepseek' | 'gemini' | 'azure' | 'azure-speech' | 'breeze' | 'comfyui' | 'comfyui-queue' | 'comfyui-ops';

export interface ServicePingResult {
  service: PingableService;
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: string;
  path: string;
  responsePreview?: string;
  error?: string;
}

type ServicePingInput = {
  azureLlmEndpoint?: unknown;
  azureLlmKey?: unknown;
  deepseekApiKey?: unknown;
  geminiApiKey?: unknown;
  geminiBaseUrl?: unknown;
  foundryImageEndpoint?: unknown;
  foundryImageKey?: unknown;
  azureSpeechRegion?: unknown;
  azureSpeechKey?: unknown;
  breezeTtsBaseUrl?: unknown;
  breezeTtsEngine?: unknown;
  comfyuiBaseUrl?: unknown;
  comfyuiEngine?: unknown;
};

const PING_MAX_RESPONSE_BYTES = 512 * 1024;

function normalizeUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
  const url = new URL(value.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${field} must use http or https`);
  url.username = '';
  url.password = '';
  return url.toString().replace(/\/+$/, '');
}

function normalizeRegion(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9-]{2,40}$/i.test(value.trim())) {
    throw new Error(`${field} must be a valid Azure region name such as eastus or chinaeast2`);
  }
  return value.trim().toLowerCase();
}

function preview(body: Buffer): string | undefined {
  const text = body.toString('utf8').trim();
  return text ? text.slice(0, 500) : undefined;
}

function draftSecret(value: unknown, stored: string): string {
  // Admin forms now display the stored secret verbatim, so an empty draft
  // value means the user cleared the field, not "keep the stored key".
  if (value === null) return '';
  return typeof value === 'string' ? value.trim() : stored;
}

function failed(
  service: PingableService,
  endpoint: string,
  path: string,
  startedAt: number,
  error: string,
  status?: number,
  responsePreview?: string,
): ServicePingResult {
  return { service, ok: false, status, durationMs: Date.now() - startedAt, endpoint, path, error, responsePreview };
}

/**
 * Run a lightweight, authenticated health request for an Extra Service.
 * Azure OpenAI uses GET /models; Azure AI Speech requests a short-lived
 * authentication token without exposing it; ComfyUI uses /system_stats.
 */
export async function pingService(
  service: PingableService,
  input: ServicePingInput = {},
  signal?: AbortSignal,
): Promise<ServicePingResult> {
  const startedAt = Date.now();
  const config = getServiceConfig();
  let endpoint: string;
  let path: string;
  const headers: Record<string, string> = { Accept: service === 'azure-speech' ? 'text/plain' : 'application/json' };
  if (service === 'azure-llm') {
    const root = normalizeUrl(input.azureLlmEndpoint ?? config.azureLlmEndpoint, 'azureLlmEndpoint');
    endpoint = /\/openai\/v1$/i.test(root) ? root : `${root}/openai/v1`;
    path = '/models';
  } else if (service === 'deepseek') {
    endpoint = 'https://api.deepseek.com';
    path = '/models';
  } else if (service === 'gemini') {
    const stored = getServiceConfig().geminiBaseUrl;
    const candidate = typeof input.geminiBaseUrl === 'string' ? input.geminiBaseUrl : stored;
    endpoint = normalizeUrl(candidate, 'geminiBaseUrl');
    path = '/models';
  } else if (service === 'azure') {
    endpoint = normalizeUrl(input.foundryImageEndpoint ?? config.foundryImageEndpoint, 'foundryImageEndpoint');
    path = '/models';
  } else if (service === 'azure-speech') {
    const region = normalizeRegion(input.azureSpeechRegion ?? config.azureSpeechRegion, 'azureSpeechRegion');
    endpoint = `https://${region}.api.cognitive.microsoft.com`;
    path = '/sts/v1.0/issueToken';
  } else if (service === 'breeze') {
    const engine = input.breezeTtsEngine === undefined ? config.breezeTtsEngine : cleanEngineServiceRef(input.breezeTtsEngine, 'breezeTtsEngine');
    const baseUrl = input.breezeTtsBaseUrl === undefined ? config.breezeTtsBaseUrl : cleanBreezeTtsUrl(input.breezeTtsBaseUrl);
    const target = resolveBreezeTtsTarget({ breezeTtsEngine: engine, breezeTtsBaseUrl: baseUrl });
    if (!target) {
      if (engine) return failed(service, '', '/health', startedAt, 'Bound Breeze TTS Engine service is offline or unavailable');
      throw new Error('breezeTtsBaseUrl is required');
    }
    endpoint = target.baseUrl;
    Object.assign(headers, target.headers);
    path = '/health';
  } else if (service === 'comfyui' || service === 'comfyui-queue') {
    const engine = input.comfyuiEngine === undefined ? config.comfyuiEngine : cleanEngineServiceRef(input.comfyuiEngine, 'comfyuiEngine');
    const baseUrl = input.comfyuiBaseUrl === undefined ? config.comfyuiBaseUrl : normalizeUrl(input.comfyuiBaseUrl, 'comfyuiBaseUrl');
    const target = resolveComfyUITarget({ comfyuiEngine: engine, comfyuiBaseUrl: baseUrl });
    if (!target) {
      if (engine) return failed(service, '', service === 'comfyui' ? '/system_stats' : '/queue', startedAt, 'Bound ComfyUI Engine service is offline or unavailable');
      throw new Error('comfyuiBaseUrl is required');
    }
    endpoint = target.baseUrl;
    Object.assign(headers, target.headers);
    path = service === 'comfyui' ? '/system_stats' : '/queue';
  } else {
    const engine = input.comfyuiEngine === undefined ? config.comfyuiEngine : cleanEngineServiceRef(input.comfyuiEngine, 'comfyuiEngine');
    const target = resolveComfyUIOpsTarget({ comfyuiEngine: engine });
    if (!target) {
      return failed(service, '', '/v1/status', startedAt, engine ? 'ComfyUI Engine Ops is disabled or device is offline' : 'ComfyUI Ops requires a paired Engine service');
    }
    endpoint = target.baseUrl;
    Object.assign(headers, target.headers);
    path = '/v1/status';
  }
  const url = `${endpoint}${path}`;

  if (service === 'azure-llm' || service === 'deepseek' || service === 'gemini') {
    const candidate = service === 'azure-llm' ? input.azureLlmKey : service === 'deepseek' ? input.deepseekApiKey : input.geminiApiKey;
    const stored = service === 'azure-llm' ? config.azureLlmKey : service === 'deepseek' ? config.deepseekApiKey : config.geminiApiKey;
    const key = draftSecret(candidate, stored);
    if (!key) return failed(service, endpoint, path, startedAt, 'API key is required');
    headers[service === 'azure-llm' ? 'api-key' : 'Authorization'] = service === 'azure-llm' ? key : `Bearer ${key}`;
  } else if (service === 'azure') {
    const key = draftSecret(input.foundryImageKey, config.foundryImageKey);
    if (!key) return failed(service, endpoint, path, startedAt, 'foundryImageKey is required');
    headers.Authorization = `Bearer ${key}`;
  } else if (service === 'azure-speech') {
    const key = draftSecret(input.azureSpeechKey, config.azureSpeechKey);
    if (!key) return failed(service, endpoint, path, startedAt, 'azureSpeechKey is required');
    headers['Ocp-Apim-Subscription-Key'] = key;
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }

  try {
    const response = await fetchWithUpstreamTimeout(url, {
      method: service === 'azure-speech' ? 'POST' : 'GET',
      headers,
      signal: service === 'breeze'
        ? signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
        : signal,
    });
    const body = await readUpstreamFetchBody(response, service === 'azure-speech' || service === 'breeze' ? 16 * 1024 : PING_MAX_RESPONSE_BYTES);
    if (!response.ok) {
      return failed(
        service,
        endpoint,
        path,
        startedAt,
        `Upstream responded with HTTP ${response.status}`,
        response.status,
        service === 'azure-speech' || service === 'breeze' || service === 'comfyui-ops' || service === 'comfyui-queue' ? undefined : preview(body),
      );
    }
    if (service === 'azure-llm' || service === 'deepseek' || service === 'gemini') {
      const raw = JSON.parse(body.toString('utf8'));
      if (!Array.isArray(raw?.data) && !Array.isArray(raw?.models)) return failed(service, endpoint, path, startedAt, 'Invalid model catalog');
      return { service, ok: true, status: response.status, durationMs: Date.now() - startedAt, endpoint, path, responsePreview: 'Authenticated model catalog is reachable' };
    }
    if (service === 'breeze') {
      let health: { status?: unknown; sample_rate?: unknown } | null = null;
      try { health = JSON.parse(body.toString('utf8')); } catch { /* Validate below without echoing upstream data. */ }
      if (!health || health.status !== 'ok' || health.sample_rate !== 24000) {
        return failed(service, endpoint, path, startedAt, 'Breeze TTS returned an invalid or unavailable health response', response.status);
      }
      return { service, ok: true, status: response.status, durationMs: Date.now() - startedAt, endpoint, path, responsePreview: 'Breeze TTS is available (24 kHz PCM)' };
    }
    if (service === 'azure-speech' && body.length === 0) {
      return failed(service, endpoint, path, startedAt, 'Azure AI Speech returned an empty authentication token', response.status);
    }
    let responsePreview = service === 'azure-speech' ? 'Authentication succeeded'
      : service === 'comfyui-ops' ? 'Ops agent is available' : preview(body);
    if (service === 'comfyui-queue') {
      let payload: unknown;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        return failed(service, endpoint, path, startedAt, 'ComfyUI queue response is not valid JSON', response.status);
      }
      const queue = payload as { queue_running?: unknown; queue_pending?: unknown } | null;
      if (!queue || !Array.isArray(queue.queue_running) || !Array.isArray(queue.queue_pending)) {
        return failed(service, endpoint, path, startedAt, 'ComfyUI queue response must include queue_running and queue_pending arrays', response.status);
      }
      responsePreview = `Queue endpoint is valid (${queue.queue_running.length} running, ${queue.queue_pending.length} waiting)`;
    }
    return { service, ok: true, status: response.status, durationMs: Date.now() - startedAt, endpoint, path, responsePreview };
  } catch (err) {
    if (signal?.aborted) throw signal.reason ?? err;
    return failed(service, endpoint, path, startedAt,
      service === 'breeze' ? 'Breeze TTS health request failed'
        : service === 'comfyui-ops' ? 'Ops agent request failed' : err instanceof Error ? err.message : String(err));
  }
}
