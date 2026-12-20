import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKey } from '../src/auth';

let dataDir: string;
let upstream: Server;
let upstreamUrl = '';
let multiModelMode = false;
let offline = false;
let verificationFailure = false;
let emptyModels = false;
let modelRequests = 0;

function apiKey(): ApiKey {
  return { id: 'test', name: 'test', keyHash: 'hash', keyPrefix: 'test', createdAt: 1, lastUsedAt: null, enabled: true, providers: {} };
}

beforeEach(async () => {
  vi.resetModules();
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-self-host-verify-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  upstream = createServer((req, res) => {
    if (offline) { res.statusCode = 503; res.end('{}'); return; }
    if (req.url === '/openapi.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ paths: multiModelMode
        ? { '/v1/chat/completions': {}, '/v1/responses': {} }
        : { '/v1/chat/completions': {} } }));
      return;
    }
    if (req.url === '/v1/models') {
      modelRequests += 1;
      res.setHeader('content-type', 'application/json');
      const data = emptyModels
        ? []
        : multiModelMode
        ? [
          { id: 'chat-only', max_model_len: 32768, supported_endpoints: ['/chat/completions'] },
          { id: 'responses-only', max_model_len: 32768, supported_endpoints: ['/responses'] },
        ]
        : [{ id: 'qwen3.6-27b', max_model_len: 32768 }];
      res.end(JSON.stringify({ data }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      if (verificationFailure) { res.statusCode = 422; res.end(JSON.stringify({ error: 'verification rejected' })); return; }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'verify', choices: [{ message: { content: 'OK' } }] }));
      return;
    }
    if (req.url === '/v1/responses' && req.method === 'POST') {
      if (verificationFailure) { res.statusCode = 422; res.end(JSON.stringify({ error: 'verification rejected' })); return; }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'verify-responses', output: [] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('missing upstream address');
  upstreamUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  vi.unstubAllGlobals();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  const catalog = await import('../src/providerCatalog');
  catalog.clearProviderCatalogCache();
  multiModelMode = false;
  offline = false;
  verificationFailure = false;
  emptyModels = false;
  modelRequests = 0;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('self-host catalog verification', () => {
  it('does not invalidate self-host discovery when another provider cache is cleared', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });

    await catalog.getProviderCatalog('self-host');
    expect(modelRequests).toBe(1);

    catalog.clearProviderCatalogCache('openai-codex');
    await catalog.getProviderCatalog('self-host');

    expect(modelRequests).toBe(1);
  });

  it('reports self-host checks only after a real probe and logs repeated refreshes', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Disabled Spark2', baseUrl: upstreamUrl, enabled: false });

    const initial = await catalog.getProviderCatalog('self-host');
    expect(initial.lastCheckedAt).toBeUndefined();

    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    try {
      await catalog.getProviderCatalog('self-host', { force: true });
      expect(events).toEqual([]);

      endpoints.saveSelfHostEndpoint({ id: saved.id, enabled: true });
      await catalog.getProviderCatalog('self-host', { force: true });
      expect(events.some((event) => event.event === 'provider.catalog.refresh_succeeded')).toBe(true);

      events.length = 0;
      await catalog.getProviderCatalog('self-host', { force: true });
      expect(events.some((event) => event.event === 'provider.catalog.refresh_succeeded')).toBe(true);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('commits individual detection to the shared catalog, including failure and recovery', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });
    const record = endpoints.getSelfHostEndpointRecord(saved.id)!;
    offline = true;
    expect((await catalog.getProviderCatalog('self-host')).available).toBe(false);
    offline = false;
    await catalog.detectSavedSelfHostEndpoint(saved.id);
    expect((await catalog.getProviderCatalog('self-host')).models.map(m => m.id)).toEqual(['qwen3.6-27b']);
    expect((await catalog.getAggregateModelCatalog(apiKey())).data.map(model => model.id)).toEqual(['qwen3.6-27b']);
    offline = true;
    await catalog.detectSavedSelfHostEndpoint(saved.id);
    expect(await catalog.getProviderCatalog('self-host')).toMatchObject({ available: false, models: [] });
    expect((await catalog.getAggregateModelCatalog(apiKey())).data).toEqual([]);
    offline = false;
    // Draft probes never replace committed state.
    expect((await catalog.detectSelfHostEndpoint(record)).ok).toBe(true);
    expect((await catalog.getProviderCatalog('self-host')).available).toBe(false);
  });

  it('distinguishes a successful empty discovery from an offline failure', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Empty Spark2', baseUrl: upstreamUrl });
    const record = endpoints.getSelfHostEndpointRecord(saved.id)!;
    emptyModels = true;

    await expect(catalog.detectSavedSelfHostEndpoint(saved.id)).resolves.toMatchObject({
      ok: true,
      available: false,
      discoveryState: 'empty',
      models: [],
    });
    await expect(catalog.detectSelfHostEndpoint(record)).resolves.toMatchObject({
      ok: true,
      available: false,
      discoveryState: 'empty',
      models: [],
    });

    offline = true;
    await expect(catalog.detectSavedSelfHostEndpoint(saved.id)).resolves.toMatchObject({
      ok: false,
      available: false,
      discoveryState: 'offline',
    });
  });

  it('does not create an endpoint from a legacy environment URL', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    process.env.SELF_HOST_BASE_URL = upstreamUrl;
    try {
      expect(endpoints.listSelfHostEndpoints()).toEqual([]);
      expect(endpoints.getSelfHostEndpointRecord('legacy:self-host')).toBeNull();
    } finally { delete process.env.SELF_HOST_BASE_URL; }
  });

  it('keeps disabled managed endpoints visible and never falls back to an environment URL', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl, enabled: false });
    process.env.SELF_HOST_BASE_URL = upstreamUrl;
    try {
      expect((await catalog.detectSavedSelfHostEndpoint(saved.id)).available).toBe(true);
      expect(await catalog.getProviderCatalog('self-host')).toMatchObject({ available: false, models: [], endpointDetails: [{ id: saved.id, enabled: false }] });
      endpoints.saveSelfHostEndpoint({ id: saved.id, enabled: true });
      expect((await catalog.getProviderCatalog('self-host')).models).toHaveLength(1);
    } finally { delete process.env.SELF_HOST_BASE_URL; }
  });

  it('shares verification results with parent diagnostics', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });
    await catalog.verifySelfHostEndpoint(endpoints.getSelfHostEndpointRecord(saved.id)!);
    expect((await catalog.getProviderCatalog('self-host')).endpointDetails?.[0].verification).toMatchObject({ ok: true, model: 'qwen3.6-27b' });
  });

  it('clears a stored verification after the endpoint goes offline', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });
    await catalog.verifySelfHostEndpoint(endpoints.getSelfHostEndpointRecord(saved.id)!);
    expect((await catalog.getProviderCatalog('self-host')).endpointDetails?.[0].verification).toMatchObject({ ok: true, model: 'qwen3.6-27b' });

    offline = true;
    await catalog.detectSavedSelfHostEndpoint(saved.id);
    expect((await catalog.getProviderCatalog('self-host')).endpointDetails?.[0].verification).toBeUndefined();
    expect((await catalog.getProviderCatalog('self-host')).endpointDetails?.[0]).toMatchObject({ discoveryState: 'offline', available: false });

    offline = false;
    await catalog.detectSavedSelfHostEndpoint(saved.id);
    expect((await catalog.getProviderCatalog('self-host')).endpointDetails?.[0].verification).toBeUndefined();
  });

  it('keeps healthy discovery when verification itself is rejected', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });
    verificationFailure = true;

    const result = await catalog.verifySelfHostEndpoint(endpoints.getSelfHostEndpointRecord(saved.id)!);

    expect(result).toMatchObject({ ok: false, status: 422, model: 'qwen3.6-27b' });
    expect(await catalog.getProviderCatalog('self-host')).toMatchObject({
      available: true,
      models: [expect.objectContaining({ id: 'qwen3.6-27b' })],
      endpointDetails: [{
        discoveryState: 'ready',
        available: true,
        verification: expect.objectContaining({ ok: false, status: 422 }),
      }],
    });
  });

  it('retains a healthy route when another endpoint goes offline', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const first = endpoints.saveSelfHostEndpoint({ name: 'Spark2 A', baseUrl: 'http://spark-a.test/v1' });
    const second = endpoints.saveSelfHostEndpoint({ name: 'Spark2 B', baseUrl: 'http://spark-b.test/v1' });
    let firstOffline = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('http://spark-a.test') && firstOffline) return new Response('{}', { status: 503 });
      if (url.endsWith('/openapi.json')) return new Response(JSON.stringify({ paths: { '/v1/chat/completions': {} } }));
      if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'shared-model', max_model_len: 32768 }] }));
      throw new Error(`unexpected fetch ${url}`);
    }));

    const initial = await catalog.getProviderCatalog('self-host', { force: true });
    expect(initial.models.map(model => model.id)).toEqual(['shared-model']);
    expect(initial.models[0][catalog.PROVIDER_ROUTE_METADATA]?.alternatives?.map(route => route.endpointId)).toEqual([first.id, second.id]);

    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    try {
      firstOffline = true;
      const degraded = await catalog.getProviderCatalog('self-host', { force: true });
      expect(degraded).toMatchObject({ available: true, models: [expect.objectContaining({ id: 'shared-model' })] });
      expect(degraded.endpointDetails).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, discoveryState: 'offline', available: false }),
        expect.objectContaining({ id: second.id, discoveryState: 'ready', available: true }),
      ]));
      expect(degraded.models[0][catalog.PROVIDER_ROUTE_METADATA]?.alternatives?.map(route => route.endpointId)).toEqual([second.id]);
      expect(events.some(event => event.event === 'provider.unavailable')).toBe(false);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('conservatively merges context and capabilities for duplicate model ids', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    endpoints.saveSelfHostEndpoint({ name: 'Spark2 A', baseUrl: 'http://spark-a.test/v1' });
    endpoints.saveSelfHostEndpoint({ name: 'Spark2 B', baseUrl: 'http://spark-b.test/v1' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/openapi.json')) {
        return new Response(JSON.stringify({ paths: { '/v1/chat/completions': {} } }));
      }
      if (url.endsWith('/models')) {
        const first = url.startsWith('http://spark-a.test');
        return new Response(JSON.stringify({ data: [{
          id: 'shared-model',
          max_model_len: first ? 32768 : 8192,
          supported_endpoints: ['/chat/completions'],
          capabilities: { supports: {
            reasoning_effort: first ? ['low', 'high'] : ['low'],
            reasoning_effort_by_endpoint: { '/chat/completions': first ? ['low', 'high'] : ['low'] },
            input_images: first,
            input_images_by_endpoint: { '/chat/completions': first },
            vision: first,
          } },
        }] }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const state = await catalog.getProviderCatalog('self-host', { force: true });
    const model = state.models[0];
    expect(model).toMatchObject({
      id: 'shared-model',
      max_model_len: 8192,
      capabilities: { supports: {
        reasoning_effort: ['low'],
        reasoning_effort_by_endpoint: { '/chat/completions': ['low'] },
      } },
    });
    expect((model.capabilities as any).supports.input_images).toBeUndefined();
    expect((model.capabilities as any).supports.input_images_by_endpoint).toBeUndefined();
    expect((model.capabilities as any).supports.vision).toBeUndefined();
    expect(model[catalog.PROVIDER_RAW_MODEL_METADATA]?.max_model_len).toBe(32768);
  });

  it('lets an aborted catalog waiter detach without cancelling a shared saved Detect', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: 'http://spark-shared.test/v1' });
    let markStarted!: () => void;
    let releaseModels!: () => void;
    const modelsStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    const modelsGate = new Promise<void>((resolve) => { releaseModels = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/openapi.json')) {
        return new Response(JSON.stringify({ paths: { '/v1/chat/completions': {} } }));
      }
      if (url.endsWith('/models')) {
        markStarted();
        await modelsGate;
        return new Response(JSON.stringify({ data: [{ id: 'shared-model', max_model_len: 16384 }] }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const controller = new AbortController();
    const preflightCatalog = catalog.getProviderCatalog('self-host', { force: true, signal: controller.signal });
    await modelsStarted;
    const savedDetect = catalog.detectSavedSelfHostEndpoint(saved.id);
    controller.abort(new DOMException('Preflight cancelled', 'AbortError'));

    await expect(preflightCatalog).rejects.toMatchObject({ name: 'AbortError' });
    releaseModels();
    await expect(savedDetect).resolves.toMatchObject({
      ok: true,
      discoveryState: 'ready',
      models: [{ id: 'shared-model', supportedEndpoints: ['/chat/completions'] }],
    });
    expect((await catalog.getProviderCatalog('self-host')).models.map(model => model.id)).toEqual(['shared-model']);
  });

  it('ignores a late detect result after the saved endpoint changes', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Spark2', baseUrl: upstreamUrl });
    let resolveStarted!: () => void;
    let releaseFirst!: () => void;
    const firstModelsStarted = new Promise<void>((resolve) => { resolveStarted = resolve; });
    let modelCalls = 0;
    let mode: 'old' | 'new' = 'old';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/openapi.json')) return new Response(JSON.stringify({ paths: { '/v1/chat/completions': {} } }));
      if (url.endsWith('/models')) {
        const call = ++modelCalls;
        const modelId = `${mode}-model`;
        if (call === 1) {
          const blocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
          resolveStarted();
          await blocked;
        }
        return new Response(JSON.stringify({ data: [{ id: modelId, max_model_len: 32768 }] }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const first = catalog.detectSavedSelfHostEndpoint(saved.id);
    await firstModelsStarted;
    mode = 'new';
    endpoints.saveSelfHostEndpoint({ id: saved.id, name: 'Updated Spark2' });
    await catalog.detectSavedSelfHostEndpoint(saved.id);
    releaseFirst();
    await first;

    expect((await catalog.getProviderCatalog('self-host')).models.map(model => model.id)).toEqual(['new-model']);
  });

  it('does not create an endpoint when an update targets an unknown id', async () => {
    const endpoints = await import('../src/selfHostEndpoints');

    expect(() => endpoints.saveSelfHostEndpoint({ id: 'missing', name: 'Unexpected', baseUrl: upstreamUrl }))
      .toThrow('endpoint not found');
  });

  it('detects models and performs an explicit end-to-end call', async () => {
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Qwen local', baseUrl: upstreamUrl, apiKey: 'test-secret' });
    const record = endpoints.getSelfHostEndpointRecord(saved.id);
    expect(record).not.toBeNull();

    const detected = await catalog.detectSelfHostEndpoint(record!);
    expect(detected.ok).toBe(true);
    expect(detected.models).toEqual([{ id: 'qwen3.6-27b', supportedEndpoints: ['/chat/completions'] }]);

    const verified = await catalog.verifySelfHostEndpoint(record!, { modelId: 'qwen3.6-27b' });
    expect(verified).toMatchObject({ ok: true, status: 200, model: 'qwen3.6-27b', endpoint: '/chat/completions' });
    expect(verified.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('verifies the requested model on a route that model actually supports', async () => {
    multiModelMode = true;
    const endpoints = await import('../src/selfHostEndpoints');
    const catalog = await import('../src/providerCatalog');
    const saved = endpoints.saveSelfHostEndpoint({ name: 'Multi-model local', baseUrl: upstreamUrl });
    const record = endpoints.getSelfHostEndpointRecord(saved.id);
    expect(record).not.toBeNull();

    const verified = await catalog.verifySelfHostEndpoint(record!, {
      modelId: 'chat-only',
      endpointPath: '/responses',
    });

    expect(verified).toMatchObject({ ok: true, status: 200, model: 'chat-only', endpoint: '/chat/completions' });
  });
});
