import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderCatalogState, ProviderModel } from '../src/providerCatalog';
import {
  buildProviderPreflightCases,
  normalizePreflightProfiles,
  reasoningEffortsForPreflightModel,
  runLlmPreflightCases,
} from '../src/preflightLlm';

let dataDir: string;
const originalDataDir = process.env.AI_PROXY_HUB_DATA_DIR;
const originalNearLimitFlag = process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-llm-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES = 'true';
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'gh_test' }));
});

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.AI_PROXY_HUB_DATA_DIR;
  else process.env.AI_PROXY_HUB_DATA_DIR = originalDataDir;
  if (originalNearLimitFlag === undefined) delete process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES;
  else process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES = originalNearLimitFlag;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Extract the content anchor from a near-limit preflight prompt body. */
function anchorFromInit(init?: RequestInit): string | null {
  try {
    const body = JSON.parse(String(init?.body ?? ''));
    const prompt = typeof body.input === 'string'
      ? body.input
      : typeof body.messages?.[0]?.content === 'string'
        ? body.messages[0].content
        : null;
    return prompt?.match(/Reply with exactly ([a-f0-9]{8})\.$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function responsesJsonFrame(text: string, inputTokens: number): Response {
  return new Response(JSON.stringify({
    output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: inputTokens },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function responsesSseFrame(text: string, inputTokens: number): Response {
  const frame = 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: text }) + '\n\n'
    + 'event: response.completed\ndata: '
    + JSON.stringify({
      type: 'response.completed',
      response: { id: 'resp_pf', status: 'completed', output: [], usage: { input_tokens: inputTokens } },
    }) + '\n\n';
  return new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function model(
  id: string,
  paths: Array<'/messages' | '/chat/completions' | '/responses'>,
  extra: Record<string, unknown> = {},
): ProviderModel {
  const protocol = {
    '/messages': 'anthropic-messages',
    '/chat/completions': 'openai-chat-completions',
    '/responses': 'openai-responses',
  } as const;
  return {
    id,
    object: 'model',
    provider: 'self-host',
    max_model_len: 131072,
    supported_endpoints: paths.map((path) => ({ path, protocol: protocol[path] })),
    ...extra,
  };
}

function selfHostState(
  models: ProviderModel[],
  routeAvailableEndpoints: string[] = ['/chat/completions', '/responses'],
): ProviderCatalogState {
  return {
    provider: 'self-host',
    configured: true,
    available: true,
    models,
    endpointDetails: [{
      id: 'spark',
      name: 'Spark',
      baseUrl: 'http://spark.test/v1',
      enabled: true,
      configured: true,
      discoveryState: 'ready',
      available: true,
      modelCount: models.length,
      models,
      routeAvailableEndpoints,
    }],
  };
}

describe('preflight provider profiles', () => {
  it('defaults Self-host to full and subscription providers to quick', () => {
    expect(normalizePreflightProfiles(undefined)).toEqual({
      'self-host': 'full',
      'openai-codex': 'quick',
      copilot: 'quick',
      deepseek: 'quick',
      azure: 'quick',
      gemini: 'quick',
    });
    expect(normalizePreflightProfiles({
      'self-host': 'quick',
      'openai-codex': 'full',
      copilot: 'invalid',
    })).toEqual({
      'self-host': 'quick',
      'openai-codex': 'full',
      copilot: 'quick',
      deepseek: 'quick',
      azure: 'quick',
      gemini: 'quick',
    });
    // Retired alias: stored snapshots and older clients still send 'extended'.
    expect(normalizePreflightProfiles({ 'self-host': 'extended' })['self-host']).toBe('full');
  });

  it('uses endpoint-specific reasoning as the source of truth', () => {
    const qwen = model('qwen3.8-27b-fp8', ['/chat/completions', '/responses'], {
      capabilities: {
        supports: {
          reasoning_effort: ['none', 'low', 'medium', 'xhigh'],
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['none', 'low', 'medium', 'xhigh'],
            '/responses': ['none', 'low', 'medium'],
          },
        },
      },
    });

    expect(reasoningEffortsForPreflightModel(qwen, '/chat/completions')).toEqual(['none', 'low', 'medium', 'xhigh']);
    expect(reasoningEffortsForPreflightModel(qwen, '/responses')).toEqual(['none', 'low', 'medium']);
  });
});

describe('preflight LLM case planning', () => {
  const qwen = model('qwen3.8-27b-fp8', ['/chat/completions', '/responses'], {
    capabilities: {
      supports: {
        reasoning_effort_by_endpoint: {
          '/chat/completions': ['none', 'low', 'medium', 'xhigh'],
          '/responses': ['none', 'low', 'medium'],
        },
      },
    },
  });

  it('keeps quick to representative scoped and unscoped stream smoke', () => {
    const cases = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'quick' }),
    );

    expect(cases).toHaveLength(9);
    expect(new Set(cases.map((row) => row.routeScope))).toEqual(new Set(['scoped', 'unscoped']));
    expect(new Set(cases.map((row) => row.stream))).toEqual(new Set([true, false]));
    expect(cases.every((row) => row.contextProfile === 'small')).toBe(true);
    expect(cases.some((row) => row.kind === 'near-limit')).toBe(false);
    expect(cases.some((row) => row.kind === 'long-prefill')).toBe(false);
    expect(cases.filter((row) => row.kind === 'switch-compat')).toEqual([
      expect.objectContaining({
        modelId: qwen.id,
        endpointPath: '/responses',
        routeScope: 'unscoped',
        stream: true,
      }),
    ]);
  });

  it('prefers GPT-6 Luna xhigh for OpenAI quick probes and keeps catalog defaults for self-host representative efforts', () => {
    const sol = {
      ...model('gpt-5.6-sol', ['/chat/completions', '/responses'], {
        supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'xhigh' }],
      }),
      provider: 'openai-codex' as const,
    };
    const legacyLuna = {
      ...model('gpt-5.6-luna', ['/chat/completions', '/responses'], {
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }],
      }),
      provider: 'openai-codex' as const,
    };
    const luna = {
      ...model('gpt-6-luna', ['/chat/completions', '/responses'], {
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }],
      }),
      provider: 'openai-codex' as const,
    };
    const deepseek = model('deepseek-v4-flash-0731', ['/chat/completions'], {
      default_reasoning_level: 'max',
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['medium', 'xhigh', 'max'],
          },
        },
      },
    });
    const defaultQwen = {
      ...qwen,
      default_reasoning_level: 'xhigh',
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['low', 'medium', 'xhigh'],
            '/responses': ['low', 'medium', 'xhigh'],
          },
        },
      },
    };
    const cases = buildProviderPreflightCases(
      [
        selfHostState([defaultQwen, deepseek]),
        {
          provider: 'openai-codex',
          configured: true,
          available: true,
          models: [sol, legacyLuna, luna],
        },
      ],
      normalizePreflightProfiles({
        'self-host': 'full',
        'openai-codex': 'quick',
      }),
    );

    const openAiRoutes = cases.filter((row) => row.provider === 'openai-codex');
    expect(new Set(openAiRoutes.map((row) => row.modelId))).toEqual(new Set(['gpt-6-luna']));
    expect(new Set(openAiRoutes.map((row) => row.reasoningEffort))).toEqual(new Set(['xhigh']));

    // Small stream probes keep the representative (default) effort, while the
    // expensive long-context probes use the cheapest advertised tier.
    const qwenStream = cases.filter((row) => row.provider === 'self-host'
      && row.modelId === defaultQwen.id && row.kind === 'stream');
    const deepseekStream = cases.filter((row) => row.provider === 'self-host'
      && row.modelId === deepseek.id && row.kind === 'stream');
    const qwenNearLimit = cases.filter((row) => row.provider === 'self-host'
      && row.modelId === defaultQwen.id && row.kind === 'near-limit');
    const deepseekNearLimit = cases.filter((row) => row.provider === 'self-host'
      && row.modelId === deepseek.id && row.kind === 'near-limit');
    expect(new Set(qwenStream.map((row) => row.reasoningEffort))).toEqual(new Set(['xhigh']));
    expect(new Set(deepseekStream.map((row) => row.reasoningEffort))).toEqual(new Set(['max']));
    expect(qwenNearLimit.map((row) => row.reasoningEffort)).toEqual(['low']);
    expect(deepseekNearLimit.map((row) => row.reasoningEffort)).toEqual(['medium']);
  });

  it('expands per-API reasoning and streaming but prefers Responses for one model-level near-limit case', () => {
    const cases = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const direct = cases.filter((row) => row.routeScope === 'direct');
    const chat = direct.filter((row) => row.endpointPath === '/chat/completions');
    const responses = direct.filter((row) => row.endpointPath === '/responses');

    expect(chat.filter((row) => row.kind === 'reasoning').map((row) => row.reasoningEffort)).toEqual([
      'medium', 'none',
    ]);
    expect(responses.filter((row) => row.kind === 'reasoning').map((row) => row.reasoningEffort)).toEqual([
      'medium', 'none',
    ]);
    expect(chat.filter((row) => row.kind === 'stream')).toHaveLength(1);
    expect(chat.filter((row) => row.kind === 'near-limit')).toHaveLength(0);
    expect(responses.filter((row) => row.kind === 'near-limit')).toHaveLength(1);
    expect(responses.filter((row) => row.kind === 'near-limit')[0]).toMatchObject({
      endpointPath: '/responses',
      stream: false,
      contextProfile: 'near-limit',
      contextTargetTokens: 124_006,
      contextWindowTokens: 131_072,
      label: 'qwen3.8-27b-fp8 · Responses · Near-limit context · 124,006 / 131,072 tokens',
    });
    // One extra through-Hub long-prefill probe (the 2026-08-27 regression
    // window): endpoint-direct capability probes never cross the Hub wall.
    // Its public-edge twin (2026-08-29) proves the same request survives the
    // Cloudflare-fronted origin real users reach.
    const longs = cases.filter((row) => row.kind === 'long-prefill');
    expect(longs).toEqual([
      expect.objectContaining({
        provider: 'self-host',
        modelId: 'qwen3.8-27b-fp8',
        endpointPath: '/responses',
        routeScope: 'unscoped',
        stream: true,
        contextProfile: 'near-limit',
        contextTargetTokens: 71_577,
        contextWindowTokens: 131_072,
        viaPublicEdge: false,
      }),
      expect.objectContaining({
        provider: 'self-host',
        modelId: 'qwen3.8-27b-fp8',
        endpointPath: '/responses',
        routeScope: 'unscoped',
        stream: true,
        contextProfile: 'near-limit',
        contextTargetTokens: 71_577,
        contextWindowTokens: 131_072,
        viaPublicEdge: true,
      }),
    ]);
    expect(longs[0].label)
      .toBe('qwen3.8-27b-fp8 · Responses · Long prefill via Hub (55% context) · 71,577 / 131,072 tokens');
    expect(longs[1].label)
      .toBe('qwen3.8-27b-fp8 · Responses · Long prefill via public edge (55% context) · 71,577 / 131,072 tokens');
    expect(longs[0].id).not.toContain('.public');
    expect(longs[1].id).toContain('.public.stream');
    expect(cases.filter((row) => row.routeScope !== 'direct')).toHaveLength(11);
    expect(cases).toHaveLength(20);
  });


  // The effort matrix is covered by the compatibility layer's declaration tests,
  // so a preflight run pings one representative effort and adds the off special
  // case only where the endpoint declares it. Spec 42, spec 60.
  it('probes one representative effort plus the declared off case', () => {
    const cases = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const reasoning = cases.filter((row) => row.routeScope === 'direct' && row.kind === 'reasoning');
    expect(reasoning.map((row) => `${row.endpointPath}:${row.reasoningEffort}`)).toEqual([
      '/chat/completions:medium', '/chat/completions:none',
      '/responses:medium', '/responses:none',
    ]);
  });

  it('omits long-context probes unless explicitly enabled', () => {
    process.env.PREFLIGHT_ENABLE_NEAR_LIMIT_PROBES = 'false';
    const cases = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    expect(cases.some((row) => row.kind === 'near-limit' || row.kind === 'long-prefill')).toBe(false);
  });

  it('probes no off case where the endpoint declares no none tier', () => {
    const noNone = model('qwen3.8-27b-nvfp4', ['/responses'], {
      default_reasoning_level: 'xhigh',
      capabilities: { supports: { reasoning_effort_by_endpoint: { '/responses': ['low', 'medium', 'xhigh'] } } },
    });
    const cases = buildProviderPreflightCases(
      [selfHostState([noNone])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    expect(cases.filter((row) => row.kind === 'reasoning').map((row) => row.reasoningEffort)).toEqual(['xhigh']);
  });

  it('uses the cheapest advertised effort for long-context probes and omits reasoning when none is advertised', () => {
    const qwenCheap = model('qwen3.8-27b-nvfp4', ['/responses'], {
      default_reasoning_level: 'xhigh',
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/responses': ['low', 'medium', 'xhigh'],
          },
        },
      },
    });
    const noReasoning = model('plain-llm', ['/responses']);
    const cases = buildProviderPreflightCases(
      [selfHostState([qwenCheap, noReasoning])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const nearLimitOf = (modelId: string) => cases.find((row) => row.provider === 'self-host'
      && row.modelId === modelId && row.kind === 'near-limit');
    const longPrefillsOf = (modelId: string) => cases.filter((row) => row.provider === 'self-host'
      && row.modelId === modelId && row.kind === 'long-prefill');

    // Advertised lists are low-to-high, so the first entry is the cheapest
    // tier: long-context probes take the cheap 'low', not the default xhigh.
    expect(nearLimitOf(qwenCheap.id)?.reasoningEffort).toBe('low');
    // Loopback + public-edge twin both carry the same cheap tier.
    expect(longPrefillsOf(qwenCheap.id).map((row) => row.reasoningEffort)).toEqual(['low', 'low']);
    expect(longPrefillsOf(qwenCheap.id)).toHaveLength(2);

    // No advertised reasoning -> the long-context probes send no reasoning
    // field at all (reasoningEffort is undefined, so the builder omits it).
    expect(nearLimitOf(noReasoning.id)?.reasoningEffort).toBeUndefined();
    expect(longPrefillsOf(noReasoning.id).map((row) => row.reasoningEffort)).toEqual([undefined, undefined]);
  });

  it('falls back from Responses to Chat Completions and then Messages for the model-level near-limit case', () => {
    const chatAndMessages = model('chat-model', ['/messages', '/chat/completions']);
    const messagesOnly = model('messages-model', ['/messages']);
    const cases = buildProviderPreflightCases(
      [selfHostState([chatAndMessages, messagesOnly])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );

    expect(cases.filter((row) => row.kind === 'near-limit').map((row) => ({
      modelId: row.modelId,
      endpointPath: row.endpointPath,
    }))).toEqual([
      { modelId: 'chat-model', endpointPath: '/chat/completions' },
      { modelId: 'messages-model', endpointPath: '/messages' },
    ]);
    // The Hub probe prefers the incident surface (/messages) over the near-limit
    // preference; every model probe has a loopback twin and a public-edge twin.
    expect(cases.filter((row) => row.kind === 'long-prefill').map((row) => ({
      modelId: row.modelId,
      endpointPath: row.endpointPath,
      routeScope: row.routeScope,
      stream: row.stream,
      viaPublicEdge: row.viaPublicEdge,
    }))).toEqual([
      { modelId: 'chat-model', endpointPath: '/messages', routeScope: 'unscoped', stream: true, viaPublicEdge: false },
      { modelId: 'chat-model', endpointPath: '/messages', routeScope: 'unscoped', stream: true, viaPublicEdge: true },
      { modelId: 'messages-model', endpointPath: '/messages', routeScope: 'unscoped', stream: true, viaPublicEdge: false },
      { modelId: 'messages-model', endpointPath: '/messages', routeScope: 'unscoped', stream: true, viaPublicEdge: true },
    ]);
  });



});

