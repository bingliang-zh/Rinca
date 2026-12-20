import * as https from 'https';
import { getBaseUrl, getCopilotToken } from './token';
import { getProviderModelsCacheMs } from './providerCache';
import { configureUpstreamRequest, readUpstreamBody } from './upstream';

interface CopilotModel {
  id: string;
  object?: string;
  supported_endpoints?: string[];
  capabilities?: {
    limits?: Record<string, unknown>;
    supports?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface CopilotModelCatalog {
  object: 'list';
  data: CopilotModel[];
}

let cached: { expiresAt: number; catalog: CopilotModelCatalog } | null = null;

function httpsGet(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers,
        signal,
      },
      (res) => {
        void readUpstreamBody(res, 4 * 1024 * 1024).then((body) => {
          const data = body.toString('utf8');
          if ((res.statusCode ?? 0) >= 400) {
            reject(new Error(`Copilot /models returned ${res.statusCode}: ${data.slice(0, 300)}`));
            return;
          }
          resolve(data);
        }, reject);
      },
    );
    configureUpstreamRequest(req);
    req.on('error', reject);
    req.end();
  });
}

function normalizeCatalog(raw: any): CopilotModelCatalog {
  const data = Array.isArray(raw) ? raw : raw?.data ?? raw?.models;
  if (!Array.isArray(data)) {
    throw new Error('Copilot /models response did not contain a model array');
  }
  return {
    object: 'list',
    data: data
      .filter((m: any) => typeof m?.id === 'string' || typeof m?.name === 'string')
      .map((m: any) => ({ ...m, id: String(m.id ?? m.name), object: m.object ?? 'model' })),
  };
}

export async function getCopilotModelCatalog(force = false, signal?: AbortSignal): Promise<CopilotModelCatalog> {
  signal?.throwIfAborted();
  const now = Date.now();
  if (!force && cached && now < cached.expiresAt) return cached.catalog;

  const token = await getCopilotToken();
  const baseUrl = getBaseUrl();
  const raw = await httpsGet(`${baseUrl}/models`, {
    Authorization: `Bearer ${token}`,
    'Editor-Version': 'vscode/1.104.1',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'User-Agent': 'GitHubCopilotChat/0.26.7',
  }, signal);
  signal?.throwIfAborted();
  const catalog = normalizeCatalog(JSON.parse(raw));
  const cacheMs = getProviderModelsCacheMs();
  cached = { catalog, expiresAt: cacheMs > 0 ? now + cacheMs : now };
  return catalog;
}

export function clearCopilotModelCatalogCache(): void {
  cached = null;
}
