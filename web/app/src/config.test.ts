// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyCatalogChanged } from '@hub/shared';
import { clearConfigCache, configFromResponses, useConfig } from './config';
afterEach(() => {
  cleanup();
  clearConfigCache();
  vi.unstubAllGlobals();
});
function ConfigProbe({ token }: { token: string }) {
  const config = useConfig(token);
  return createElement('div', null, config?.chat.models.map(model => createElement('span', { key: model.key }, model.label)));
}
describe('configFromResponses', () => {
  it('retains explicit capabilities for exact custom deployment IDs', () => {
    const capabilities = { narrator: { family: 'gpt-4o-mini-tts' as const, instructions: true, voices: ['coral'] } };
    const config = configFromResponses({ object: 'list', data: [] }, {
      tts: { models: ['narrator'], defaultModel: 'narrator', capabilities },
    });
    expect(config.tts.capabilities).toEqual(capabilities);
  });
  it('keeps the TTS model catalog separate from image models', () => {
    const cfg = configFromResponses({ object: 'list', data: [] }, {
      image: { models: ['gpt-image-2.5-flare'], defaultModel: 'gpt-image-2.5-flare' },
      tts: { models: ['gpt-4o-mini-tts', 'tts-next'], defaultModel: 'gpt-4o-mini-tts' },
    });
    expect(cfg.image).toEqual({ models: ['gpt-image-2.5-flare'], defaultModel: 'gpt-image-2.5-flare' });
    expect(cfg.tts).toEqual({ models: ['gpt-4o-mini-tts', 'tts-next'], defaultModel: 'gpt-4o-mini-tts' });
  });
  it('advertises native Azure AI Speech independently from Foundry TTS models', () => {
    const cfg = configFromResponses({ object: 'list', data: [] }, {
      image: { models: ['image-a'], defaultModel: 'image-a' },
      tts: { models: ['foundry-tts-a'], defaultModel: 'foundry-tts-a' },
      azureSpeech: {
        enabled: true,
        speechPath: '/api/tts/azure-speech',
      },
    });
    expect(cfg.tts.models).toEqual(['foundry-tts-a']);
    expect(cfg.azureSpeech).toEqual({
      enabled: true,
      speechPath: '/api/tts/azure-speech',
    });
  });
  it('carries the declared default effort only when it is offerable', () => {
    const row = (declared: unknown, levels: string[]) => ({ id: 'm', provider: 'p',
      supported_endpoints: [{ path: '/responses' as const, protocol: 'openai-responses' as const }],
      supported_reasoning_levels: levels, default_reasoning_level: declared });
    expect(configFromResponses({ object: 'list', data: [row('high', ['off', 'high'])] }, null)
      .chat.models[0].defaultReasoning).toBe('high');
    expect(configFromResponses({ object: 'list', data: [row('ultra', ['off', 'high'])] }, null)
      .chat.models[0].defaultReasoning).toBeUndefined();
  });
  it('reloads the authenticated model catalog after a catalog invalidation', async () => {
    const emptyModels = { object: 'list' as const, data: [] };
    const extra = { image: { models: [], defaultModel: '' } };
    let phase = 'initial';
    const fetchMock = vi.fn(async (url: string) => {
      if (phase === 'initial') return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? emptyModels : extra) };
      return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? {
        object: 'list',
        data: [{ id: 'deepseek-test', provider: 'self-host', supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }],
      } : extra) };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(createElement(ConfigProbe, { token: 'test-key' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/v1/models'))).toBe(true));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/image/config'))).toBe(true));
    expect(screen.queryByText('Self-Host / deepseek-test')).toBeNull();
    phase = 'updated';
    notifyCatalogChanged();
    await waitFor(() => expect(screen.getByText('Self-Host / deepseek-test')).toBeTruthy());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models')).length).toBeGreaterThanOrEqual(2);
  });
  it('reuses the in-memory catalog when another route mounts for the same token', async () => {
    const fetchMock = vi.fn(async (url: string) => ({ ok: true, status: 200,
      text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? { object: 'list', data: [
        { id: 'shared-model', provider: 'self-host', supported_endpoints: [{ path: '/chat/completions' }] },
      ] } : { image: { models: [] } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const firstRoute = render(createElement(ConfigProbe, { token: 'shared-key' }));
    await waitFor(() => expect(screen.getByText('Self-Host / shared-model')).toBeTruthy());
    firstRoute.unmount();
    render(createElement(ConfigProbe, { token: 'shared-key' }));
    expect(screen.getByText('Self-Host / shared-model')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models'))).toHaveLength(1);
  });
  it('shares one invalidation refresh across config consumers for the same token', async () => {
    const emptyModels = { object: 'list' as const, data: [] };
    const extra = { image: { models: [], defaultModel: '' } };
    let phase = 'initial';
    const fetchMock = vi.fn(async (url: string) => {
      if (phase === 'initial') return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? emptyModels : extra) };
      return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? {
        object: 'list',
        data: [{ id: 'deepseek-test', provider: 'self-host', supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }],
      } : extra) };
    });
    vi.stubGlobal('fetch', fetchMock);
    function ConfigProbes() {
      return createElement('div', null,
        createElement(ConfigProbe, { token: 'test-key' }),
        createElement(ConfigProbe, { token: 'test-key' }),
      );
    }
    render(createElement(ConfigProbes));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models'))).toHaveLength(1));
    phase = 'updated';
    notifyCatalogChanged();
    await waitFor(() => expect(screen.getAllByText('Self-Host / deepseek-test')).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models'))).toHaveLength(2);
  });
  it('coalesces focus and visibility invalidations into one config refresh', async () => {
    const emptyModels = { object: 'list' as const, data: [] };
    const extra = { image: { models: [], defaultModel: '' } };
    let phase = 'initial';
    const fetchMock = vi.fn(async (url: string) => {
      if (phase === 'initial') return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? emptyModels : extra) };
      return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/api/v1/models') ? {
        object: 'list',
        data: [{ id: 'deepseek-test', provider: 'self-host', supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }],
      } : extra) };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(createElement(ConfigProbe, { token: 'test-key' }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models'))).toHaveLength(1));
    expect(screen.queryByText('Self-Host / deepseek-test')).toBeNull();
    phase = 'updated';
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(screen.getByText('Self-Host / deepseek-test')).toBeTruthy());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/models'))).toHaveLength(2);
  });
  it('does not start concurrent refreshes and runs at most one trailing refresh', async () => {
    const emptyModels = { object: 'list' as const, data: [] };
    const extra = { image: { models: [], defaultModel: '' } };
    let modelRequests = 0;
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const fetchMock = vi.fn(async (url: string) => {
      if (!url.endsWith('/api/v1/models')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(extra) };
      }
      modelRequests += 1;
      if (modelRequests === 2) await refreshGate;
      return { ok: true, status: 200, text: async () => JSON.stringify(modelRequests === 1 ? emptyModels : {
        object: 'list',
        data: [{ id: 'deepseek-test', provider: 'self-host', supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }],
      }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(createElement(ConfigProbe, { token: 'test-key' }));
    await waitFor(() => expect(modelRequests).toBe(1));
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(modelRequests).toBe(2));
    fireEvent(document, new Event('visibilitychange'));
    fireEvent(window, new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(modelRequests).toBe(2);
    releaseRefresh();
    await waitFor(() => expect(modelRequests).toBe(3));
    await waitFor(() => expect(screen.getByText('Self-Host / deepseek-test')).toBeTruthy());
  });
  it('passes through the authenticated ComfyUI media capability without adding it to chat models', () => {
    const cfg = configFromResponses({ object: 'list', data: [] }, {
      image: { models: [], defaultModel: '' },
      comfyui: {
        enabled: true,
        capabilities: { pluginsManage: false, modelsManage: true },
        nativeSessionPath: '/api/comfyui/native/session',
        nativePath: '/comfyui/',
        protocol: 'comfyui-native',
      },
    });
    expect(cfg.chat.models).toEqual([]);
    expect(cfg.comfyui).toEqual({
      enabled: true,
      protocol: 'comfyui-native',
      nativeSessionPath: '/api/comfyui/native/session',
      nativePath: '/comfyui/',
      capabilities: { pluginsManage: false, modelsManage: true },
    });
  });
  it('keeps duplicate model ids selectable by provider', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [
        {
          id: 'shared-model',
          provider: 'copilot',
          supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
        },
        {
          id: 'shared-model',
          provider: 'self-host',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        },
      ],
    }, null);
    expect(cfg.chat.models).toEqual([
      {
        key: 'copilot:shared-model',
        provider: 'copilot',
        modelId: 'shared-model',
        endpoints: ['/responses'],
        reasoningOptions: [],
        label: 'Copilot / shared-model',
      },
      {
        key: 'self-host:shared-model',
        provider: 'self-host',
        modelId: 'shared-model',
        endpoints: ['/chat/completions'],
        reasoningOptions: [],
        label: 'Self-Host / shared-model',
      },
    ]);
    expect(cfg.chat.defaultModel).toBe('copilot:shared-model');
    expect(cfg.chat.modelEndpoints).toEqual({
      'copilot:shared-model': ['/responses'],
      'self-host:shared-model': ['/chat/completions'],
    });
    expect(cfg.chat.modelLabels).toEqual({
      'copilot:shared-model': 'Copilot / shared-model',
      'self-host:shared-model': 'Self-Host / shared-model',
    });
  });
  it('labels provider for single-provider model rows', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [
        {
          id: 'gemma-3-1b-it-qat-4bit',
          provider: 'self-host',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        },
      ],
    }, null);
    expect(cfg.chat.models).toEqual([
      {
        key: 'self-host:gemma-3-1b-it-qat-4bit',
        provider: 'self-host',
        modelId: 'gemma-3-1b-it-qat-4bit',
        endpoints: ['/chat/completions'],
        reasoningOptions: [],
        label: 'Self-Host / gemma-3-1b-it-qat-4bit',
      },
    ]);
    expect(cfg.chat.modelLabels).toEqual({
      'self-host:gemma-3-1b-it-qat-4bit': 'Self-Host / gemma-3-1b-it-qat-4bit',
    });
  });
  it('derives reasoning options from each model row instead of using fixed options', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [
        {
          id: 'claude-opus-4.8',
          provider: 'copilot',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
          capabilities: {
            supports: {
              reasoning_effort: ['low', 'medium', 'high', 'xhigh', 'max'],
            },
          },
        },
        {
          id: 'gemma-3',
          provider: 'self-host',
          supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
        },
      ],
    }, null);
    expect(cfg.chat.models.map((model) => ({
      key: model.key,
      reasoningOptions: model.reasoningOptions,
    }))).toEqual([
      {
        key: 'copilot:claude-opus-4.8',
        reasoningOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        key: 'self-host:gemma-3',
        reasoningOptions: [],
      },
    ]);
    expect(cfg.chat.modelDispatch['copilot:claude-opus-4.8'].reasoningOptions).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
  it('reads OpenAI Codex supported_reasoning_levels from the model row', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [{
        id: 'gpt-5.6-sol',
        provider: 'openai-codex',
        supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
        supported_reasoning_levels: [
          { effort: 'none', description: 'No reasoning' },
          { effort: 'low', description: 'Low reasoning' },
          { effort: 'medium', description: 'Medium reasoning' },
          { effort: 'high', description: 'High reasoning' },
          { effort: 'xhigh', description: 'Extra high reasoning' },
          { effort: 'max', description: 'Maximum reasoning' },
        ],
      }],
    }, null);
    expect(cfg.chat.models[0].reasoningOptions).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  });
  it('preserves upstream none as a real reasoning option', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [
        {
          id: 'qwen3.6-27b-fp8-mtp',
          provider: 'self-host',
          supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
          capabilities: {
            supports: {
              reasoning_effort: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
            },
          },
        },
      ],
    }, null);
    expect(cfg.chat.models[0].reasoningOptions).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  });
  it('keeps endpoint-specific reasoning and image capabilities for the API picker', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [{
        id: 'deepseek-v4',
        provider: 'self-host',
        supported_endpoints: [
          { path: '/chat/completions', protocol: 'openai-chat-completions' },
          { path: '/responses', protocol: 'openai-responses' },
        ],
        capabilities: {
          supports: {
            reasoning_effort: ['none', 'minimal', 'low'],
            reasoning_effort_by_endpoint: {
              '/chat/completions': ['none', 'minimal', 'low', 'max'],
              '/responses': ['none', 'minimal', 'low'],
            },
            input_images: true,
            input_images_by_endpoint: {
              '/chat/completions': true,
              '/responses': true,
            },
          },
        },
      }],
    }, null);
    expect(cfg.chat.models[0]).toEqual(expect.objectContaining({
      reasoningOptions: ['none', 'minimal', 'low'],
      reasoningOptionsByEndpoint: {
        '/chat/completions': ['none', 'minimal', 'low', 'max'],
        '/responses': ['none', 'minimal', 'low'],
      },
      supportsImagesByEndpoint: { '/chat/completions': true, '/responses': true },
    }));
    expect(cfg.chat.modelDispatch['self-host:deepseek-v4'].reasoningOptionsByEndpoint?.['/chat/completions'])
      .toEqual(['none', 'minimal', 'low', 'max']);
  });
  it('preserves an explicit empty endpoint reasoning list instead of using another API', () => {
    const cfg = configFromResponses({ object: 'list', data: [{
      id: 'endpoint-specific', provider: 'self-host', supported_endpoints: [
        { path: '/responses', protocol: 'openai-responses' },
        { path: '/chat/completions', protocol: 'openai-chat-completions' },
      ], capabilities: { supports: { reasoning_effort: ['high'], reasoning_effort_by_endpoint: {
        '/responses': [], '/chat/completions': ['high'],
      } } },
    }] }, null);
    expect(cfg.chat.models[0].reasoningOptionsByEndpoint?.['/responses']).toEqual([]);
    expect(cfg.chat.modelDispatch['self-host:endpoint-specific'].reasoningOptionsByEndpoint?.['/responses']).toEqual([]);
  });
  it('does not enable image upload for a plain text model without image metadata', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [{
        id: 'text-only-7b',
        provider: 'self-host',
        supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
      }],
    }, null);
    expect(cfg.chat.models[0].supportsImagesByEndpoint).toBeUndefined();
  });
  it('accepts top-level input_modalities when a provider omits capability image keys', () => {
    const cfg = configFromResponses({
      object: 'list',
      data: [{
        id: 'qwen3.8-flash-next',
        provider: 'self-host',
        supported_endpoints: [
          { path: '/chat/completions', protocol: 'openai-chat-completions' },
          { path: '/responses', protocol: 'openai-responses' },
        ],
        input_modalities: ['text', 'image'],
      }],
    }, null);
    expect(cfg.chat.models[0].supportsImagesByEndpoint).toEqual({
      '/chat/completions': true,
      '/responses': true,
    });
  });
});