describe('preflight LLM execution', () => {
  it('reserves reasoning space for native Responses streams and still rejects incomplete results', async () => {
    const qwen = model('qwen3.8-flash-next', ['/responses']);
    const cases = buildProviderPreflightCases([selfHostState([qwen])], normalizePreflightProfiles({ 'self-host': 'quick' }));
    const selected = cases.filter(row => row.stream);
    expect(selected.length).toBeGreaterThan(0);
    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      return body.max_output_tokens >= 512
        ? responsesSseFrame('OK', 24)
        : new Response('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', upstream);
    const options = { hubBaseUrl: 'http://hub.test', hubApiKey: 'hub-key', selfHostEndpoints: [] };
    const checks = await runLlmPreflightCases(selected, options);
    expect(checks.every(row => row.status === 'pass')).toBe(true);
    for (const [, init] of upstream.mock.calls) expect(JSON.parse(String(init?.body)).max_output_tokens).toBe(512);
    upstream.mockImplementation(async () => new Response('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    const incomplete = await runLlmPreflightCases(selected, options);
    expect(incomplete.every(row => row.status === 'fail')).toBe(true);
  });

  it.each(['quick', 'full'] as const)('keeps Azure %s Chat Completions probes on max_completion_tokens', async (profile) => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ foundryImageEndpoint: 'https://azure.test', foundryImageKey: 'test-key' });
    const azureModel = model('gpt-6-luna', ['/chat/completions'], { provider: 'azure' });
    const cases = buildProviderPreflightCases([{
      provider: 'azure', configured: true, available: true, models: [azureModel],
    }], normalizePreflightProfiles({ azure: profile }))
      .filter(row => row.endpointPath === '/chat/completions' && row.contextProfile === 'small');
    expect(cases.length).toBeGreaterThan(0);
    const upstream = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_completion_tokens).toBe(16);
      expect(body).not.toHaveProperty('max_tokens');
      if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const checks = await runLlmPreflightCases(cases, {
      hubBaseUrl: 'http://hub.test', hubApiKey: 'hub-key', selfHostEndpoints: [],
    });
    expect(checks.every(row => row.status === 'pass')).toBe(true);
    expect(upstream).toHaveBeenCalledTimes(cases.length);
    (await import('../src/db')).closeDbForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('sends the long-prefill probe through the Hub unscoped route with the Hub key', async () => {
    const qwen = model('qwen3.8-27b-fp8', ['/chat/completions', '/responses']);
    const state = selfHostState([qwen]);
    const planned = buildProviderPreflightCases(
      [state],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const probe = planned.find((row) => row.kind === 'long-prefill');
    expect(probe).toBeTruthy();

    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init: any) => {
      calls.push({ url, init });
      return Promise.resolve(responsesSseFrame(anchorFromInit(init) ?? 'OK', 70_000));
    }));

    const results = await runLlmPreflightCases([probe!], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [{
        id: 'spark',
        name: 'Spark',
        baseUrl: 'http://spark.test/v1',
        apiKey: 'spark-key',
        enabled: true,
        hasApiKey: true,
        createdAt: 1,
        updatedAt: 1,
      }],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://hub.test/api/v1/responses');
    expect(calls[0].init.headers.Authorization).toBe('Bearer hub-key');
    expect(calls[0].init.body).toBeTruthy();
    expect(JSON.parse(calls[0].init.body)).toMatchObject({
      model: 'qwen3.8-27b-fp8',
      stream: true,
    });
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('pass');
    expect(results[0].reason).toContain('Long-prefill probe 71,577 estimated token(s)');
    expect(results[0].reason).toContain('upstream reported 70,000');
  });

  it('sends one short model-switch transcript probe through the Hub Responses route', async () => {
    const qwen = model('qwen3.8-27b-nvfp4', ['/responses']);
    const deepseek = model('deepseek-v4-flash-0731', ['/responses']);
    const planned = buildProviderPreflightCases(
      [selfHostState([qwen, deepseek])],
      normalizePreflightProfiles({ 'self-host': 'quick' }),
    );
    const switchProbes = planned.filter((row) => row.kind === 'switch-compat');
    const probe = switchProbes[0];
    expect(probe).toBeTruthy();
    expect(switchProbes).toHaveLength(1);
    expect(probe?.modelId).toBe(qwen.id);

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return responsesSseFrame('OK', 32);
    }));

    const [check] = await runLlmPreflightCases([probe!], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [],
    });

    expect(check.status).toBe('pass');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://hub.test/api/v1/responses');
    expect(calls[0].init?.headers).toMatchObject({
      Authorization: 'Bearer hub-key',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      model: qwen.id,
      instructions: 'You are Codex, a coding agent.',
      input: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: 'Keep the answer concise.' }],
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Earlier user turn.' }],
        },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'input_text', text: 'Earlier answer.' }],
        },
        {
          type: 'function_call_output',
          role: 'tool',
          call_id: 'preflight-switch-call',
          output: 'Earlier tool result.',
        },
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Reply with exactly OK.' }],
        },
      ],
      stream: true,
      max_output_tokens: 512,
    });
  });

  it('runs different physical endpoints in parallel, keeps each endpoint sequential, then runs route smoke', async () => {
    const qwen = model('qwen3.8-27b-fp8', ['/chat/completions'], {
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['medium'],
          },
        },
      },
    });
    const deepseek = model('deepseek-v4-flash', ['/chat/completions'], {
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['medium'],
          },
        },
      },
    });
    const state = selfHostState([qwen, deepseek]);
    state.endpointDetails = [
      { ...state.endpointDetails![0], id: 'spark', name: 'Spark · Qwen', modelCount: 1, models: [qwen] },
      { ...state.endpointDetails![0], id: 'spark1', name: 'Spark1 · DeepSeek', modelCount: 1, models: [deepseek] },
    ];
    const planned = buildProviderPreflightCases(
      [state],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const selected = [
      ...planned.filter((row) => row.routeScope === 'direct' && ['baseline', 'reasoning'].includes(row.kind)),
      planned.find((row) => row.kind === 'route' && row.routeScope === 'scoped' && !row.stream)!,
    ];
    const pending: Array<{
      url: string;
      resolve: (response: Response) => void;
    }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => new Promise<Response>((resolve) => {
      pending.push({ url, resolve });
    })));

    const run = runLlmPreflightCases(selected, {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [
        {
          id: 'spark',
          name: 'Spark · Qwen',
          baseUrl: 'http://spark.test/v1',
          apiKey: 'spark-key',
          enabled: true,
          hasApiKey: true,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 'spark1',
          name: 'Spark1 · DeepSeek',
          baseUrl: 'http://spark1.test/v1',
          apiKey: 'spark1-key',
          enabled: true,
          hasApiKey: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const ok = () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'OK' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending.map((call) => call.url)).toEqual([
      'http://spark.test/v1/chat/completions',
      'http://spark1.test/v1/chat/completions',
    ]);
    expect(pending.some((call) => call.url.startsWith('http://hub.test'))).toBe(false);

    pending[0].resolve(ok());
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url).toBe('http://spark.test/v1/chat/completions');

    pending[1].resolve(ok());
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(pending[3].url).toBe('http://spark1.test/v1/chat/completions');
    expect(pending.some((call) => call.url.startsWith('http://hub.test'))).toBe(false);

    pending[2].resolve(ok());
    pending[3].resolve(ok());
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    expect(pending[4].url).toBe('http://hub.test/api/self-host/v1/chat/completions');
    pending[4].resolve(ok());

    const checks = await run;
    expect(checks.map((row) => row.id)).toEqual(selected.map((row) => row.id));
    expect(checks.every((row) => row.status === 'pass')).toBe(true);
  });

  it('queues the long-prefill probe behind the near-limit probe on the same physical endpoint', async () => {
    const deepseek = model('deepseek-v4-flash', ['/responses'], { max_model_len: 1_048_576 });
    const state = selfHostState([deepseek]);
    const planned = buildProviderPreflightCases(
      [state],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const baseline = planned.find((row) => row.kind === 'baseline' && row.routeScope === 'direct')!;
    const nearLimit = planned.find((row) => row.kind === 'near-limit' && row.routeScope === 'direct')!;
    const longPrefill = planned.find((row) => row.kind === 'long-prefill')!;
    expect(baseline).toBeTruthy();
    expect(nearLimit).toBeTruthy();
    expect(longPrefill).toBeTruthy();

    const pending: Array<{ url: string; init: RequestInit | undefined; resolve: (response: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
      pending.push({ url, init, resolve });
    })));

    const run = runLlmPreflightCases([baseline, nearLimit, longPrefill], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [{
        id: 'spark',
        name: 'Spark',
        baseUrl: 'http://spark.test/v1',
        apiKey: 'spark-key',
        enabled: true,
        hasApiKey: true,
        createdAt: 1,
        updatedAt: 1,
      }],
    });
    // Baseline and heavy near-limit probes run on the endpoint lane; the Hub
    // long-prefill probe must stay queued until the near-limit probe finishes.
    // Each heavy probe echoes the content anchor embedded in its own prompt.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].url).toBe('http://spark.test/v1/responses');

    pending[0].resolve(responsesJsonFrame('OK', 100));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1].url).toBe('http://spark.test/v1/responses');

    pending[1].resolve(responsesJsonFrame(anchorFromInit(pending[1].init) ?? 'OK', 100));
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(pending[2].url).toBe('http://hub.test/api/v1/responses');
    expect(pending.slice(0, 2).every((call) => call.url.startsWith('http://spark.test'))).toBe(true);

    pending[2].resolve(responsesSseFrame(anchorFromInit(pending[2].init) ?? 'OK', 70_000));

    const checks = await run;
    expect(checks.every((row) => row.status === 'pass')).toBe(true);
  });

  it('runs light capability cases on the same endpoint concurrently, then serializes heavy probes in order', async () => {
    const qwen = model('qwen3.8-27b-fp8', ['/responses'], {
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/responses': ['none', 'medium', 'xhigh'],
          },
        },
      },
    });
    const state = selfHostState([qwen]);
    const planned = buildProviderPreflightCases(
      [state],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const pick = (kind: string, extra: (row: any) => boolean = () => true) =>
      planned.find((row) => row.kind === kind && row.routeScope === 'direct' && extra(row))!;
    const selected = [
      pick('baseline'),
      pick('reasoning', (row) => row.reasoningEffort === 'medium'),
      pick('reasoning', (row) => row.reasoningEffort === 'none'),
      pick('stream'),
      planned.find((row) => row.kind === 'near-limit')!,
      planned.find((row) => row.kind === 'long-prefill' && !row.viaPublicEdge)!,
    ];
    const pending: Array<{ url: string; init?: RequestInit; resolve: (response: Response) => void }> = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => new Promise<Response>((resolve) => {
      pending.push({ url, init, resolve });
    })));

    const run = runLlmPreflightCases(selected, {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [{
        id: 'spark',
        name: 'Spark',
        baseUrl: 'http://spark.test/v1',
        apiKey: 'spark-key',
        enabled: true,
        hasApiKey: true,
        createdAt: 1,
        updatedAt: 1,
      }],
    });

    // Only the baseline starts first: the reasoning/stream children and the
    // heavy probes all wait on it.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].url).toBe('http://spark.test/v1/responses');
    pending[0].resolve(responsesJsonFrame('OK', 100));

    // Once the baseline passes, the light children (representative effort, off,
    // and stream) launch together on the same physical endpoint — they were a
    // single serial lane before.
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    expect(pending.slice(1).map((call) => call.url)).toEqual([
      'http://spark.test/v1/responses',
      'http://spark.test/v1/responses',
      'http://spark.test/v1/responses',
    ]);
    // The effort probes resolve as JSON; the stream case needs the SSE
    // completion frame.
    pending[1].resolve(responsesJsonFrame('OK', 100));
    pending[2].resolve(responsesJsonFrame('OK', 100));
    pending[3].resolve(responsesSseFrame('OK', 100));

    // Heavy probes stay serialized per endpoint: near-limit first, then the
    // Hub long-prefill probe.
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    expect(pending[4].url).toBe('http://spark.test/v1/responses');
    pending[4].resolve(responsesJsonFrame(anchorFromInit(pending[4].init) ?? 'OK', 100));

    await vi.waitFor(() => expect(pending).toHaveLength(6));
    expect(pending[5].url).toBe('http://hub.test/api/v1/responses');
    pending[5].resolve(responsesSseFrame(anchorFromInit(pending[5].init) ?? 'OK', 70_000));

    const checks = await run;
    expect(checks.every((row) => row.status === 'pass')).toBe(true);
  });



  it('sends native reasoning shapes and validates stream and near-limit responses', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const qwen = model('qwen3.8-27b-fp8', ['/chat/completions', '/responses'], {
      max_model_len: 2048,
      capabilities: {
        supports: {
          reasoning_effort_by_endpoint: {
            '/chat/completions': ['medium', 'xhigh'],
            '/responses': ['medium', 'xhigh'],
          },
        },
      },
    });
    const planned = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const selected = [
      planned.find((row) => row.routeScope === 'direct' && row.endpointPath === '/chat/completions' && row.kind === 'reasoning' && row.reasoningEffort === 'medium'),
      planned.find((row) => row.routeScope === 'direct' && row.endpointPath === '/responses' && row.kind === 'reasoning' && row.reasoningEffort === 'medium'),
      planned.find((row) => row.routeScope === 'direct' && row.endpointPath === '/chat/completions' && row.kind === 'stream'),
      planned.find((row) => row.routeScope === 'direct' && row.endpointPath === '/responses' && row.kind === 'near-limit'),
    ].map((row) => ({ ...row!, prerequisiteCaseId: undefined }));

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.stream) {
        const streamBody = url.endsWith('/chat/completions')
          ? 'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":24}}\n\ndata: [DONE]\n\n'
          : 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":24}}}\n\n';
        return new Response(streamBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      const output = url.endsWith('/chat/completions')
        ? { choices: [{ message: { role: 'assistant', content: 'OK' } }] }
        : { output: [{ type: 'message', content: [{ type: 'output_text', text: anchorFromInit(init) ?? 'OK' }] }] };
      return new Response(JSON.stringify({ id: 'ok', ...output, usage: { input_tokens: 24 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    const checks = await runLlmPreflightCases(selected, {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [{
        id: 'spark',
        name: 'Spark',
        baseUrl: 'http://spark.test/v1',
        apiKey: 'spark-key',
        enabled: true,
        hasApiKey: true,
        createdAt: 1,
        updatedAt: 1,
      }],
    });

    expect(checks.every((row) => row.status === 'pass')).toBe(true);
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.map(([url]) => url)).toEqual([
      'http://spark.test/v1/chat/completions',
      'http://spark.test/v1/responses',
      'http://spark.test/v1/chat/completions',
      'http://spark.test/v1/responses',
    ]);
    const bodies = calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0].reasoning_effort).toBe('medium');
    expect(bodies[1].reasoning).toEqual({ effort: 'medium' });
    // Small Chat Completions probes retain the cheap 16-token cap. Native
    // Responses and near-limit probes reserve 512 tokens so default-on
    // thinking cannot exhaust the cap before producing answer text.
    expect(bodies[0].max_tokens).toBe(16);
    expect(bodies[1].max_output_tokens).toBe(512);
    expect(bodies[3].max_output_tokens).toBe(512);
    expect(bodies[2].stream).toBe(true);
    expect(String(bodies[3].input).length).toBeGreaterThan(3000);
    expect(calls.slice(0, 3).every(([, init]) => !('dispatcher' in (init ?? {})))).toBe(true);
    expect(calls[3][1]).toHaveProperty('dispatcher');
    expect(timeoutSpy.mock.calls.map(([timeoutMs]) => timeoutMs)).toEqual([
      120_000,
      120_000,
      120_000,
      20 * 60_000,
    ]);
  });


  it('includes the underlying transport cause in a failed probe reason', async () => {
    const qwen = model('qwen3.8-27b-fp8', ['/responses'], { max_model_len: 2048 });
    const planned = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const nearLimit = {
      ...planned.find((row) => row.kind === 'near-limit')!,
      prerequisiteCaseId: undefined,
    };
    const cause = Object.assign(new Error('Headers Timeout Error'), {
      name: 'HeadersTimeoutError',
      code: 'UND_ERR_HEADERS_TIMEOUT',
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), { cause }),
    ));

    const [check] = await runLlmPreflightCases([nearLimit], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [{
        id: 'spark',
        name: 'Spark',
        baseUrl: 'http://spark.test/v1',
        apiKey: 'spark-key',
        enabled: true,
        hasApiKey: true,
        createdAt: 1,
        updatedAt: 1,
      }],
    });

    expect(check.reason).toBe(
      'fetch failed: HeadersTimeoutError (UND_ERR_HEADERS_TIMEOUT): Headers Timeout Error',
    );
  });

  it('omits explicit output-token limits from OpenAI Codex preflight probes', async () => {
    const luna = {
      ...model('gpt-5.6-luna', ['/chat/completions', '/responses'], {
        supported_reasoning_levels: [{ effort: 'xhigh' }],
      }),
      provider: 'openai-codex' as const,
    };
    const planned = buildProviderPreflightCases(
      [{
        provider: 'openai-codex',
        configured: true,
        available: true,
        models: [luna],
      }],
      normalizePreflightProfiles({ 'openai-codex': 'quick' }),
    );
    const selected = planned.filter((row) => row.routeScope === 'scoped' && !row.stream);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const output = url.endsWith('/chat/completions')
        ? { choices: [{ message: { role: 'assistant', content: 'OK' } }] }
        : { output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] };
      return new Response(JSON.stringify(output), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));

    await runLlmPreflightCases(selected, {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [],
    });

    const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).not.toHaveProperty('max_output_tokens');
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(body).not.toHaveProperty('max_tokens');
    }
  });
});

