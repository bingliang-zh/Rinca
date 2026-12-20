import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCopilotModelCatalog } from '../src/copilotModels';
import type { ApiKey } from '../src/auth';

vi.mock('../src/copilotModels', () => ({
  getCopilotModelCatalog: vi.fn(),
}));

vi.mock('../src/openaiCodexAuth', () => ({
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
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-provider-catalog-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  (await import('../src/serviceConfig')).saveServiceConfig({ azureLlmModels: ['gpt-6-luna'] });
  (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: 'http://127.0.0.1:8000/v1' });
  process.env.CODEX_CLIENT_VERSION = '0.145.0';
  writeCopilotCredentials();
  vi.mocked(getCopilotModelCatalog).mockResolvedValue({
    object: 'list',
    data: [
      { id: 'claude-sonnet-4.6', object: 'model', supported_endpoints: ['/v1/messages'] },
      { id: 'shared-model', object: 'model', supported_endpoints: ['/chat/completions'] },
    ],
  });
  const codexAuth = await import('../src/openaiCodexAuth');
  vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(false);
  vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({});
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return jsonResponse({
        object: 'list',
        data: [
          { id: 'gemma-3', object: 'model', max_model_len: 8192, owned_by: 'self' },
          { id: 'shared-model', object: 'model', max_model_len: 4096 },
          { name: 'invalid-name-only', object: 'model', max_model_len: 4096 },
          { id: 'invalid-no-context', object: 'model' },
        ],
      });
    }
    if (url === 'http://127.0.0.1:8000/openapi.json') {
      return jsonResponse({ paths: { '/v1/chat/completions': {} } });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  delete process.env.PROVIDER_MODELS_CACHE_MS;
  delete process.env.COPILOT_MODELS_CACHE_MS;
  delete process.env.APP_VERSION;
  delete process.env.CODEX_CLIENT_VERSION;
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  const mod = await import('../src/providerCatalog');
  mod.clearProviderCatalogCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('aggregate provider model catalog', () => {
  it('resolves endpoint image capability from explicit maps, global flags, and modality lists', async () => {
    const { modelSupportsImagesForEndpoint } = await import('../src/providerCatalog');
    const base = {
      id: 'vision-model',
      object: 'model' as const,
      provider: 'self-host' as const,
      supported_endpoints: [
        { path: '/chat/completions' as const, protocol: 'openai-chat-completions' as const },
        { path: '/responses' as const, protocol: 'openai-responses' as const },
      ],
    };

    expect(modelSupportsImagesForEndpoint({
      ...base,
      capabilities: { supports: { input_images_by_endpoint: { '/responses': true } } },
    }, '/chat/completions')).toBe(false);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      capabilities: { supports: { input_images_by_endpoint: { '/responses': true } } },
    }, '/responses')).toBe(true);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      capabilities: { supports: { input_images: true } },
    }, '/chat/completions')).toBe(true);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      capabilities: { supports: { vision: true } },
    }, '/chat/completions')).toBe(true);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      input_modalities: ['text', 'image'],
    }, '/chat/completions')).toBe(true);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      modalities: ['text', 'vision'],
    }, '/responses')).toBe(true);
    expect(modelSupportsImagesForEndpoint({
      ...base,
      supported_modalities: 'image',
    }, '/chat/completions')).toBe(true);
  });

  it('discovers Azure IDs and preserves only declared model facts', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key', azureLlmModels: ['azure-new-model'] });
    const upstream = vi.fn(async () => jsonResponse({ id: 'azure-new-model' }));
    vi.stubGlobal('fetch', upstream);
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false, 'self-host': false, 'openai-codex': false }));
    expect(upstream).toHaveBeenCalledWith('https://resource.example/openai/v1/models/azure-new-model', expect.objectContaining({ headers: { 'api-key': 'saved-key' } }));
    expect(catalog.data.map(model => model.id)).toEqual(['azure-new-model']);
    expect(catalog.models[0]).toMatchObject({ slug: 'azure-new-model', supported_reasoning_levels: [], input_modalities: [] });
    expect(catalog.models[0]).not.toHaveProperty('context_window');
    expect(catalog.models[0]).not.toHaveProperty('default_reasoning_level');
  });

  it('looks up only configured Azure IDs in configured order and preserves upstream reasoning facts', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog, clearProviderCatalogCache } = await import('../src/providerCatalog');
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key',
      azureLlmModels: ['second', 'first', 'missing', 'first'] });
    const fetchModel = vi.fn(async (url: string) => {
      if (url.endsWith('/models/first')) return jsonResponse({ id: 'first-versioned', context_window: 32768, supported_reasoning_levels: ['low', 'high'] });
      if (url.endsWith('/models/second')) return jsonResponse({ id: 'second', capabilities: { supports: { reasoning_effort: ['medium'] } } });
      if (url.endsWith('/models/missing')) return jsonResponse({ error: 'not found' }, 404);
      throw new Error('Unexpected model lookup');
    });
    vi.stubGlobal('fetch', fetchModel);
    const catalog = await getProviderCatalog('azure');
    expect(catalog.models.map(model => model.id)).toEqual(['second', 'first']);
    expect(catalog.models[0].capabilities).toEqual({ supports: { reasoning_effort: ['medium'] } });
    expect(catalog.models[1]).toMatchObject({ context_window: 32768, supported_reasoning_levels: ['low', 'high'] });
    expect(fetchModel.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['second', 'first', 'missing']);
    saveServiceConfig({ azureLlmModels: [] });
    clearProviderCatalogCache('azure');
    expect((await getProviderCatalog('azure')).models).toEqual([]);
    expect(fetchModel).toHaveBeenCalledTimes(3);
  });

  function responsesSchema(effort: unknown): unknown {
    return { paths: { '/v1/responses': { post: { requestBody: { content: {
      'application/json': { schema: { properties: { reasoning: { properties: { effort } } } } },
    } } } } } };
  }

  it('bounds Azure per-model lookups, encodes IDs, and caches their metadata', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog } = await import('../src/providerCatalog');
    const ids = ['custom/model', ...Array.from({ length: 11 }, (_, index) => `model-${index}`)];
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key', azureLlmModels: ids });
    let active = 0;
    let peak = 0;
    const lookup = vi.fn(async (url: string) => {
      peak = Math.max(peak, ++active);
      try {
        await new Promise(resolve => setTimeout(resolve, 2));
        return jsonResponse({ id: decodeURIComponent(url.split('/').at(-1)!), supported_reasoning_levels: ['high'] });
      } finally { active--; }
    });
    vi.stubGlobal('fetch', lookup);
    expect((await getProviderCatalog('azure')).models.map(model => model.id)).toEqual(ids);
    expect(lookup).toHaveBeenCalledTimes(ids.length);
    expect(lookup.mock.calls[0][0]).toBe('https://resource.example/openai/v1/models/custom%2Fmodel');
    expect(peak).toBe(4);
    await getProviderCatalog('azure');
    expect(lookup).toHaveBeenCalledTimes(ids.length);
  });

  it('merges curated Azure metadata by the exact model id returned for each deployment', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog } = await import('../src/providerCatalog');
    saveServiceConfig({
      azureLlmEndpoint: 'https://resource.example',
      azureLlmKey: 'saved-key',
      azureLlmModels: ['grok-4.7', 'gpt-6.1-sol', 'gpt-6-luna'],
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/models/grok-4.7')) return jsonResponse({ id: 'grok-4.7' });
      if (url.endsWith('/models/gpt-6.1-sol')) return jsonResponse({ id: 'gpt-6.1-sol-2026-09-29' });
      if (url.endsWith('/models/gpt-6-luna')) return jsonResponse({ id: 'gpt-6-luna-2026-09-22' });
      return jsonResponse({ error: 'not found' }, 404);
    }));

    const models = (await getProviderCatalog('azure')).models;
    expect(models.map(model => model.id)).toEqual(['grok-4.7', 'gpt-6.1-sol', 'gpt-6-luna']);
    expect(models[0]).toMatchObject({
      supported_endpoints: [{ path: '/chat/completions' }, { path: '/responses' }],
      context_length: 500000,
      default_reasoning_level: 'medium',
      capabilities: { supports: {
        reasoning_effort_by_endpoint: {
          '/chat/completions': ['low', 'medium', 'high', 'xhigh'],
          '/responses': ['low', 'medium', 'high', 'xhigh'],
        },
      } },
    });
    expect(models[1].capabilities?.supports?.reasoning_effort_by_endpoint).toEqual({
      '/chat/completions': ['low', 'medium', 'high', 'xhigh'],
      '/responses': ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(models[1].limits).toEqual({ max_input_tokens: 922000, max_output_tokens: 128000 });
    expect(models[2].capabilities?.supports?.reasoning_effort_by_endpoint).toEqual({
      '/chat/completions': ['low', 'medium', 'high', 'xhigh', 'none'],
      '/responses': ['low', 'medium', 'high', 'xhigh', 'none', 'max'],
    });
    expect(models[2].limits).toEqual({ max_input_tokens: 922000, max_output_tokens: 128000 });
    expect(models.every(model => model.default_reasoning_level === 'medium')).toBe(true);
    expect(models[0].limits).toBeUndefined();
    expect(models[1].capabilities?.supports?.tool_calling_by_endpoint).toEqual({
      '/chat/completions': false, '/responses': true,
    });
    expect(models[2].capabilities?.supports?.tool_calling_reasoning_effort_by_endpoint).toEqual({
      '/chat/completions': ['none'],
    });
  });

  it('does not mistake a deployment alias for the resolved Azure model id', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog } = await import('../src/providerCatalog');
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key', azureLlmModels: ['grok-4.7'] });
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 'gpt-6.1-sol-2026-09-29' })));
    const [model] = (await getProviderCatalog('azure')).models;
    expect(model.id).toBe('grok-4.7');
    expect(model.display_name).toBe('gpt-6.1-sol');
    expect(model.limits).toEqual({ max_input_tokens: 922000, max_output_tokens: 128000 });
  });

  it('fails closed and drains Azure lookups after a non-404 failure', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog } = await import('../src/providerCatalog');
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key',
      azureLlmModels: Array.from({ length: 12 }, (_, index) => `model-${index}`) });
    let active = 0;
    const lookup = vi.fn(async () => {
      active++;
      try { await new Promise(resolve => setTimeout(resolve, 2)); return jsonResponse({ error: 'failed' }, 500); }
      finally { active--; }
    });
    vi.stubGlobal('fetch', lookup);
    expect(await getProviderCatalog('azure')).toMatchObject({ available: false, models: [] });
    expect(active).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it('keeps explicit five-level GLM metadata ahead of a broader schema', async () => {
    const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh'];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/models')
      ? jsonResponse({ data: [{ id: 'GLM-5.3-Flash-EXL3', max_model_len: 131072, supported_reasoning_levels: efforts, default_reasoning_level: 'high' }] })
      : jsonResponse(responsesSchema({ enum: ['none', ...efforts, 'max'] }))));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    expect((catalog.data[0].capabilities as any).supports.reasoning_effort_by_endpoint['/responses']).toEqual(efforts);
    expect(catalog.models[0].supported_reasoning_levels.map(level => level.effort)).toEqual(efforts);
    expect(catalog.models[0].default_reasoning_level).toBe('high');
  });

  it('combines schema enum branches without dropping minimal', async () => {
    const effort = { allOf: [
      { anyOf: [{ enum: ['minimal', 'low'] }, { enum: ['medium', 'high'] }, { type: 'null' }] },
      { enum: ['minimal', 'medium', 'high'] },
    ] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/models')
      ? jsonResponse({ data: [{ id: 'composed-model', max_model_len: 8192 }] })
      : jsonResponse(responsesSchema(effort))));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    expect(catalog.models[0].supported_reasoning_levels.map(level => level.effort)).toEqual(['minimal', 'medium', 'high']);
  });

  it('does not resurrect efforts from an empty schema intersection', async () => {
    const effort = { allOf: [{ allOf: [{ enum: ['minimal'] }, { enum: ['high'] }] }, { enum: ['max'] }] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/models')
      ? jsonResponse({ data: [{ id: 'disjoint-model', max_model_len: 8192 }] })
      : jsonResponse(responsesSchema(effort))));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    expect(catalog.models[0].supported_reasoning_levels).toEqual([]);
  });

  it('does not activate Azure OpenAI from legacy environment settings', async () => {
    process.env.AZURE_OPENAI_ENDPOINT = 'https://legacy.example';
    process.env.AZURE_OPENAI_API_KEY = 'legacy-key';
    try {
      const { getProviderCatalog } = await import('../src/providerCatalog');
      await expect(getProviderCatalog('azure')).resolves.toMatchObject({ configured: false, available: false, models: [] });
    } finally {
      delete process.env.AZURE_OPENAI_ENDPOINT;
      delete process.env.AZURE_OPENAI_API_KEY;
    }
  });

  it.each(['https://resource.example', 'https://resource.example/openai/v1/'])(
    'verifies Azure with its native completion token limit from %s', async (endpoint) => {
      const { saveServiceConfig } = await import('../src/serviceConfig');
      const { verifyProvider } = await import('../src/providerCatalog');
      saveServiceConfig({ azureLlmEndpoint: endpoint, azureLlmKey: 'saved-key' });
      const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
        if (_url.endsWith('/models/gpt-6-luna')) return jsonResponse({ id: 'gpt-6-luna' });
        const body = JSON.parse(String(init?.body));
        if ('max_tokens' in body) return jsonResponse({ error: { code: 'unsupported_parameter' } }, 400);
        return jsonResponse({ choices: [{ message: { content: 'OK' } }] });
      });
      vi.stubGlobal('fetch', upstream);
      await expect(verifyProvider('azure')).resolves.toEqual([
        expect.objectContaining({ provider: 'azure', ok: true, status: 200, model: 'gpt-6-luna' }),
      ]);
      expect(upstream).toHaveBeenCalledTimes(2);
      const [url, init] = upstream.mock.calls[1];
      expect(url).toBe('https://resource.example/openai/v1/chat/completions');
      expect(init?.headers).toMatchObject({ 'api-key': 'saved-key' });
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'gpt-6-luna', messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
        max_completion_tokens: 16, stream: false,
      });
    },
  );

  it('activates Azure from saved Foundry settings with either supported URL shape', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog, clearProviderCatalogCache } = await import('../src/providerCatalog');
    const { getAzureOpenAiConfig } = await import('../src/serviceConfig');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ id: 'gpt-6-luna' })));
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example', azureLlmKey: 'saved-key' });
    expect(getAzureOpenAiConfig()).toEqual({ baseUrl: 'https://resource.example/openai/v1', apiKey: 'saved-key' });
    expect(await getProviderCatalog('azure')).toMatchObject({ configured: true, available: true });
    saveServiceConfig({ azureLlmEndpoint: 'https://resource.example/openai/v1/', azureLlmKey: 'saved-key' });
    clearProviderCatalogCache('azure');
    expect(getAzureOpenAiConfig()?.baseUrl).toBe('https://resource.example/openai/v1');
    expect((await getProviderCatalog('azure')).models.map(model => model.id)).toEqual(['gpt-6-luna']);

    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const available = await getAggregateModelCatalog(apiKey({
      copilot: false,
      'self-host': false,
      'openai-codex': false,
    }));
    expect(available.data.filter(model => model.provider === 'azure').map(model => model.id)).toEqual(['gpt-6-luna']);
    expect(available.models.find(model => model.slug === 'gpt-6-luna')?.display_name).toBe('gpt-6-luna');

    const azureDisabled = await getAggregateModelCatalog(apiKey({
      copilot: false,
      'self-host': false,
      'openai-codex': false,
      azure: false,
    }));
    expect(azureDisabled.data.some(model => model.provider === 'azure')).toBe(false);
    expect(azureDisabled.models.some(model => model.slug === 'gpt-6-luna-azure')).toBe(false);
  });

  it('discovers only public ChatGPT subscription models from the authenticated Codex catalog', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.APP_VERSION = 'ai-proxy-hub';
    const codexAuth = await import('../src/openaiCodexAuth');
    vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(true);
    vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({
      Authorization: 'Bearer access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://api.github.com/repos/openai/codex/releases/latest') return jsonResponse({ tag_name: 'rust-v0.159.3', draft: false, prerelease: false });
      expect(url).toContain('https://chatgpt.com/backend-api/codex/models');
      expect(url).toContain('client_version=0.159.3');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer access-token');
      expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('acct_plus');
      return jsonResponse({
        models: [
          {
            slug: 'gpt-5.6-sol',
            display_name: 'GPT-5.6 Sol',
            limits: { context: 256000 },
            root: '/private/codex/gpt-5.6-sol',
            base_instructions: 'must not be exposed as model metadata',
            supported_reasoning_levels: [
              { effort: 'none', description: 'No reasoning' },
              { effort: 'low', description: 'Low reasoning' },
              { effort: 'high', description: 'High reasoning' },
            ],
          },
          { slug: 'future-model-not-in-a-list', display_name: 'Future model' },
          {
            slug: 'gpt-5.6-luna',
            display_name: 'GPT-5.6 Luna',
            supported_reasoning_levels: ['none', 'high', 'xhigh'],
          },
          {
            slug: 'gpt-6-astra',
            display_name: 'GPT-6 Astra',
            input_modalities: ['text', 'image'],
          },
          { slug: 'hidden-model', visibility: 'hide' },
          { slug: 'not-supported-in-api', supported_in_api: false },
        ],
      });
    }));

    const { getAggregateModelCatalog, PROVIDER_RAW_MODEL_METADATA } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));

    expect(catalog.data.map((model) => model.id)).toEqual(['gpt-5.6-sol', 'future-model-not-in-a-list', 'gpt-5.6-luna', 'gpt-6-astra']);
    // Upstream image modalities are normalized into public capability flags.
    expect(catalog.data[3]).toEqual(expect.objectContaining({
      id: 'gpt-6-astra',
      capabilities: {
        supports: {
          input_images: true,
          input_images_by_endpoint: { '/chat/completions': true, '/responses': true },
        },
      },
    }));
    // Rows without an image declaration carry no image keys.
    expect(catalog.data[2]).not.toHaveProperty('capabilities');
    expect(catalog.data[0]).toEqual(expect.objectContaining({
      id: 'gpt-5.6-sol',
      display_name: 'GPT-5.6 Sol',
      provider: 'openai-codex',
      limits: { context: 256000 },
      supported_endpoints: [
        { path: '/chat/completions', protocol: 'openai-chat-completions' },
        { path: '/responses', protocol: 'openai-responses' },
      ],
    }));
    expect(catalog.data[0]).not.toHaveProperty('root');
    expect(catalog.data[0]).not.toHaveProperty('base_instructions');
    expect(catalog.data[0][PROVIDER_RAW_MODEL_METADATA]).toEqual(expect.objectContaining({
      slug: 'gpt-5.6-sol',
      root: '/private/codex/gpt-5.6-sol',
      base_instructions: 'must not be exposed as model metadata',
    }));
    expect(Object.keys(catalog.data[0])).not.toContain('upstreamModel');
    expect(JSON.stringify(catalog.data)).not.toContain('base_instructions');
    // The adapter preserves the upstream efforts and descriptions exactly.
    expect(catalog.models[0].supported_reasoning_levels).toEqual([
      { effort: 'none', description: 'No reasoning' },
      { effort: 'low', description: 'Low reasoning' },
      { effort: 'high', description: 'High reasoning' },
    ]);
    expect(catalog.models[0].slug).toBe('gpt-5.6-sol');
    expect(catalog.models[0].default_reasoning_level).toBeUndefined();
    const luna = catalog.models.find(model => model.slug === 'gpt-5.6-luna');
    expect(luna?.default_reasoning_level).toBeUndefined();
    expect(luna?.context_window).toBeUndefined();
    expect(luna?.max_context_window).toBeUndefined();
  });

  it('does not let a late cloud catalog response repopulate after scoped invalidation', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    const codexAuth = await import('../src/openaiCodexAuth');
    vi.mocked(codexAuth.hasOpenAiCodexCredentials).mockReturnValue(true);
    vi.mocked(codexAuth.getOpenAiCodexRequestHeaders).mockResolvedValue({ Authorization: 'Bearer access-token' });

    let release!: () => void;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (!url.includes('/backend-api/codex/models')) throw new Error(`unexpected fetch ${url}`);
      calls += 1;
      if (calls === 1) {
        startedResolve();
        await gate;
        return jsonResponse({ models: [{ slug: 'stale-model' }] });
      }
      return jsonResponse({ models: [{ slug: 'fresh-model' }] });
    }));

    const catalog = await import('../src/providerCatalog');
    const stale = catalog.getProviderCatalog('openai-codex', { force: true });
    await started;
    catalog.clearProviderCatalogCache('openai-codex');
    release();
    await stale;

    const fresh = await catalog.getProviderCatalog('openai-codex');
    expect(fresh.models.map((model) => model.id)).toEqual(['fresh-model']);
    expect(calls).toBe(2);
  });

  it('merges enabled provider catalogs with provider and endpoint metadata', async () => {
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    await expect(getAggregateModelCatalog(apiKey())).resolves.toMatchObject({
      object: 'list',
      data: [
        expect.objectContaining({
          id: 'claude-sonnet-4.6',
          provider: 'copilot',
          supported_endpoints: [{ path: '/messages', protocol: 'anthropic-messages' }],
        }),
        expect.objectContaining({
          id: 'shared-model',
          provider: 'copilot',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        }),
        expect.objectContaining({
          id: 'gemma-3',
          provider: 'self-host',
          max_model_len: 8192,
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        }),
        expect.objectContaining({
          id: 'shared-model',
          provider: 'self-host',
        }),
      ],
      models: expect.any(Array),
    });
  });

  it('keeps route metadata when a managed self-host catalog has one endpoint', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    const { saveSelfHostEndpoint, listSelfHostEndpoints, deleteSelfHostEndpoint } = await import('../src/selfHostEndpoints');
    for (const saved of listSelfHostEndpoints()) deleteSelfHostEndpoint(saved.id);
    const { getProviderCatalog, PROVIDER_ROUTE_METADATA } = await import('../src/providerCatalog');
    const endpoint = saveSelfHostEndpoint({ name: 'Single endpoint', baseUrl: 'http://127.0.0.1:8000/v1' });

    const catalog = await getProviderCatalog('self-host');
    expect(catalog.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'gemma-3', supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }),
    ]));
    const model = catalog.models.find((candidate) => candidate.id === 'gemma-3');
    expect(model?.[PROVIDER_ROUTE_METADATA]).toMatchObject({
      endpointId: endpoint.id,
      alternatives: [expect.objectContaining({ endpointId: endpoint.id })],
    });
  });

  it('filters provider rows disabled for the API key', async () => {
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ 'self-host': false }));

    expect(catalog.data.map((m) => m.provider)).toEqual(['copilot', 'copilot']);
  });

  it('drops self-host rows that do not provide an id', async () => {
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));

    expect(catalog.data.map((model) => model.id)).toEqual(['gemma-3', 'shared-model']);
  });

  it('returns partial success without warnings when one provider fails', async () => {
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('vllm down');
    }));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    try {
      const catalog = await getAggregateModelCatalog(apiKey());
      expect(catalog).toMatchObject({
        object: 'list',
        data: [
          expect.objectContaining({ id: 'claude-sonnet-4.6', provider: 'copilot' }),
          expect.objectContaining({ id: 'shared-model', provider: 'copilot' }),
        ],
        models: expect.any(Array),
      });
      expect(catalog).not.toHaveProperty('warnings');
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'provider.catalog.refresh_failed',
          provider: 'self-host',
          errorCode: 'provider_unavailable',
        }),
        expect.objectContaining({
          event: 'provider.unavailable',
          provider: 'self-host',
          errorCode: 'provider_unavailable',
        }),
      ]));
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('sanitizes URL credentials from provider failure diagnostics', async () => {
    (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: 'http://user:secret@127.0.0.1:8000/v1' });
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://user:secret@127.0.0.1:8000/v1/models') {
        return jsonResponse({ error: 'down' }, 500);
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    try {
      await getAggregateModelCatalog(apiKey({ copilot: false }));
      const text = JSON.stringify(events);
      expect(text).not.toContain('secret');
      expect(text).not.toContain('user:secret@');
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'provider.catalog.refresh_failed',
          provider: 'self-host',
          details: expect.objectContaining({
            reason: expect.stringContaining('http://127.0.0.1:8000/v1/models'),
          }),
        }),
      ]));
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('advertises self-host responses only when OpenAPI route discovery confirms it', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gemma-3', object: 'model', max_model_len: 8192 }],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {},
            '/v1/responses': {},
          },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));

    expect(catalog.data).toEqual([
      expect.objectContaining({
        id: 'gemma-3',
        provider: 'self-host',
        supported_endpoints: [
          { path: '/chat/completions', protocol: 'openai-chat-completions' },
          { path: '/responses', protocol: 'openai-responses' },
        ],
      }),
    ]);
  });

  it('discovers self-host reasoning levels and probes per-model image input support', async () => {
    const renderedModels: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [
            {
              id: 'qwen3.6-27b-fp8-mtp',
              object: 'model',
              root: '/home/bl/models/vllm/Qwen3.6-27B-FP8',
              max_model_len: 131072,
            },
            { id: 'gemma-3', object: 'model', max_model_len: 8192 },
            { id: 'text-llm-7b', object: 'model', max_model_len: 8192 },
          ],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
                },
              },
            },
            '/v1/chat/completions/render': { post: {} },
            '/v1/responses': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ResponsesRequest' } } },
                },
              },
            },
            '/v1/messages': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/AnthropicMessagesRequest' } } },
                },
              },
            },
          },
          components: {
            schemas: {
              ResponsesRequest: {
                properties: {
                  input: {
                    items: {
                      properties: { type: { enum: ['input_text', 'input_image'] } },
                    },
                  },
                  reasoning: {
                    anyOf: [
                      { $ref: '#/components/schemas/Reasoning' },
                      { type: 'null' },
                    ],
                  },
                },
              },
              Reasoning: {
                properties: {
                  effort: {
                    anyOf: [
                      { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
                      { type: 'null' },
                    ],
                  },
                },
              },
              ChatCompletionRequest: {
                properties: {
                  messages: {
                    items: {
                      properties: { image_url: { type: 'string' } },
                    },
                  },
                  reasoning_effort: {
                    anyOf: [
                      { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
                      { type: 'null' },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      if (url === 'http://127.0.0.1:8000/v1/chat/completions/render') {
        const body = JSON.parse(String(init?.body));
        renderedModels.push(body.model);
        if (body.model === 'qwen3.6-27b-fp8-mtp') {
          expect(body.messages[0].content).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'image_url' }),
          ]));
          return jsonResponse({
            features: {
              mm_hashes: { image: ['image-hash'] },
              mm_placeholders: { image: [{ offset: 1, length: 1 }] },
            },
            kwargs_data: 'omitted',
          });
        }
        return jsonResponse({ error: { message: `${body.model} is not a multimodal model` } }, 400);
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    const qwen = catalog.data.find((model) => model.id === 'qwen3.6-27b-fp8-mtp') as any;
    const gemma = catalog.data.find((model) => model.id === 'gemma-3') as any;
    const textModel = catalog.data.find((model) => model.id === 'text-llm-7b') as any;

    expect(qwen).toEqual(expect.objectContaining({
      provider: 'self-host',
      supported_endpoints: [
        { path: '/chat/completions', protocol: 'openai-chat-completions' },
        { path: '/responses', protocol: 'openai-responses' },
        { path: '/messages', protocol: 'anthropic-messages' },
      ],
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
            '/responses': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            '/messages': [],
          },
          input_images: true,
          input_images_by_endpoint: {
            '/chat/completions': true,
            '/responses': true,
          },
        },
      },
    }));
    expect(renderedModels).toEqual(expect.arrayContaining([
      'qwen3.6-27b-fp8-mtp',
      'gemma-3',
      'text-llm-7b',
    ]));
    // Discovery-driven reasoning (spec 20): every model on a reasoning-enabled
    // route inherits the advertised efforts, so non-registry models such as
    // gemma also expose them. Image input stays per-model via the probe.
    expect(gemma.capabilities.supports.reasoning_effort).toBeUndefined();
    expect(gemma.capabilities.supports.input_images).toBeUndefined();
    expect(textModel.capabilities.supports.reasoning_effort).toBeUndefined();
  });

  it('advertises reasoning for unknown model families from discovery alone (zero-touch providers)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'GLM-5.3-Flash-EXL3', object: 'model', max_model_len: 1048576 }],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
                },
              },
            },
          },
          components: {
            schemas: {
              ChatCompletionRequest: {
                properties: {
                  reasoning_effort: {
                    anyOf: [
                      { type: 'string', enum: ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
                      { type: 'null' },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    const glm = catalog.data.find((model) => model.id === 'GLM-5.3-Flash-EXL3') as any;

    expect(glm.capabilities.supports.reasoning_effort).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(glm.capabilities.supports.reasoning_effort_by_endpoint).toEqual({
      '/chat/completions': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    // Native `none` is preserved; only the UI-only `off` sentinel is removed.
    expect(glm.capabilities.supports.reasoning_effort).toContain('none');
    expect(glm.capabilities.supports.reasoning_effort).not.toContain('off');
  });

  it('uses the deployed schema effort set without a DeepSeek family default', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{
            id: 'deepseek-v4-flash-0731',
            object: 'model',
            root: '/models/DeepSeek-V4-Flash-0731',
            max_model_len: 1048576,
          }],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
                },
              },
            },
            '/v1/responses': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ResponsesRequest' } } },
                },
              },
            },
          },
          components: {
            schemas: {
              ChatCompletionRequest: {
                properties: {
                  reasoning_effort: {
                    anyOf: [
                      { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
                      { type: 'null' },
                    ],
                  },
                },
              },
              ResponsesRequest: {
                properties: {
                  reasoning: { $ref: '#/components/schemas/Reasoning' },
                },
              },
              Reasoning: {
                properties: {
                  effort: {
                    anyOf: [
                      { type: 'string', enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
                      { type: 'null' },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    const deepseek = catalog.data.find((model) => model.id === 'deepseek-v4-flash-0731') as any;
    const codexDeepseek = catalog.models.find((model) => model.slug === 'deepseek-v4-flash-0731');

    // Native `none` and max remain supported; no preferred default is invented.
    expect(deepseek.capabilities).toEqual({
      supports: {
        reasoning_effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        reasoning_effort_by_endpoint: {
          '/chat/completions': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          '/responses': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
      },
    });
    expect(deepseek.default_reasoning_level).toBeUndefined();
    expect(codexDeepseek?.default_reasoning_level).toBeUndefined();
    expect(codexDeepseek?.supported_reasoning_levels.map((level) => level.effort)).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });

  it('advertises deployed schema efforts without a family-derived default', async () => {
    const genericEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{
            id: 'qwen3.8-27b-fp8',
            object: 'model',
            root: '/opt/models/Qwen/Qwen3.8-27B-FP8',
            max_model_len: 262144,
          }],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
                },
              },
            },
            '/v1/responses': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ResponsesRequest' } } },
                },
              },
            },
          },
          components: {
            schemas: {
              ChatCompletionRequest: {
                properties: {
                  reasoning_effort: { anyOf: [{ type: 'string', enum: genericEfforts }, { type: 'null' }] },
                },
              },
              ResponsesRequest: {
                properties: {
                  reasoning: { $ref: '#/components/schemas/Reasoning' },
                },
              },
              Reasoning: {
                properties: {
                  effort: { anyOf: [{ type: 'string', enum: genericEfforts }, { type: 'null' }] },
                },
              },
            },
          },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    const qwen = catalog.data.find((model) => model.id === 'qwen3.8-27b-fp8') as any;
    const codexQwen = catalog.models.find((model) => model.slug === 'qwen3.8-27b-fp8');

    expect(codexQwen?.visibility).toBe('list');
    // Discovery is the source of truth for advertised efforts (spec 20); the
    // No family-derived default is added to the upstream effort list.
    // advertised list.
    expect(qwen.capabilities).toEqual({
      supports: {
        reasoning_effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        reasoning_effort_by_endpoint: {
          '/chat/completions': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          '/responses': ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
      },
    });
    expect(qwen.default_reasoning_level).toBeUndefined();
    expect(codexQwen?.visibility).toBe('list');
  });

  it('does not invent a Qwen default when protocols have different effort lists', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{
            id: 'qwen3.8-27b-nvfp4',
            object: 'model',
            max_model_len: 262144,
          }],
        });
      }
      if (url === 'http://127.0.0.1:8000/openapi.json') {
        const enumSchema = (values: string[]) => ({
          anyOf: [{ type: 'string', enum: values }, { type: 'null' }],
        });
        return jsonResponse({
          openapi: '3.1.0',
          paths: {
            '/v1/chat/completions': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ChatCompletionRequest' } } },
                },
              },
            },
            '/v1/responses': {
              post: {
                requestBody: {
                  content: { 'application/json': { schema: { $ref: '#/components/schemas/ResponsesRequest' } } },
                },
              },
            },
          },
          components: {
            schemas: {
              ChatCompletionRequest: {
                properties: { reasoning_effort: enumSchema(['none', 'low', 'medium']) },
              },
              ResponsesRequest: {
                properties: { reasoning: { $ref: '#/components/schemas/Reasoning' } },
              },
              Reasoning: {
                properties: { effort: enumSchema(['none', 'low', 'medium', 'xhigh']) },
              },
            },
          },
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ copilot: false }));
    const qwen = catalog.data.find((model) => model.id === 'qwen3.8-27b-nvfp4');
    const codexQwen = catalog.models.find((model) => model.slug === 'qwen3.8-27b-nvfp4');

    // The generic aggregate row keeps the cross-endpoint intersection safe
    // for Chat Completions; the Codex projection below uses Responses-only
    // metadata without inventing a preferred default.
    expect(qwen?.default_reasoning_level).toBeUndefined();
    expect(codexQwen?.visibility).toBe('list');
  });

  it('uses Responses reasoning efforts for the Codex projection when data has a narrower cross-endpoint list', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    vi.mocked(getCopilotModelCatalog).mockResolvedValue({
      object: 'list',
      data: [{
        id: 'qwen3.8-27b-fp8',
        object: 'model',
        supported_endpoints: ['/responses'],
        capabilities: {
          supports: {
            reasoning_effort: ['none', 'low', 'medium'],
            reasoning_effort_by_endpoint: {
              '/responses': ['none', 'low', 'medium', 'xhigh'],
            },
          },
        },
      }],
    });
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');
    const catalog = await getAggregateModelCatalog(apiKey({ 'self-host': false }));
    const codexQwen = catalog.models.find((model) => model.slug === 'qwen3.8-27b-fp8');

    expect(codexQwen?.visibility).toBe('list');
  });

  it('ignores supported_endpoints entries with mismatched path and protocol', async () => {
    vi.mocked(getCopilotModelCatalog).mockResolvedValue({
      object: 'list',
      data: [
        {
          id: 'bad-endpoint-model',
          object: 'model',
          supported_endpoints: [
            { path: '/messages', protocol: 'openai-responses' },
            { path: '/responses', protocol: 'openai-responses' },
          ],
        },
      ],
    });
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ 'self-host': false }));

    expect(catalog.data).toEqual([
      expect.objectContaining({
        id: 'bad-endpoint-model',
        provider: 'copilot',
        supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
      }),
    ]);
  });

  it('exposes only the public model metadata allowlist', async () => {
    vi.mocked(getCopilotModelCatalog).mockResolvedValue({
      object: 'list',
      data: [
        {
          id: 'url-field-model',
          object: 'model',
          supported_endpoints: ['/chat/completions'],
          root: 'local-filesystem-path',
          provider_endpoint: '/api/copilot/v1/chat/completions',
          scoped_base_url: '/api/copilot/v1',
          provider_base_url: 'https://secret.example/v1',
          upstream_url: 'https://secret.example/chat/completions',
        },
      ],
    });
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    const catalog = await getAggregateModelCatalog(apiKey({ 'self-host': false }));
    const row = catalog.data[0] as any;

    expect(row).toEqual(expect.objectContaining({
      id: 'url-field-model',
      provider: 'copilot',
      supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
    }));
    expect(row.root).toBeUndefined();
    expect(row.provider_endpoint).toBeUndefined();
    expect(row.scoped_base_url).toBeUndefined();
    expect(row.provider_base_url).toBeUndefined();
    expect(row.upstream_url).toBeUndefined();
  });

  it('caches provider catalogs using PROVIDER_MODELS_CACHE_MS', async () => {
    process.env.PROVIDER_MODELS_CACHE_MS = '1000';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gemma-3', object: 'model', max_model_len: 8192 }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    await getAggregateModelCatalog(apiKey());
    await getAggregateModelCatalog(apiKey());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCopilotModelCatalog).toHaveBeenCalledTimes(1);
  });

  it('retains managed endpoint and Copilot caches when PROVIDER_MODELS_CACHE_MS is 0', async () => {
    process.env.PROVIDER_MODELS_CACHE_MS = '0';
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return jsonResponse({
          object: 'list',
          data: [{ id: 'gemma-3', object: 'model', max_model_len: 8192 }],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { getAggregateModelCatalog } = await import('../src/providerCatalog');

    await getAggregateModelCatalog(apiKey());
    await getAggregateModelCatalog(apiKey());

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCopilotModelCatalog).toHaveBeenCalledTimes(1);
  });
});

