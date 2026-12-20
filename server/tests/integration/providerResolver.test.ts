import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCopilotModelCatalog } from '../../src/copilotModels';
import type { ApiKey } from '../../src/auth';

vi.mock('../../src/copilotModels', () => ({
  getCopilotModelCatalog: vi.fn(),
}));

vi.mock('../../src/openaiCodexAuth', () => ({
  OPENAI_CODEX_BASE_URL: 'https://chatgpt.com/backend-api/codex',
  hasOpenAiCodexCredentials: vi.fn(),
  getOpenAiCodexRequestHeaders: vi.fn(),
}));

let dataDir: string;

function writeCopilotCredentials(): void {
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: 'gh_test',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: '',
    adminPasswordHash: '',
  }));
}

function apiKey(providers: ApiKey['providers'] = {}): ApiKey {
  return {
    id: 'key_1',
    name: 'test',
    keyHash: 'hash',
    keyPrefix: 'cpx_test',
    createdAt: 1,
    lastUsedAt: null,
    enabled: true,
    providers,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-provider-resolver-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  (await import('../../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: 'http://127.0.0.1:8000/v1' });
  writeCopilotCredentials();
  vi.mocked(getCopilotModelCatalog).mockResolvedValue({
    object: 'list',
    data: [
      { id: 'shared-model', object: 'model', supported_endpoints: ['/chat/completions'] },
      { id: 'claude-sonnet-4.6', object: 'model', supported_endpoints: ['/v1/messages'] },
    ],
  });
  const codexAuth = await import('../../src/openaiCodexAuth');
  vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(false);
  vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'https://resource.example/openai/v1/models/gpt-6-luna') return jsonResponse({ id: 'gpt-6-luna' });
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'shared-model', object: 'model', max_model_len: 4096 },
          { id: 'gemma-3', object: 'model', max_model_len: 8192 },
        ],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  delete process.env.AZURE_OPENAI_ENDPOINT;
  delete process.env.AZURE_OPENAI_API_KEY;
  delete process.env.PROVIDER_MODELS_CACHE_MS;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  const catalog = await import('../../src/providerCatalog');
  catalog.clearProviderCatalogCache();
  try {
    const db = await import('../../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  rmSync(dataDir, { recursive: true, force: true });
});

describe('provider model resolution', () => {
  it('routes ChatGPT subscription models through the native Codex Responses endpoint', async () => {
    const codexAuth = await import('../../src/openaiCodexAuth');
    vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(true);
    vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({
      Authorization: 'Bearer access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/backend-api/codex/models')) {
        return jsonResponse({ models: [{ slug: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol' }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      requestedProvider: 'openai-codex',
      endpointKind: 'responses',
      body: { model: 'gpt-5.6-sol' },
      publicPath: '/api/openai-codex/v1/responses',
    })).resolves.toMatchObject({
      providerId: 'openai-codex',
      upstreamPath: '/responses',
      modelId: 'gpt-5.6-sol',
      protocol: 'openai-responses',
    });
  });

  it('routes the unscoped Codex Luna selector to canonical Azure and rejects it on scoped calls', async () => {
    (await import('../../src/serviceConfig')).saveServiceConfig({
      azureLlmEndpoint: 'https://resource.example/openai/v1',
      azureLlmKey: 'saved-key',
      azureLlmModels: ['gpt-6-luna'],
    });
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false, 'openai-codex': false }),
      requestedProvider: 'azure',
      endpointKind: 'responses',
      body: { model: 'gpt-6-luna' },
      publicPath: '/api/azure/v1/responses',
    })).resolves.toMatchObject({
      providerId: 'azure',
      modelId: 'gpt-6-luna',
      upstreamModelId: 'gpt-6-luna',
      upstreamPath: '/responses',
    });

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      endpointKind: 'responses',
      body: { model: 'gpt-6-luna-azure' },
      publicPath: '/api/v1/responses',
    })).resolves.toMatchObject({
      providerId: 'azure',
      modelId: 'gpt-6-luna',
      upstreamModelId: 'gpt-6-luna',
    });

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false, azure: false }),
      endpointKind: 'responses',
      body: { model: 'gpt-6-luna-azure' },
      publicPath: '/api/v1/responses',
    })).rejects.toMatchObject({ status: 403, code: 'provider_disabled' });

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      requestedProvider: 'azure',
      endpointKind: 'responses',
      body: { model: 'gpt-6-luna-azure' },
      publicPath: '/api/azure/v1/responses',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      endpointKind: 'chat',
      body: { model: 'gpt-6-luna-azure' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('routes public Chat Completions for ChatGPT subscription models through Codex Responses', async () => {
    const codexAuth = await import('../../src/openaiCodexAuth');
    vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(true);
    vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({
      Authorization: 'Bearer access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/backend-api/codex/models')) {
        return jsonResponse({ models: [{ slug: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol' }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      requestedProvider: 'openai-codex',
      endpointKind: 'chat',
      body: { model: 'gpt-5.6-sol', messages: [{ role: 'user', content: 'hi' }] },
      publicPath: '/api/openai-codex/v1/chat/completions',
    })).resolves.toMatchObject({
      providerId: 'openai-codex',
      upstreamPath: '/responses',
      modelId: 'gpt-5.6-sol',
      protocol: 'openai-chat-completions',
    });
  });

  it('selects the self-host endpoint that supports the requested route when model ids overlap', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    const { saveSelfHostEndpoint } = await import('../../src/selfHostEndpoints');
    const chatEndpoint = saveSelfHostEndpoint({ name: 'Chat endpoint', baseUrl: 'http://chat-endpoint.test/v1' });
    const responsesEndpoint = saveSelfHostEndpoint({ name: 'Responses endpoint', baseUrl: 'http://responses-endpoint.test/v1' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://chat-endpoint.test/v1/models' || url === 'http://responses-endpoint.test/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'shared-model', max_model_len: 4096 }] });
      }
      if (url === 'http://chat-endpoint.test/openapi.json') {
        return jsonResponse({ paths: { '/v1/chat/completions': {} } });
      }
      if (url === 'http://responses-endpoint.test/openapi.json') {
        return jsonResponse({ paths: { '/v1/responses': {} } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'openai-codex': false }),
      requestedProvider: 'self-host',
      endpointKind: 'responses',
      body: { model: 'shared-model' },
      publicPath: '/api/self-host/v1/responses',
    })).resolves.toMatchObject({
      providerId: 'self-host',
      endpointId: responsesEndpoint.id,
      upstreamBaseUrl: responsesEndpoint.baseUrl,
      upstreamPath: '/responses',
    });

    expect(chatEndpoint.id).not.toBe(responsesEndpoint.id);
  });

  it('chooses the first usable provider for unscoped compatibility routes', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/v1/chat/completions',
    })).resolves.toMatchObject({
      providerId: 'copilot',
      modelId: 'shared-model',
      upstreamModelId: 'shared-model',
      publicPath: '/api/v1/chat/completions',
      upstreamPath: '/chat/completions',
      protocol: 'openai-chat-completions',
    });
  });

  it('uses the next usable provider when an earlier provider is disabled', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false }),
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/v1/chat/completions',
    })).resolves.toMatchObject({
      providerId: 'self-host',
      upstreamPath: '/chat/completions',
    });
  });

  it('rejects Copilot-scoped routes when disconnected', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: '' }));
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      requestedProvider: 'copilot',
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/copilot/v1/chat/completions',
    })).rejects.toMatchObject({ status: 502, code: 'provider_unavailable' });
  });

  it('provider-scoped routes select the URL provider and never fall back', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      requestedProvider: 'self-host',
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/self-host/v1/chat/completions',
    })).resolves.toMatchObject({
      providerId: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      upstreamPath: '/chat/completions',
    });
  });

  it('reports disabled provider matches as provider_disabled', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 403, code: 'provider_disabled' });
  });

  it('rejects unknown URL providers before model lookup', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      requestedProvider: 'nope',
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/nope/v1/chat/completions',
    })).rejects.toMatchObject({ status: 404, code: 'provider_not_found' });
  });

  it('rejects endpoint-incompatible models', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'messages',
      body: { model: 'gemma-3' },
      publicPath: '/api/v1/messages',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('matches model ids exactly instead of trimming or normalizing them', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false }),
      endpointKind: 'chat',
      body: { model: ' gemma-3 ' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('does not let unavailable providers turn unknown unscoped models into provider_unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('vllm down');
    }));
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { model: 'not-in-any-known-catalog' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('reports disabled stale provider matches before unavailable for unscoped routes', async () => {
    process.env.PROVIDER_MODELS_CACHE_MS = '0';
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false }),
      endpointKind: 'chat',
      body: { model: 'gemma-3' },
      publicPath: '/api/v1/chat/completions',
    })).resolves.toMatchObject({ providerId: 'self-host' });

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('vllm down');
    }));

    await expect(resolveProviderRoute({
      apiKey: apiKey({ copilot: false, 'self-host': false }),
      endpointKind: 'chat',
      body: { model: 'gemma-3' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 403, code: 'provider_disabled' });
  });

  it('reports unavailable self-host provider routes after provider-scoped selection', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');

    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      requestedProvider: 'self-host',
      endpointKind: 'responses',
      body: { model: 'gemma-3' },
      publicPath: '/api/self-host/v1/responses',
    })).rejects.toMatchObject({ status: 400, code: 'provider_route_unavailable' });
  });
});

