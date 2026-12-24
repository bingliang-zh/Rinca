import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROVIDER_ROUTE_METADATA, type ProviderCatalogState } from '../src/providerCatalog';
import {
  PI_AGENT_EXPECTED_POLICY_DIGEST,
  PI_AGENT_PREFLIGHT_CODEX_MODEL,
  PI_AGENT_PREFLIGHT_SMOKE_INPUT,
  piWebAgentNeedsHubProbeKey,
  resolvePiPreflightHubBaseUrl,
  runPiWebAgentChecks,
} from '../src/preflightPiWeb';

const TEST_INTERNAL_TOKEN = 'test-internal-token-0123456789abcdef';
const BRIDGE_BASE = 'http://pi-agent:4317';

/** SSE source list used by the passing smoke. */
const SAFE_SOURCE = { id: 'r1', title: 'Public page', url: 'https://httpbin.org/a' };

function sse(elements: unknown[]): string {
  return elements.map((element) => `data: ${JSON.stringify(element)}\n\n`).join('');
}

function healthBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    service: 'pi-agent',
    ready: true,
    versions: { bridge: '1.0.0', pi: '0.84.2', 'pi-web-access': '0.24.1' },
    policy_digest: PI_AGENT_EXPECTED_POLICY_DIGEST,
    tool_allowlist: ['web_search'],
    sdk_probe: { ok: true, tools: ['web_search'] },
    active_turns: 0,
    queue_depth: 0,
    ...overrides,
  };
}

function passingTurnEvents(): unknown[] {
  return [
    { type: 'web_search.started', query_count: 1 },
    { type: 'web_search.completed', result_count: 1, sources: [SAFE_SOURCE] },
    { type: 'output_text.delta', text: 'One short sentence. ' },
    {
      type: 'usage',
      input_tokens: 37,
      output_tokens: 12,
      cache_read_tokens: 3,
      cache_write_tokens: 0,
      model_calls: 2,
      search_calls: 1,
    },
    { type: 'response.completed' },
  ];
}

interface FakeFetchSpy {
  calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }>;
}

