import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchAgentModels, agentEligibleEntries } from './agent';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchAgentModels + eligibility intersection', () => {
  it('returns self-host rows with web_search true', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ object: 'list', data: [
        { provider: 'self-host', id: 'Qwen3.8-8B-Instruct', web_search: true },
        { provider: 'self-host', id: 'Other', web_search: false },
      ], default_mode_enabled: true }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const discovery = await fetchAgentModels('token_1');
    expect(discovery).toEqual({
      defaultModeEnabled: true,
      data: [{ provider: 'self-host', id: 'Qwen3.8-8B-Instruct', web_search: true }],
    });
  });

  it('fails closed to Custom mode and an empty list on non-2xx or malformed responses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await fetchAgentModels('t')).toEqual({ defaultModeEnabled: false, data: [] });
  });

  it('intersects agent rows with the native catalog dispatch entries by exact provider/modelId', () => {
    const rows = [
      { provider: 'self-host', id: 'Qwen3.8-8B-Instruct', web_search: true },
      { provider: 'self-host', id: 'NotConfigured', web_search: true },
      { provider: 'copilot', id: 'Qwen3.8-8B-Instruct', web_search: true },
      { provider: 'self-host', id: 'DeepSeek-V4-0.2', web_search: false },
    ];
    const dispatch = {
      'self-host:Qwen3.8-8B-Instruct': { provider: 'self-host', modelId: 'Qwen3.8-8B-Instruct' },
      'self-host:DeepSeek-V4-0.2': { provider: 'self-host', modelId: 'DeepSeek-V4-0.2' },
    };
    expect(agentEligibleEntries(rows, dispatch)).toEqual([
      { key: 'self-host:Qwen3.8-8B-Instruct', catalogId: 'Qwen3.8-8B-Instruct', provider: 'self-host' },
    ]);
  });
});