describe('configured default LLM model', () => {
  async function setDefault(model: string) {
    (await import('../../src/serviceConfig')).saveServiceConfig({ defaultLlmModel: model });
  }

  it('still rejects model-less requests when no default is configured', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { messages: [] },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'missing_model' });
  });

  it('routes model-less requests to the configured default', async () => {
    await setDefault('gemma-3');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { messages: [] },
      publicPath: '/api/v1/chat/completions',
    })).resolves.toMatchObject({ providerId: 'self-host', modelId: 'gemma-3', upstreamModelId: 'gemma-3' });
  });

  it('routes the reserved default selector case-insensitively to the configured default', async () => {
    await setDefault('gemma-3');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    for (const selector of ['default', 'Default', 'DEFAULT', ' default ']) {
      await expect(resolveProviderRoute({
        apiKey: apiKey(),
        endpointKind: 'chat',
        body: { model: selector },
        publicPath: '/api/v1/chat/completions',
      })).resolves.toMatchObject({ providerId: 'self-host', modelId: 'gemma-3' });
    }
  });

  it('keeps an explicit model selection over the configured default', async () => {
    await setDefault('gemma-3');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { model: 'shared-model' },
      publicPath: '/api/v1/chat/completions',
    })).resolves.toMatchObject({ modelId: 'shared-model' });
  });

  it('reports a configured default outside every catalog as model_not_allowed', async () => {
    await setDefault('retired-default-model');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { model: 'default' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('reports endpoint incompatibility for a chat-only configured default on responses', async () => {
    await setDefault('gemma-3');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'responses',
      body: {},
      publicPath: '/api/v1/responses',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });

  it('applies the configured default on provider-scoped routes too', async () => {
    await setDefault('gemma-3');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      requestedProvider: 'self-host',
      endpointKind: 'chat',
      body: { model: 'default' },
      publicPath: '/api/self-host/v1/chat/completions',
    })).resolves.toMatchObject({ providerId: 'self-host', modelId: 'gemma-3' });
  });

  it('matches a literal default model id exactly when no default is configured', async () => {
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    await expect(resolveProviderRoute({
      apiKey: apiKey(),
      endpointKind: 'chat',
      body: { model: 'default' },
      publicPath: '/api/v1/chat/completions',
    })).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });
});

