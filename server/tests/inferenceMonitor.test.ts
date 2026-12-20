import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { InferenceMonitor, parseUnifiedMetrics } from '../src/inferenceMonitor';
import { configFromEnv, createCompatServer } from '../../deploy/engine-compat/compat';

const endpoint = (overrides = {}) => ({
  id: 'dual', name: 'Dual Spark', baseUrl: 'http://engine.test/prefix/v1',
  apiKey: 'upstream-secret', enabled: true, targetIds: ['spark', 'spark2'], ...overrides,
});
const sample = (overrides: Record<string, unknown> = {}, sampledAt = 1000) => ({
  version: 1, backend: 'strata', sampled_at: new Date(sampledAt).toISOString(), phase: 'idle',
  running: 0, running_basis: 'solo-state', queued: 0, capacity: 1,
  decode: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null },
  prefill: { tokens_per_second: null, peak_60_seconds: null, basis: null, measured_at: null }, ...overrides,
});
const json = (body: unknown) => new Response(JSON.stringify(body));

describe('unified metrics', () => {
  it('consumes compat time and peaks without calculating engine rates', () => {
    const reading = sample({ phase: 'decoding', decode: { tokens_per_second: 5, peak_60_seconds: 12,
      basis: 'sliding-window', measured_at: new Date(1000).toISOString() } });
    expect(parseUnifiedMetrics(reading)).toMatchObject({ sampledAt: 1000, measurement: {
      decode: { value: 5 }, decodePeak: 12, prefillPeak: null } });
    expect(parseUnifiedMetrics({ ...reading, version: 2 })).toBeNull();
    expect(parseUnifiedMetrics({ engine: {}, live: {} })).toBeNull();
  });
});

describe('bounded endpoint sampler', () => {
  it('reads unified snapshots over the real compat HTTP boundary without requesting health', async () => {
    const upstream = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ engine: {}, live: { state: 'generating', tok_s: 42 } }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const config = configFromEnv({ COMPAT_PROFILE: 'strata', UPSTREAM_PORT: String((upstream.address() as {port: number}).port),
      STRATA_MODEL_CONTEXT_LENGTHS: '{"model":1024}', STRATA_IMAGE_INPUT_MODEL_IDS: '[]' });
    const compat = createCompatServer(config);
    await new Promise<void>((resolve) => compat.listen(0, '127.0.0.1', resolve));
    const monitor = new InferenceMonitor();
    try {
      const ep = endpoint({ baseUrl: `http://127.0.0.1:${(compat.address() as {port: number}).port}/v1`, apiKey: '' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const fetcher = vi.fn(fetch);
      await monitor.sample([ep], { fetch: fetcher });
      expect(monitor.slots([ep])[0]).toMatchObject({ state: 'fresh', decode: { value: 42 }, decodePeak: 42 });
      expect(fetcher.mock.calls.every(([url]) => !String(url).endsWith('/health'))).toBe(true);
    } finally {
      monitor.stop();
      await new Promise<void>((resolve) => compat.close(() => resolve()));
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('deduplicates bindings, preserves URL prefixes and sends only endpoint authorization', async () => {
    const monitor = new InferenceMonitor();
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer upstream-secret');
      return String(input).endsWith('/metrics') ? json(sample()) : json({ data: [{ id: 'public-model' }] });
    });
    await monitor.sample([endpoint(), endpoint()], { fetch: fetcher, now: () => 1000 });
    expect(fetcher.mock.calls.map(([url]) => String(url)).sort()).toEqual([
      'http://engine.test/prefix/metrics', 'http://engine.test/prefix/v1/models',
    ]);
    const slots = monitor.slots([endpoint()], 1000);
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatchObject({ endpointId: 'dual', targetIds: ['spark', 'spark2'], state: 'fresh',
      models: ['public-model'], sampledAt: 1000, lastAttemptAt: 1000 });
    expect(JSON.stringify(slots)).not.toMatch(/secret|engine.test|PRIVATE|output_tokens/);
  });

  it('retains cached rates through stale and unavailable states, invalidates metadata on key changes and prunes disabled/unbound entries', async () => {
    const monitor = new InferenceMonitor();
    let fail = false;
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (fail) throw new Error('sensitive upstream body/key');
      return String(url).endsWith('/metrics') ? json(sample({ phase: 'decoding', decode: { tokens_per_second: 65, peak_60_seconds: 65, basis: 'sliding-window', measured_at: new Date(1000).toISOString() } })) : json({ data: [] });
    });
    await monitor.sample([endpoint()], { fetch: fetcher, now: () => 1000 });
    expect(monitor.slots([endpoint()], 16001)[0]).toMatchObject({ state: 'stale', running: null, decode: { value: 65 } });
    fail = true;
    await monitor.sample([endpoint()], { fetch: fetcher, now: () => 6000 });
    expect(monitor.slots([endpoint()], 6000)[0]).toMatchObject({ state: 'unavailable', errorCode: 'unavailable',
      sampledAt: 1000, lastAttemptAt: 6000, running: null, queued: null, decode: { value: 65 } });
    expect(monitor.slots([endpoint({ apiKey: 'new' })], 6000)[0]).toMatchObject({ state: 'pending', sampledAt: null, models: [] });
    expect(monitor.slots([endpoint({ enabled: false })], 6000)[0]).toMatchObject({ state: 'disabled', decode: null });
    fail = false;
    await monitor.sample([endpoint()], { fetch: fetcher, now: () => 11000 });
    expect(fetcher.mock.calls.filter(([url]) => String(url).endsWith('/models'))).toHaveLength(2);
    monitor.slots([], 11000);
    expect(monitor.slots([endpoint()], 11000)[0].state).toBe('pending');
  });

  it('isolates failed endpoints, refuses redirects, oversized bodies, invalid JSON and times out', async () => {
    const monitor = new InferenceMonitor();
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('timeout.test')) return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
      if (String(url).includes('large.test')) return new Response('x'.repeat(1024 * 1024 + 1));
      if (String(url).includes('redirect.test')) return new Response('', { status: 302 });
      if (String(url).includes('bad.test')) return new Response('{broken');
      return json(sample());
    });
    const endpoints = ['ok', 'large', 'redirect', 'bad', 'timeout'].map((id) => endpoint({ id, baseUrl: `http://${id}.test/v1` }));
    await monitor.sample(endpoints, { fetch: fetcher, now: () => 1000 });
    expect(monitor.slots(endpoints, 1000).map((s) => [s.endpointId, s.state, s.errorCode])).toEqual([
      ['ok', 'fresh', null], ['large', 'unavailable', 'response_too_large'], ['redirect', 'unavailable', 'unavailable'],
      ['bad', 'unavailable', 'invalid_json'], ['timeout', 'unavailable', 'timeout'],
    ]);
  });

  it('bounds real streaming bodies, cancels stalled bodies, and never follows redirect credentials', async () => {
    let redirectedReads = 0;
    const server = createServer((req, res) => {
      if (req.url?.endsWith('/v1/models')) { res.end('{"data":[]}'); return; }
      if (req.url === '/redirect/metrics') {
        res.writeHead(302, { location: '/credential-trap/metrics' }).end();
      } else if (req.url === '/credential-trap/metrics') {
        redirectedReads++;
        res.end(JSON.stringify(strata()));
      } else if (req.url === '/large/metrics') {
        // No content-length: enforce the streaming byte limit too.
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('x'.repeat(600_000));
        res.end('x'.repeat(600_000));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{');
      }
    });
    const monitor = new InferenceMonitor();
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP test address');
      const endpoints = ['redirect', 'large', 'stalled'].map((id) => endpoint({
        id, baseUrl: `http://127.0.0.1:${address.port}/${id}/v1`,
      }));
      await monitor.sample(endpoints);
      expect(monitor.slots(endpoints).map((s) => [s.endpointId, s.errorCode])).toEqual([
        ['redirect', 'unavailable'], ['large', 'response_too_large'], ['stalled', 'timeout'],
      ]);
      expect(redirectedReads).toBe(0);
    } finally {
      monitor.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // The stalled endpoint burns the sampler's full 3 s fetch timeout, so the
    // default 5 s budget is tight under parallel load; keep a documented margin.
  }, 15_000);
});