describe('preflight near-limit content anchor and public edge', () => {
  const sparkEndpoint = {
    id: 'spark',
    name: 'Spark',
    baseUrl: 'http://spark.test/v1',
    apiKey: 'spark-key',
    enabled: true,
    hasApiKey: true,
    createdAt: 1,
    updatedAt: 1,
  };

  it('fails a near-limit probe whose reply does not echo the content anchor', async () => {
    const qwen = model('qwen3.8-27b-fp8', ['/responses'], { max_model_len: 2048 });
    const planned = buildProviderPreflightCases(
      [selfHostState([qwen])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const nearLimit = {
      ...planned.find((row) => row.kind === 'near-limit')!,
      prerequisiteCaseId: undefined,
    };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const prompt = JSON.parse(String(init?.body)).input;
      expect(prompt).toMatch(/Reply with exactly [a-f0-9]{8}\.$/);
      return responsesJsonFrame('OK', 2_040);
    }));

    const [check] = await runLlmPreflightCases([nearLimit], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [sparkEndpoint],
    });

    expect(check.status).toBe('fail');
    expect(check.reason).toContain('Content anchor not echoed');
  });

  it('plans a public-edge twin of the long-prefill probe and sends it to the public origin', async () => {
    const deepseek = model('deepseek-v4-flash', ['/responses'], { max_model_len: 1_048_576 });
    const planned = buildProviderPreflightCases(
      [selfHostState([deepseek])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const longs = planned.filter((row) => row.kind === 'long-prefill');
    expect(longs.map((row) => row.viaPublicEdge)).toEqual([false, true]);
    const publicCase = longs.find((row) => row.viaPublicEdge)!;
    expect(publicCase.label).toContain('Long prefill via public edge');
    expect(publicCase.id).toContain('.public.stream');

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return responsesSseFrame(anchorFromInit(init) ?? 'OK', 500_000);
    }));

    const results = await runLlmPreflightCases([publicCase], {
      hubBaseUrl: 'http://hub.test',
      hubPublicBaseUrl: 'https://ai-preview.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [sparkEndpoint],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://ai-preview.test/api/v1/responses');
    expect(calls[0].init?.headers).toMatchObject({ Authorization: 'Bearer hub-key' });
    expect(results[0].status).toBe('pass');
  });

  it('skips the public-edge probe when the instance has no public base URL', async () => {
    const deepseek = model('deepseek-v4-flash', ['/responses'], { max_model_len: 1_048_576 });
    const planned = buildProviderPreflightCases(
      [selfHostState([deepseek])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const publicCase = planned.find((row) => row.kind === 'long-prefill' && row.viaPublicEdge)!;
    expect(publicCase).toBeTruthy();

    const results = await runLlmPreflightCases([publicCase], {
      hubBaseUrl: 'http://hub.test',
      hubApiKey: 'hub-key',
      selfHostEndpoints: [sparkEndpoint],
    });

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('skipped');
    expect(results[0].reason).toBe('Skipped: no public base URL configured for this instance.');
  });

});