function makeFetch(options: {
  health?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  healthStatus?: number;
  turn?: (spy: FakeFetchSpy) => Promise<Response> | Response;
  probeSession?: (spy: FakeFetchSpy) => Promise<Response> | Response;
}): { fetchImpl: typeof fetch; spy: FakeFetchSpy } {
  const spy: FakeFetchSpy = { calls: [] };
  const fetchImpl = (async (input: any, init: any) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? '');
    const method = (init?.method ?? 'GET').toUpperCase();
    spy.calls.push({
      url,
      method,
      headers: { ...(init?.headers ?? {}) },
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    if (url.endsWith('/health')) {
      const status = options.healthStatus ?? 200;
      const body = JSON.stringify(options.health?.() ?? healthBody());
      return new Response(body, { status, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/probe-session')) {
      return options.probeSession?.(spy)
        ?? new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
    }
    if (url.endsWith('/turn')) {
      return options.turn?.(spy) ?? new Response(sse(passingTurnEvents()), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, spy };
}

function eligibleModel(endpointId: string): ProviderCatalogState['models'][number] {
  const model: ProviderCatalogState['models'][number] = {
    id: 'qwen3.8-27b-fp8',
    object: 'model',
    provider: 'self-host',
    supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
    capabilities: {
      supports: {
        input_images_by_endpoint: { '/chat/completions': true },
      },
    },
  };
  Object.defineProperty(model, PROVIDER_ROUTE_METADATA, {
    value: {
      baseUrl: 'http://vllm.local:8000/v1',
      apiKey: 'vllm-secret-key',
      endpointId,
      supportedEndpoints: ['/chat/completions'],
    },
    enumerable: false,
  });
  return model;
}

function statesWith(models: ProviderCatalogState['models']): ProviderCatalogState[] {
  return [{ provider: 'self-host', configured: true, available: true, models }];
}

function codexModel(): ProviderCatalogState['models'][number] {
  return {
    id: PI_AGENT_PREFLIGHT_CODEX_MODEL,
    object: 'model',
    provider: 'openai-codex',
    supported_endpoints: [
      { path: '/chat/completions', protocol: 'openai-chat-completions' },
      { path: '/responses', protocol: 'openai-responses' },
    ],
  };
}

function deepseekModel(): ProviderCatalogState['models'][number] {
  return {
    id: 'deepseek-v4-flash',
    object: 'model',
    provider: 'deepseek',
    supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
  };
}

function statusById(checks: Array<{ id: string; status: string }>): Record<string, string> {
  return Object.fromEntries(checks.map((check) => [check.id, check.status]));
}

async function runChecks(fetchImpl: typeof fetch, states: ProviderCatalogState[], options: {
  hubBaseUrl?: string;
  hubApiKey?: string;
} = {}): Promise<{
  checks: Array<{ id: string; group: string; label: string; parentId?: string; status: string; reason: string; durationMs: number }>;
  order: string[];
}> {
  const checks: Array<{ id: string; group: string; label: string; parentId?: string; status: string; reason: string; durationMs: number }> = [];
  const order: string[] = [];
  await runPiWebAgentChecks({
    states,
    ...options,
    fetchImpl,
    onStart: (node) => {
      order.push(`start:${node.id}`);
    },
    onResult: (check) => {
      order.push(`result:${check.id}`);
      checks.push(check);
    },
  });
  return { checks, order };
}

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-pi-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.PI_AGENT_INTERNAL_TOKEN = TEST_INTERNAL_TOKEN;
});

afterEach(async () => {
  try {
    (await import('../src/engineHardwareFrames')).closeAllEngineHardwareConnectionsForTests();
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Best-effort cleanup after a failed module import.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.PI_AGENT_INTERNAL_TOKEN;
  vi.stubEnv('HUB_ENGINE_LINK_PORT', '');
  rmSync(dataDir, { recursive: true, force: true });
});

async function makeEndpoint(): Promise<string> {
  const { saveSelfHostEndpoint } = await import('../src/selfHostEndpoints');
  const saved = saveSelfHostEndpoint({
    name: 'VLLM probe endpoint',
    baseUrl: 'http://vllm.local:8000/v1',
    apiKey: 'vllm-secret-key',
    enabled: true,
  });
  return saved.id;
}

/**
 * Register a paired device-compat endpoint like a live enrollment would: an
 * enrollment row with hardware binding plus the self-host row the Hub derives
 * from it. With HUB_ENGINE_LINK_PORT set, its record resolves to the Hub
 * loopback link, and endpoint resolution relays model traffic back through
 * /api/self-host/v1 authenticated by the caller's bearer.
 */
async function makePairedEndpoint(): Promise<string> {
  vi.stubEnv('HUB_ENGINE_LINK_PORT', '19193');
  const { engineInstanceConfig } = await import('../src/engineInstance');
  const link = engineInstanceConfig()!;
  const { getDb } = await import('../src/db');
  const enrollmentId = '0264b115-8527-4bbb-b586-21bc22676c7b';
  getDb().prepare(`INSERT INTO engine_enrollments
    (id, token_hash, name_hint, created_at, used_at, device_id)
    VALUES (?, ?, '', ?, ?, ?)`)
    .run(enrollmentId, `token-hash-${enrollmentId}`, Date.now(), Date.now(), enrollmentId);
  getDb().prepare(`INSERT INTO engine_devices (id, enrollment_id, name, platform, hardware_origin, hardware_hub_id)
    VALUES (?, ?, 'Paired Spark', 'Linux', 'http://100.64.0.9:8192', ?)`)
    .run(enrollmentId, enrollmentId, link.hubId);
  getDb().prepare('INSERT INTO self_host_endpoints (id, name, base_url, api_key, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
    .run(`engine:${enrollmentId}`, 'Paired Spark', 'http://100.64.0.9:8192', 'a'.repeat(64), Date.now(), Date.now());
  const { attachEngineHardware } = await import('../src/engineHardwareFrames');
  const socket = attachEngineHardware({ deviceId: enrollmentId, ownerId: enrollmentId }, 'fixture-device-token', () => {}, () => {});
  socket.receive(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: true,
    engines: [{ id: 'fixture', name: 'Fixture engine' }] }));
  return `engine:${enrollmentId}:fixture`;
}

describe('Pi web-agent preflight branch (spec 42)', () => {
  it('fails Health and skips all descendants when the required capability is not configured', async () => {
    delete process.env.PI_AGENT_INTERNAL_TOKEN;
    const { fetchImpl, spy } = makeFetch({});
    const { checks, order } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls).toEqual([]);
    expect(statusById(checks)).toEqual({
      'service.pi-agent.health': 'fail',
      'service.pi-agent.registration': 'skipped',
      'service.pi-agent.sdk': 'skipped',
      'service.pi-agent.smoke': 'skipped',
    });
    expect(checks[0].reason).toContain('capability is not configured');
    // Tree is emitted depth-first: parent health before children.
    expect(order.slice(0, 5)).toEqual([
      'start:service.pi-agent.health',
      'result:service.pi-agent.health',
      'start:service.pi-agent.registration',
      'result:service.pi-agent.registration',
      'start:service.pi-agent.sdk',
    ]);
  });

  it('fails Health and skips descendants when the bridge health endpoint is not ready', async () => {
    const { fetchImpl, spy } = makeFetch({
      health: () => ({ ok: false, ready: false }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    expect(statusById(checks)).toEqual({
      'service.pi-agent.health': 'fail',
      'service.pi-agent.registration': 'skipped',
      'service.pi-agent.sdk': 'skipped',
      'service.pi-agent.smoke': 'skipped',
    });
  });

  it('fails Health with an HTTP error status and skips descendants', async () => {
    const { fetchImpl, spy } = makeFetch({
      healthStatus: 503,
      health: () => ({ ok: true, ready: true }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    expect(statusById(checks)['service.pi-agent.health']).toBe('fail');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('continues to registration without health version metadata', async () => {
    const { fetchImpl } = makeFetch({ health: () => healthBody({ versions: undefined }) });
    const { checks } = await runChecks(fetchImpl, statesWith([]));

    expect(statusById(checks)['service.pi-agent.health']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.registration']).toBe('pass');
  });

  it('fails tool allowlist registration when the bridge exposes an unexpected tool', async () => {
    const { fetchImpl, spy } = makeFetch({
      health: () => healthBody({ tool_allowlist: ['web_search', 'read_file'] }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    expect(statusById(checks)['service.pi-agent.registration']).toBe('fail');
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('skipped');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails policy digest registration when the digest does not equal the pinned value', async () => {
    const { fetchImpl, spy } = makeFetch({
      // A well-formed 64-hex string that is NOT the pinned digest: equality,
      // not shape, is the check (review item #6).
      health: () => healthBody({ policy_digest: 'f'.repeat(64) }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    const registration = checks.find((row) => row.id === 'service.pi-agent.registration')!;
    expect(registration.status).toBe('fail');
    expect(registration.reason).toContain('digest');
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('skipped');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails the SDK check when the bridge startup SDK probe did not pass', async () => {
    const { fetchImpl, spy } = makeFetch({
      health: () => healthBody({ sdk_probe: { ok: false, tools: ['web_search'] } }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    expect(statusById(checks)['service.pi-agent.health']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.registration']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('SDK probe');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails registration when the SDK probe exposes an unexpected tool set', async () => {
    const { fetchImpl, spy } = makeFetch({
      health: () => healthBody({ sdk_probe: { ok: false, tools: ['read_file'] } }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel('ep')]));

    expect(statusById(checks)['service.pi-agent.health']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.registration']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.registration')?.reason).toContain('SDK probe tools');
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('skipped');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails the smoke when fewer than two model rounds or more than one search round occur', async () => {
    const epId = await makeEndpoint();
    const weakEvents = [
      { type: 'web_search.started', query_count: 1 },
      { type: 'web_search.completed', result_count: 1, sources: [SAFE_SOURCE] },
      { type: 'output_text.delta', text: 'Short. ' },
      { type: 'usage', input_tokens: 25, output_tokens: 6, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 2, search_calls: 3 },
      { type: 'response.completed' },
    ];
    const { fetchImpl } = makeFetch({
      turn: () => new Response(sse(weakEvents), { status: 200 }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    const smoke = checks.find((row) => row.id === 'service.pi-agent.smoke')!;
    expect(smoke.status).toBe('fail');
    expect(smoke.reason).toContain('search call');
  });

  it('fails SDK/model availability when no eligible self-host model exists', async () => {
    const { fetchImpl, spy } = makeFetch({});
    const { checks } = await runChecks(fetchImpl, statesWith([{
      id: 'llama-3.3-70b',
      object: 'model',
      provider: 'self-host',
      supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
    }]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`]);
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('fail');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('selects the first eligible self-host model before any Codex fallback, regardless of state order', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl, spy } = makeFetch({
      probeSession: (probeSpy) => {
        const body = JSON.parse(probeSpy.calls.at(-1)?.body ?? '{}');
        expect(body.model).toBe('qwen3.8-27b-fp8');
        expect(body.supportsImages).toBe(true);
        return new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
      },
      turn: (turnSpy) => {
        const body = JSON.parse(turnSpy.calls.at(-1)?.body ?? '{}');
        expect(body.provider).toBe('self-host');
        expect(body.model).toBe('qwen3.8-27b-fp8');
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    const { checks } = await runChecks(fetchImpl, [
      { provider: 'openai-codex', configured: true, available: true, models: [codexModel()] },
      ...statesWith([eligibleModel(epId)]),
    ], { hubBaseUrl: 'http://hub.test', hubApiKey: 'probe-key' });

    expect(statusById(checks)['service.pi-agent.sdk']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`, `${BRIDGE_BASE}/turn`]);
  });

  it('uses Responses for a Responses-only model in both SDK probe and smoke', async () => {
    const epId = await makeEndpoint();
    const model = eligibleModel(epId);
    model.supported_endpoints = [{ path: '/responses', protocol: 'openai-responses' }];
    model[PROVIDER_ROUTE_METADATA]!.supportedEndpoints = ['/responses'];
    const { fetchImpl, spy } = makeFetch({});
    const { checks } = await runChecks(fetchImpl, statesWith([model]));
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    const probe = JSON.parse(spy.calls.find(call => call.url.endsWith('/probe-session'))?.body ?? '{}');
    const turn = JSON.parse(spy.calls.find(call => call.url.endsWith('/turn'))?.body ?? '{}');
    expect(probe.apiEndpoint).toBe('/responses');
    expect(turn.api_endpoint).toBe('/responses');
    expect(turn.endpoint.apiEndpoint).toBe('/responses');
  });

  it('falls back to gpt-5.6-luna through the Hub Codex route when no self-host model is available', async () => {
    const { fetchImpl, spy } = makeFetch({
      probeSession: (probeSpy) => {
        const body = JSON.parse(probeSpy.calls.at(-1)?.body ?? '{}');
        expect(body).toEqual({
          baseUrl: 'http://hub.test/api/openai-codex/v1',
          model: PI_AGENT_PREFLIGHT_CODEX_MODEL,
          apiKey: 'probe-key',
          supportsImages: false,
          apiEndpoint: '/chat/completions',
        });
        return new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
      },
      turn: (turnSpy) => {
        const body = JSON.parse(turnSpy.calls.at(-1)?.body ?? '{}');
        expect(body.provider).toBe('openai-codex');
        expect(body.model).toBe(PI_AGENT_PREFLIGHT_CODEX_MODEL);
        expect(body.endpoint).toEqual({
          baseUrl: 'http://hub.test/api/openai-codex/v1',
          apiKey: 'probe-key',
          supportsImages: false,
          apiEndpoint: '/chat/completions',
        });
        expect(body.input).toBe(PI_AGENT_PREFLIGHT_SMOKE_INPUT);
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    const { checks } = await runChecks(fetchImpl, [{
      provider: 'openai-codex',
      configured: true,
      available: true,
      models: [codexModel()],
    }], { hubBaseUrl: 'http://hub.test', hubApiKey: 'probe-key' });

    expect(spy.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${BRIDGE_BASE}/health`,
      `POST ${BRIDGE_BASE}/probe-session`,
      `POST ${BRIDGE_BASE}/turn`,
    ]);
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('eligible openai-codex model gpt-5.6-luna');
  });

  it('smokes a paired device through the Hub relay with the probe key as bearer', async () => {
    const epId = await makePairedEndpoint();
    const model = eligibleModel(epId);
    const { fetchImpl, spy } = makeFetch({
      probeSession: (probeSpy) => {
        const body = JSON.parse(probeSpy.calls.at(-1)?.body ?? '{}');
        expect(body.baseUrl).toBe('http://ai-proxy-hub:4000/api/self-host/v1');
        expect(body.apiKey).toBe('probe-key');
        return new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
      },
      turn: (turnSpy) => {
        const body = JSON.parse(turnSpy.calls.at(-1)?.body ?? '{}');
        expect(body.provider).toBe('self-host');
        expect(body.model).toBe('qwen3.8-27b-fp8');
        expect(body.endpoint).toEqual({
          baseUrl: 'http://ai-proxy-hub:4000/api/self-host/v1',
          apiKey: 'probe-key',
          supportsImages: true,
          apiEndpoint: '/chat/completions',
        });
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    const { checks } = await runChecks(fetchImpl, statesWith([model]),
      { hubBaseUrl: 'http://hub.test', hubApiKey: 'probe-key' });
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('eligible self-host model qwen3.8-27b-fp8');
  });

  it('mints a Hub probe key when the only self-host candidate is a paired relay', async () => {
    const epId = await makePairedEndpoint();
    expect(piWebAgentNeedsHubProbeKey(statesWith([eligibleModel(epId)]))).toBe(true);
    // A direct (unpaired) device endpoint carries its own data token instead.
    const directId = await makeEndpoint();
    expect(piWebAgentNeedsHubProbeKey(statesWith([eligibleModel(directId)]))).toBe(false);
  });

  it('selects whichever configured provider the live catalog reports, without a static fallback list', async () => {
    // Codex configured but offline and DeepSeek configured and available: the
    // smoke must run on DeepSeek through its Hub route.
    const { fetchImpl, spy } = makeFetch({
      probeSession: (probeSpy) => {
        const body = JSON.parse(probeSpy.calls.at(-1)?.body ?? '{}');
        expect(body.baseUrl).toBe('http://hub.test/api/deepseek/v1');
        return new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
      },
      turn: (turnSpy) => {
        const body = JSON.parse(turnSpy.calls.at(-1)?.body ?? '{}');
        expect(body.provider).toBe('deepseek');
        expect(body.model).toBe('deepseek-v4-flash');
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    const { checks } = await runChecks(fetchImpl, [
      { provider: 'openai-codex', configured: true, available: false, models: [] },
      { provider: 'deepseek', configured: true, available: true, models: [deepseekModel()] },
    ], { hubBaseUrl: 'http://hub.test', hubApiKey: 'probe-key' });
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('pass');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('eligible deepseek model deepseek-v4-flash');
    expect(spy.calls.some((call) => call.url.endsWith('/turn'))).toBe(true);
  });

  it('maps the in-process loopback Hub URL to the Compose service for sidecar fallback traffic', () => {
    expect(resolvePiPreflightHubBaseUrl('http://127.0.0.1:4000')).toBe('http://ai-proxy-hub:4000');
    expect(resolvePiPreflightHubBaseUrl('http://hub.test:4000')).toBe('http://hub.test:4000');
  });

  it('fails the SDK check when the per-model SDK probe reports failure on the bridge', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl, spy } = makeFetch({
      probeSession: () => new Response(
        JSON.stringify({ ok: false, tools: [], error: 'session construction exploded' }),
        { status: 200 },
      ),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`]);
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('session construction exploded');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails the SDK check when the per-model probe exposes a divergent tool allowlist', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl, spy } = makeFetch({
      probeSession: () => new Response(
        JSON.stringify({ ok: true, tools: ['read_file'], registeredTools: ['web_search', 'read_file'] }),
        { status: 200 },
      ),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`]);
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('read_file');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('fails the SDK check when the per-model SDK probe route rejects the request', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl, spy } = makeFetch({
      probeSession: () => new Response(
        JSON.stringify({ error: { message: 'probe route unavailable' } }),
        { status: 501 },
      ),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    expect(spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`]);
    expect(statusById(checks)['service.pi-agent.sdk']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.sdk')?.reason).toContain('probe route unavailable');
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('skipped');
  });

  it('uses fresh conversation and turn ids when the smoke is run repeatedly', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl, spy } = makeFetch({
      turn: () => new Response(sse(passingTurnEvents()), { status: 200 }),
    });
    const states = statesWith([eligibleModel(epId)]);

    await runChecks(fetchImpl, states);
    await runChecks(fetchImpl, states);

    const turns = spy.calls
      .filter((call) => call.url === `${BRIDGE_BASE}/turn`)
      .map((call) => JSON.parse(call.body ?? '{}') as { conversation_id?: string; turn_id?: string });
    expect(turns).toHaveLength(2);
    expect(turns[0].conversation_id).toEqual(expect.any(String));
    expect(turns[0].turn_id).toEqual(expect.any(String));
    expect(turns[0].conversation_id).not.toBe(turns[1].conversation_id);
    expect(turns[0].turn_id).not.toBe(turns[1].turn_id);
  });

  it('passes a full lifecycle: health, registration, sdk, one smoke turn with safe evidence and snake_case usage', async () => {
    const epId = await makeEndpoint();
    const stateWithEndpoint = statesWith([eligibleModel(epId)]);
    const { fetchImpl, spy } = makeFetch({
      health: () => healthBody({ versions: { bridge: '1.0.0', pi: '1.5.2', 'pi-web-access': '0.47.0' } }),
      probeSession: (probeSpy) => {
        // Round-3 finding #4: the probe must carry the SELECTED eligible
        // self-host endpoint, not the startup placeholder.
        const call = probeSpy.calls[probeSpy.calls.length - 1];
        expect(call.method).toBe('POST');
        expect(call.headers.Authorization).toBe(`Bearer ${TEST_INTERNAL_TOKEN}`);
        expect(call.headers['Content-Type']).toContain('application/json');
        expect(JSON.parse(call.body ?? '{}')).toEqual({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'vllm-secret-key',
          supportsImages: true,
          apiEndpoint: '/chat/completions',
        });
        return new Response(JSON.stringify({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }), { status: 200 });
      },
      turn: (turnSpy) => {
        const call = turnSpy.calls[turnSpy.calls.length - 1];
        expect(call.headers.Authorization).toBe(`Bearer ${TEST_INTERNAL_TOKEN}`);
        expect(call.headers['x-principal-id']).toBe('preflight');
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    const { checks, order } = await runChecks(fetchImpl, stateWithEndpoint);

    expect(spy.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${BRIDGE_BASE}/health`,
      `POST ${BRIDGE_BASE}/probe-session`,
      `POST ${BRIDGE_BASE}/turn`,
    ]);
    expect(statusById(checks)).toEqual({
      'service.pi-agent.health': 'pass',
      'service.pi-agent.registration': 'pass',
      'service.pi-agent.sdk': 'pass',
      'service.pi-agent.smoke': 'pass',
    });

    const smoke = checks.find((row) => row.id === 'service.pi-agent.smoke')!;
    expect(smoke.reason).toContain('1 queried');
    expect(smoke.reason).toContain('1 safe source(s)');
    expect(smoke.reason).toContain('httpbin.org');
    expect(smoke.reason).toContain('37+12 tokens across 2 model call(s), 1 search call(s)');

    // Reasons must never leak the user query or result bodies.
    expect(smoke.reason).not.toContain('web_search to look up');
    expect(smoke.reason).not.toContain('One short sentence');
    expect(smoke.reason).not.toContain('Public page');

    // Progress tree is emitted before it is validated.
    expect(order).toEqual([
      'start:service.pi-agent.health', 'result:service.pi-agent.health',
      'start:service.pi-agent.registration', 'result:service.pi-agent.registration',
      'start:service.pi-agent.sdk', 'result:service.pi-agent.sdk',
      'start:service.pi-agent.smoke', 'result:service.pi-agent.smoke',
    ]);
  });

  it('only counts safe HTTP(S) sources as evidence and never surfaces unsafe hostnames', async () => {
    const epId = await makeEndpoint();
    const mixedEvents = [
      { type: 'web_search.started', query_count: 2 },
      {
        type: 'web_search.completed',
        result_count: 4,
        sources: [
          { id: 's1', url: 'https://httpbin.org/safe-a/b' },
          { id: 's2', url: 'http://127.0.0.1:9999/private' },
          { id: 's3', url: 'https://results.example/unsafe' },
          { id: 's4', url: 'https://httpbin.org/safe-c' },
        ],
      },
      { type: 'output_text.delta', text: 'Summary. ' },
      { type: 'usage', input_tokens: 40, output_tokens: 8, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 2, search_calls: 1 },
      { type: 'response.completed' },
    ];
    const { fetchImpl } = makeFetch({
      turn: () => new Response(sse(mixedEvents), { status: 200 }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    expect(statusById(checks)['service.pi-agent.smoke']).toBe('pass');
    const smoke = checks.find((row) => row.id === 'service.pi-agent.smoke')!;
    expect(smoke.reason).toContain('2 safe source(s)');
    expect(smoke.reason).toContain('httpbin.org');
    expect(smoke.reason).not.toContain('127.0.0.1');
    expect(smoke.reason).not.toContain('results.example');
  });

  it('fails the smoke when the bridge reports response.failed', async () => {
    const epId = await makeEndpoint();
    const failedEvents = [
      { type: 'web_search.started', query_count: 1 },
      { type: 'web_search.completed', result_count: 1, sources: [SAFE_SOURCE] },
      { type: 'response.failed', code: 'searxng_unreachable', retryable: true },
    ];
    const { fetchImpl } = makeFetch({
      turn: () => new Response(sse(failedEvents), { status: 200 }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));

    expect(statusById(checks)['service.pi-agent.smoke']).toBe('fail');
    expect(checks.find((row) => row.id === 'service.pi-agent.smoke')?.reason).toContain('searxng_unreachable');
  });

  it('fails the smoke when no terminal event arrives', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl } = makeFetch({
      turn: () => new Response(sse([
        { type: 'web_search.started', query_count: 1 },
        { type: 'web_search.completed', result_count: 1, sources: [SAFE_SOURCE] },
      ]), { status: 200 }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));
    expect(statusById(checks)['service.pi-agent.smoke']).toBe('fail');
  });

  it('fails the smoke when the bridge rejects the turn with an HTTP error', async () => {
    const epId = await makeEndpoint();
    const { fetchImpl } = makeFetch({
      turn: () => new Response(JSON.stringify({ error: { message: 'turn rejected' } }), { status: 429 }),
    });
    const { checks } = await runChecks(fetchImpl, statesWith([eligibleModel(epId)]));
    const smoke = checks.find((row) => row.id === 'service.pi-agent.smoke')!;
    expect(smoke.status).toBe('fail');
    expect(smoke.reason).toContain('turn rejected');
  });

  it('keeps concurrent runs isolated: each smoke carries its own internal token and evidence', async () => {
    const epId = await makeEndpoint();
    const states = statesWith([eligibleModel(epId)]);

    const first = makeFetch({
      turn: (turnSpy) => {
        expect(turnSpy.calls.at(-1)!.headers.Authorization).toBe(`Bearer ${TEST_INTERNAL_TOKEN}`);
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });
    process.env.PI_AGENT_INTERNAL_TOKEN = 'second-internal-token-fedcba9876543210';
    const second = makeFetch({
      turn: (turnSpy) => {
        expect(turnSpy.calls.at(-1)!.headers.Authorization).toBe('Bearer second-internal-token-fedcba9876543210');
        return new Response(sse(passingTurnEvents()), { status: 200 });
      },
    });

    const [a, b] = await Promise.all([
      runPiWebAgentChecks({ states, fetchImpl: first.fetchImpl, onResult: () => {} }),
      runPiWebAgentChecks({ states, fetchImpl: second.fetchImpl, onResult: () => {} }),
    ]);
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();

    // Each fake fetch only ever saw its own base/probe/turn traffic.
    expect(first.spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`, `${BRIDGE_BASE}/turn`]);
    expect(second.spy.calls.map((call) => call.url)).toEqual([`${BRIDGE_BASE}/health`, `${BRIDGE_BASE}/probe-session`, `${BRIDGE_BASE}/turn`]);
  });
});