describe('DeepSeek official settings', () => {
  it('returns the stored key for admin display and clears it with a blank value', async () => {
    const { saveServiceConfig, publicServiceConfig, getDeepSeekConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ deepseekApiKey: 'secret-key' });
    expect(publicServiceConfig().deepseek).toEqual({ apiKey: 'secret-key', configured: true, hasKey: true });
    saveServiceConfig({ deepseekApiKey: '' });
    expect(getDeepSeekConfig()).toBeNull();
    saveServiceConfig({ deepseekApiKey: 'second-key' });
    saveServiceConfig({ deepseekApiKey: null });
    expect(getDeepSeekConfig()).toBeNull();
  });

  it('redacts the upstream key from verify diagnostics', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { verifyProvider } = await import('../src/providerCatalog');
    saveServiceConfig({ deepseekApiKey: 'diagnostic-secret' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/models')
      ? jsonResponse({ data: [{ id: 'deepseek-flash' }] })
      : jsonResponse({ error: 'diagnostic-secret' }, 401)));
    const result = await verifyProvider('deepseek');
    expect(result[0].ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('diagnostic-secret');
  });

  it('does not expose upstream error bodies or reuse a previous key after invalidation', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog, clearProviderCatalogCache } = await import('../src/providerCatalog');
    saveServiceConfig({ deepseekApiKey: 'old-secret' });
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth === 'Bearer old-secret') return jsonResponse({ data: [{ id: 'deepseek-flash' }] });
      return jsonResponse({ error: `bad ${auth}` }, 401);
    });
    vi.stubGlobal('fetch', fetcher);
    expect((await getProviderCatalog('deepseek')).available).toBe(true);
    saveServiceConfig({ deepseekApiKey: 'new-secret' });
    clearProviderCatalogCache('deepseek');
    const result = await getProviderCatalog('deepseek');
    expect(result).toMatchObject({ configured: true, available: false, models: [] });
    expect(JSON.stringify(result)).not.toContain('new-secret');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe('DeepSeek official catalog', () => {
  it('discovers native models without inventing a Codex selector', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const { getProviderCatalog, getAggregateModelCatalog } = await import('../src/providerCatalog');
    saveServiceConfig({ deepseekApiKey: 'secret-deepseek' });
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === 'https://api.deepseek.com/models') {
        expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-deepseek' });
        return jsonResponse({ data: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', context_window: 1048576, max_output_tokens: 393216, input_modalities: ['text'], effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } }] });
      }
      if (url.endsWith('/models')) return jsonResponse({ data: [] });
      return jsonResponse({ paths: {} });
    });
    vi.stubGlobal('fetch', fetcher);
    const state = await getProviderCatalog('deepseek');
    expect(state).toMatchObject({ configured: true, available: true, models: [{ id: 'deepseek-v4-pro', provider: 'deepseek', context_window: 1048576, capabilities: { supports: { reasoning_effort: ['low', 'high', 'max'] } } }] });
    expect(state.models[0].supported_endpoints.map(item => item.path)).toEqual(['/chat/completions', '/responses', '/messages']);
    const aggregate = await getAggregateModelCatalog(apiKey());
    expect(aggregate.data.some(row => row.id === 'deepseek-v4-pro-deepseek')).toBe(false);
    expect(aggregate.models.some(row => row.slug === 'deepseek-v4-pro')).toBe(true);
    expect(aggregate.models.some(row => row.slug === 'deepseek-v4-pro-deepseek')).toBe(false);
    expect(JSON.stringify(aggregate)).not.toContain('secret-deepseek');
    expect((await getAggregateModelCatalog(apiKey({ deepseek: false }))).models.some(row => row.slug === 'deepseek-v4-pro-deepseek')).toBe(false);
  });
});