describe('preflight off-thinking probe', () => {
  // The off special case is the branch a declaration cannot prove: the request
  // must carry that API's standard off field, and a thinking block in the
  // response means the engine did not turn thinking off. Spec 60.
  // The id must match the physical endpoint the planner recorded for the row.
  const endpoint = {
    id: 'spark', name: 'Rebecca', baseUrl: 'http://rebecca.test/v1', apiKey: 'key',
    enabled: true, hasApiKey: true, createdAt: 1, updatedAt: 1,
  };
  const strata = model('qwen3.8-flash-next', ['/messages'], {
    max_model_len: 2048,
    capabilities: { supports: { reasoning_effort_by_endpoint: { '/messages': ['none', 'low'] } } },
  });

  it('sends the Anthropic disabled value and fails a response that still thinks', async () => {
    const planned = buildProviderPreflightCases(
      [selfHostState([strata], ['/messages'])],
      normalizePreflightProfiles({ 'self-host': 'full' }),
    );
    const off = planned.find((row) => row.kind === 'reasoning' && row.reasoningEffort === 'none')!;
    const thinking = { type: 'message', content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'OK' }] };
    const responses: Record<string, unknown>[] = [
      { content: [{ type: 'text', text: 'OK' }] },
      thinking as unknown as Record<string, unknown>,
    ];
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify(responses[call++]), { status: 200 })));
    const [passed] = await runLlmPreflightCases([{ ...off, prerequisiteCaseId: undefined }], {
      hubBaseUrl: 'http://hub.test', hubApiKey: 'k', selfHostEndpoints: [endpoint],
    });
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(body.thinking).toEqual({ type: 'disabled' });
    expect(body.output_config).toBeUndefined();
    expect(passed.status).toBe('pass');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(thinking), { status: 200 })));
    const [failed] = await runLlmPreflightCases([{ ...off, prerequisiteCaseId: undefined }], {
      hubBaseUrl: 'http://hub.test', hubApiKey: 'k', selfHostEndpoints: [endpoint],
    });
    expect(failed.status).toBe('fail');
    expect(failed.reason).toMatch(/thinking/i);
  });
});