describe('DeepSeek routing isolation', () => {
  it('prefers self-host for collisions while resolving the Codex selector to DeepSeek', async () => {
    const { saveServiceConfig } = await import('../../src/serviceConfig');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    saveServiceConfig({ deepseekApiKey: 'secret-deepseek' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://api.deepseek.com/models') return jsonResponse({ data: [{ id: 'shared-model', context_window: 8192 }] });
      if (url.endsWith('/openapi.json')) return jsonResponse({ paths: { '/v1/responses': {}, '/v1/chat/completions': {} } });
      if (url.endsWith('/models')) return jsonResponse({ data: [{ id: 'shared-model', max_model_len: 8192 }] });
      throw new Error(`unexpected ${url}`);
    }));
    const resolve = (model: string, providers: ApiKey['providers'] = {}, requestedProvider?: string) => resolveProviderRoute({ apiKey: apiKey(providers), endpointKind: 'responses', publicPath: '/api/v1/responses', body: { model }, requestedProvider });
    expect((await resolve('shared-model')).providerId).toBe('self-host');
    expect(await resolve('shared-model-deepseek')).toMatchObject({ providerId: 'deepseek', upstreamModelId: 'shared-model', upstreamPath: '/responses' });
    await expect(resolve('shared-model-deepseek', { deepseek: false })).rejects.toMatchObject({ status: 403, code: 'provider_disabled' });
    expect((await resolve('shared-model', {}, 'deepseek')).providerId).toBe('deepseek');
  });
});


describe('Codex provider-qualified selectors', () => {
  it('routes both Azure GPT selectors without fallback or weakening key permissions', async () => {
    const { saveServiceConfig } = await import('../../src/serviceConfig');
    const { resolveProviderRoute } = await import('../../src/providerResolver');
    saveServiceConfig({ azureLlmEndpoint: 'https://azure.example/openai/v1', azureLlmKey: 'azure-secret', azureLlmModels: ['gpt-6.1-sol', 'gpt-6-luna'] });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/models/')) return jsonResponse({ id: url.endsWith('gpt-6.1-sol') ? 'gpt-6.1-sol-2026-09-29' : 'gpt-6-luna-2026-09-22' });
      throw new Error(`unexpected ${url}`);
    }));
    const resolve = (model: string, providers: ApiKey['providers'] = {}) => resolveProviderRoute({ apiKey: apiKey(providers), endpointKind: 'responses', publicPath: '/api/v1/responses', body: { model } });
    for (const id of ['gpt-6.1-sol', 'gpt-6-luna']) {
      expect(await resolve(`azure/${id}`)).toMatchObject({ providerId: 'azure', modelId: id, upstreamModelId: id });
    }
    await expect(resolve('azure/gpt-6-luna', { azure: false })).rejects.toMatchObject({ status: 403, code: 'provider_disabled' });
    await expect(resolve('azure/missing')).rejects.toMatchObject({ status: 400, code: 'model_not_allowed' });
  });
});