describe('sampler lifecycle and optional metadata', () => {
  it('does not poll disabled or unbound endpoints and tolerates model-discovery failures', async () => {
    const monitor = new InferenceMonitor();
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      if (String(url).endsWith('/models')) throw new Error('metadata not available');
      return json(sample());
    });
    await monitor.sample([endpoint({ enabled: false }), endpoint({ id: 'unbound', targetIds: [] })], { fetch: fetcher });
    expect(fetcher).not.toHaveBeenCalled();
    await monitor.sample([endpoint({ apiKey: '' })], { fetch: fetcher, now: () => 1000 });
    expect(monitor.slots([endpoint({ apiKey: '' })], 1000)[0]).toMatchObject({ state: 'fresh', models: [] });
    expect(monitor.slots([endpoint({ apiKey: '', baseUrl: 'http://changed.test/v1' })], 1000)[0])
      .toMatchObject({ state: 'pending', sampledAt: null, backend: null });
  });

  it('samples independently every five seconds and stops without late cache resurrection', async () => {
    vi.useFakeTimers();
    const monitor = new InferenceMonitor();
    const fetcher = vi.fn(async () => json(sample()));
    vi.stubGlobal('fetch', fetcher);
    try {
      monitor.start(() => [endpoint()]);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetcher).toHaveBeenCalledTimes(3);
      monitor.stop();
      await vi.advanceTimersByTimeAsync(15000);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(monitor.slots([endpoint()])[0].state).toBe('pending');
    } finally {
      monitor.stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not retain expired model metadata or turn unsupported engines into idle engines', async () => {
    const monitor = new InferenceMonitor();
    const e = endpoint();
    await monitor.sample([e], { fetch: vi.fn(async (url) => String(url).endsWith('/models')
      ? json({ data: [{ id: 'temporary-model' }] }) : json({ backend: 'unknown' })), now: () => 1000 });
    expect(monitor.slots([e], 1000)[0]).toMatchObject({ state: 'unsupported', running: null, models: ['temporary-model'] });
    expect(monitor.slots([e], 61001)[0].models).toEqual([]);
  });
});
