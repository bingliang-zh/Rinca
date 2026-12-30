import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

async function loadModules() {
  const db = await import('../src/db');
  const stats = await import('../src/stats');
  return { db, stats };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-stats-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('stats derived from raw request facts', () => {
  it('keeps identical model ids separate by provider in every usage projection and filter', async () => {
    const { db, stats } = await loadModules();
    for (const [index, provider] of ['one', 'two', null].entries()) {
      db.logRequest({ requestId: `pair-${index}`, timestamp: Date.now() - index * 1000, apiKeyId: 'key', provider,
        publicPath: '/api/v1/responses', model: 'shared/model', inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
        status: 200, error: null, durationMs: 100, stream: false });
    }
    expect(stats.providerModelList({})).toEqual([
      { provider: null, model: 'shared/model' }, { provider: 'one', model: 'shared/model' }, { provider: 'two', model: 'shared/model' },
    ]);
    expect(stats.byModel({})).toHaveLength(3);
    expect(stats.dailyUsageBundle({ days: 7 }).modelTotals).toHaveLength(3);
    expect(stats.adminOverviewStats().grandTotal.requests).toBe(3);
    expect(stats.dailyPerf({ days: 7 }).rows).toHaveLength(3);
    expect(stats.perfPoints({ days: 7 }).points.map((row) => row.provider)).toEqual([null, 'two', 'one']);
    for (const identity of [{ provider: 'one' }, { provider: 'two' }, { providerIsNull: true }]) {
      const scope = { days: 7, model: 'shared/model', ...identity };
      expect(stats.summary(scope).requests).toBe(1);
      expect(stats.dailyUsageBundle(scope).summary.requests).toBe(1);
      expect(stats.recent(scope).total).toBe(1);
      expect(stats.perfPoints(scope).total).toBe(1);
    }
    expect(stats.summary({ model: 'shared/model' }).requests).toBe(3);
  });
  it('reports provider-specific pricing and warns on unpriced official usage', async () => {
    const { db, stats } = await loadModules();
    const { setLogSinkForTests } = await import('../src/logger');
    const events: any[] = [];
    setLogSinkForTests(event => events.push(event));
    for (const [index, provider, model] of [[0, 'deepseek', 'deepseek-v4-pro'], [1, 'self-host', 'deepseek-v4-pro'], [2, 'deepseek', 'future-model']] as const) {
      db.logRequest({ requestId: `pricing-${index}`, timestamp: Date.now(), apiKeyId: 'key', provider, model,
        inputTokens: 100, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0,
        status: 200, error: null, durationMs: 1, stream: false });
    }
    const rows = stats.byModel({});
    // The same id bills the official row on both the deepseek provider and
    // as a self-host deployment.
    expect(rows.find(r => r.provider === 'deepseek' && r.model === 'deepseek-v4-pro')?.pricing?.input).toBe(0.8882);
    expect(rows.find(r => r.provider === 'self-host')?.pricing?.input).toBe(0.8882);
    expect(rows.find(r => r.model === 'future-model')?.pricing).toBeNull();
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ level: 'warn', event: 'pricing.unavailable', provider: 'deepseek', model: 'future-model' })]));
    setLogSinkForTests(null);
  });
  it('derives cost at query time and treats unknown pricing as zero', async () => {
    const { db, stats } = await loadModules();

    db.logRequest({
      requestId: 'req_known',
      timestamp: Date.now(),
      apiKeyId: 'key_1',
      provider: 'copilot',
      publicPath: '/api/v1/responses',
      upstreamPath: '/responses',
      model: 'gpt-6.3-astra',
      inputTokens: 1_000_000,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      status: 200,
      error: null,
      durationMs: 10,
      stream: false,
      metadata: null,
    });
    db.logRequest({
      requestId: 'req_unknown',
      timestamp: Date.now(),
      apiKeyId: 'key_1',
      provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      upstreamPath: '/chat/completions',
      model: 'unknown-self-host-model',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      status: 200,
      error: null,
      durationMs: 10,
      stream: false,
      metadata: null,
    });

    expect(stats.summary({ apiKeyId: 'key_1' })).toMatchObject({
      inputTokens: 2_000_000,
      outputTokens: 1_000_000,
      costUsd: 16,
      requests: 2,
    });
    expect(stats.byModel({ apiKeyId: 'key_1' }).find((row) => row.model === 'unknown-self-host-model')?.costUsd).toBe(0);
  });

  it('reports all attempts and treats 2xx rows with errors as failed', async () => {
    const { db, stats } = await loadModules();
    const base = {
      timestamp: Date.now(),
      apiKeyId: 'key_1', provider: 'self-host', publicPath: '/api/v1/responses', upstreamPath: '/responses',
      model: 'deepseek-v4-flash-0731', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, durationMs: 10, stream: true,
    };
    db.logRequest({ ...base, requestId: 'health_ok_1', status: 200, error: null });
    db.logRequest({ ...base, requestId: 'health_ok_2', status: 204, error: null });
    db.logRequest({ ...base, requestId: 'health_stream_error', status: 200, error: 'socket hang up' });
    db.logRequest({ ...base, requestId: 'health_http_error', status: 502, error: 'upstream error' });

    expect(stats.summary({ apiKeyId: 'key_1', surface: 'llm' })).toMatchObject({
      totalRequests: 4,
      successRate: 0.5,
      requests: 3,
    });
    expect(stats.summary({ apiKeyId: 'key_2', surface: 'llm' })).toMatchObject({
      totalRequests: 0,
      successRate: null,
    });
    expect(stats.requestHealth()).toEqual({
      totalRequests: 4,
      successRate: 0.5,
    });
  });

  it('recent rows use publicPath instead of inferring endpoint from model id', async () => {
    const { db, stats } = await loadModules();

    db.logRequest({
      requestId: 'req_recent',
      timestamp: Date.now(),
      apiKeyId: 'key_1',
      provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      upstreamPath: '/chat/completions',
      model: 'gpt-image-not-actually-image',
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningEnabled: false,
      reasoningEffort: 'low',
      status: 502,
      error: 'upstream_error',
      durationMs: 10,
      stream: false,
      metadata: { reasoning_effort: 'low' },
    });

    expect(stats.recent({ apiKeyId: 'key_1' }).rows[0]).toMatchObject({
      requestId: 'req_recent',
      provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions',
      endpoint: '/api/self-host/v1/chat/completions',
      inputTokens: null,
      reasoningEffort: 'low',
    });
  });

  it('filters usage aggregates by public API surface', async () => {
    const { db, stats } = await loadModules();
    const base = {
      apiKeyId: 'key_1', inputTokens: 10, outputTokens: 2,
      cacheReadTokens: 0, cacheWriteTokens: 0, status: 200,
      error: null, durationMs: 10, stream: false,
    };

    db.logRequest({ ...base, requestId: 'req_llm', provider: 'copilot', publicPath: '/api/v1/responses', upstreamPath: '/responses', model: 'gpt-5.5', timestamp: Date.now() });
    db.logRequest({ ...base, requestId: 'req_image', provider: null, publicPath: '/api/extra/images/generations', upstreamPath: '/images/generations', model: 'gpt-image-2-1', outputTokens: 3, timestamp: Date.now() });
    db.logRequest({ ...base, requestId: 'req_video', provider: null, publicPath: '/api/extra/comfyui/prompt', upstreamPath: '/prompt', model: 'comfyui', outputTokens: 0, timestamp: Date.now() });
    db.logRequest({ ...base, requestId: 'req_image_current', provider: null, publicPath: '/api/image/gen', upstreamPath: '/images/generations', model: 'gpt-image-2-1', outputTokens: 3, timestamp: Date.now() });
    db.logRequest({ ...base, requestId: 'req_video_current', provider: null, publicPath: '/api/comfyui/prompt', upstreamPath: '/prompt', model: 'comfyui', outputTokens: 0, timestamp: Date.now() });

    expect(stats.summary({ apiKeyId: 'key_1', surface: 'llm' })).toMatchObject({ requests: 1, inputTokens: 10 });
    expect(stats.summary({ apiKeyId: 'key_1', surface: 'img-gen' })).toMatchObject({ requests: 2, outputTokens: 6 });
    expect(stats.summary({ apiKeyId: 'key_1', surface: 'comfyui' })).toMatchObject({ requests: 2, outputTokens: 0 });
    expect(stats.recent({ apiKeyId: 'key_1', surface: 'img-gen' }).rows.map(row => row.publicPath).sort()).toEqual(['/api/extra/images/generations', '/api/image/gen']);
  });

  it('scopes the request list to the days window, keeps errors, and paginates with a matching total', async () => {
    const { db, stats } = await loadModules();
    const base = {
      provider: 'copilot', publicPath: '/api/v1/responses', upstreamPath: '/responses',
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
      durationMs: 10, stream: false,
    };
    const now = Date.now();
    for (let i = 0; i < 25; i++) {
      db.logRequest({
        ...base,
        requestId: `req_win_${i}`,
        timestamp: now - i * 3_600_000,
        apiKeyId: 'key_1',
        model: i % 2 === 0 ? 'gpt-5.5' : 'claude-opus-4-1',
        status: 200,
        error: null,
      });
    }
    db.logRequest({ ...base, requestId: 'req_err', timestamp: now - 1_000, apiKeyId: 'key_1', model: 'gpt-5.5', status: 500, error: 'upstream_error' });
    db.logRequest({ ...base, requestId: 'req_old', timestamp: now - 30 * 86_400_000, apiKeyId: 'key_1', model: 'gpt-5.5', status: 200, error: null });

    const page1 = stats.recent({ apiKeyId: 'key_1', surface: 'llm', days: 7, limit: 20, offset: 0 });
    // 25 in-window successes + the error row; the 30-day-old row is out of scope.
    expect(page1.total).toBe(26);
    expect(page1.rows).toHaveLength(20);
    expect(page1.rows.some((r) => r.requestId === 'req_err')).toBe(true);
    const page2 = stats.recent({ apiKeyId: 'key_1', surface: 'llm', days: 7, limit: 20, offset: 20 });
    expect(page2.rows).toHaveLength(6);
    // Without a window the whole history is listed.
    expect(stats.recent({ apiKeyId: 'key_1', surface: 'llm' }).total).toBe(27);
  });

  it('lists distinct scoped models for the model filter', async () => {
    const { db, stats } = await loadModules();
    const base = {
      provider: 'copilot', publicPath: '/api/v1/responses', upstreamPath: '/responses',
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
      durationMs: 10, stream: false, status: 200, error: null,
    };
    const now = Date.now();
    db.logRequest({ ...base, requestId: 'req_m_a', timestamp: now, apiKeyId: 'key_1', model: 'gpt-5.5' });
    db.logRequest({
      ...base, requestId: 'req_m_b', timestamp: now, apiKeyId: 'key_1', provider: null,
      publicPath: '/api/extra/images/generations', upstreamPath: '/images/generations',
      model: 'gpt-image-2-1', inputTokens: null, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null,
    });
    // Error-only model is still listed: the request list this filter drives shows failures.
    db.logRequest({ ...base, requestId: 'req_m_err', timestamp: now, apiKeyId: 'key_1', model: 'gpt-broken', status: 500, error: 'upstream_error' });
    db.logRequest({ ...base, requestId: 'req_m_stale', timestamp: now - 40 * 86_400_000, apiKeyId: 'key_1', model: 'gpt-stale' });
    db.logRequest({ ...base, requestId: 'req_m_other', timestamp: now, apiKeyId: 'key_2', model: 'claude-opus-4-1' });

    expect(stats.modelList({ apiKeyId: 'key_1' })).toEqual(['gpt-5.5', 'gpt-broken', 'gpt-image-2-1', 'gpt-stale']);
    expect(stats.modelList({ apiKeyId: 'key_1', surface: 'img-gen' })).toEqual(['gpt-image-2-1']);
    expect(stats.modelList({ apiKeyId: 'key_1', fromMs: now - 7 * 86_400_000 })).toEqual(['gpt-5.5', 'gpt-broken', 'gpt-image-2-1']);
  });

  it('builds the admin daily bundle from one success aggregate scope', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    const base = {
      timestamp: now,
      apiKeyId: 'key_1',
      provider: 'self-host',
      publicPath: '/api/self-host/v1/responses',
      upstreamPath: '/responses',
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      durationMs: 10,
      stream: false,
    };
    db.logRequest({ ...base, requestId: 'bundle_ok', model: 'qwen3.8-27b-fp8', status: 200, error: null });
    db.logRequest({ ...base, requestId: 'bundle_err', model: 'broken', status: 502, error: 'upstream error' });
    db.logRequest({
      ...base,
      requestId: 'bundle_image',
      provider: null,
      publicPath: '/api/extra/images/generations',
      upstreamPath: '/images/generations',
      model: 'gpt-image-2-1',
      status: 200,
      error: null,
    });

    const bundle = stats.dailyUsageBundle({ days: 1, surface: 'llm' });
    expect(bundle.summary).toMatchObject({ requests: 1, totalRequests: 2, successRate: 0.5 });
    expect(bundle.byModel).toEqual([
      expect.objectContaining({ model: 'qwen3.8-27b-fp8', requests: 1 }),
    ]);
    expect(bundle.byKey).toEqual([
      expect.objectContaining({ apiKeyId: 'key_1', requests: 1 }),
    ]);
    // days=1 spans the previous calendar half as well (rolling 24h always
    // crosses local midnight): zero-filled yesterday + the requested today.
    expect(bundle.series).toHaveLength(2);
    expect(bundle.series[0]).toMatchObject({ requests: 0 });
    expect(bundle.series[1]).toMatchObject({ requests: 1 });
  });

  it('groups model stats by reasoning effort for admin detail rows', async () => {
    const { db, stats } = await loadModules();

    db.logRequest({
      requestId: 'req_reasoning_low',
      timestamp: Date.now(),
      apiKeyId: 'key_1',
      provider: 'copilot',
      publicPath: '/api/copilot/v1/responses',
      upstreamPath: '/responses',
      model: 'gpt-5.5',
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      reasoningEnabled: true,
      reasoningEffort: 'low',
      status: 200,
      error: null,
      durationMs: 10,
      stream: false,
      metadata: { reasoning: { effort: 'low' } },
    });
    db.logRequest({
      requestId: 'req_reasoning_high',
      timestamp: Date.now(),
      apiKeyId: 'key_1',
      provider: 'copilot',
      publicPath: '/api/copilot/v1/responses',
      upstreamPath: '/responses',
      model: 'gpt-5.5',
      inputTokens: 200,
      outputTokens: 75,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningEnabled: true,
      reasoningEffort: 'high',
      status: 200,
      error: null,
      durationMs: 10,
      stream: false,
      metadata: { reasoning: { effort: 'high' } },
    });

    const row = stats.byModel({ apiKeyId: 'key_1' }).find((entry) => entry.model === 'gpt-5.5');
    expect(row?.reasoning).toEqual([
      expect.objectContaining({
        effort: 'high',
        inputTokens: 200,
        outputTokens: 75,
        cacheReadTokens: 0,
        requests: 1,
      }),
      expect.objectContaining({
        effort: 'low',
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        requests: 1,
      }),
    ]);
  });
});

describe('daily performance stats (per-cell avg/p95/p99)', () => {
  it('describes samples with linear-interpolated percentiles and null for empty', async () => {
    const { stats } = await loadModules();

    expect(stats.describeSamples([])).toBeNull();
    expect(stats.describeSamples([7])).toEqual({ avg: 7, p95: 7, p99: 7 });
    const ten = stats.describeSamples([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])!;
    expect(ten.avg).toBe(5.5);
    expect(ten.p95).toBeCloseTo(9.55);
    expect(ten.p99).toBeCloseTo(9.91);
    const two = stats.describeSamples([3, 1])!;
    expect(two.avg).toBe(2);
    expect(two.p95).toBeCloseTo(2.9);
    expect(two.p99).toBeCloseTo(2.98);
  });

  it('groups successful requests per day and model with null cells for missing metrics', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    const day = 86_400_000;

    // m1 today: two streaming rows with full timing, one failed row (excluded).
    db.logRequest({
      requestId: 'perf_m1_s1', timestamp: now, apiKeyId: 'key_1', provider: 'copilot',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm1', inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 1200, stream: true,
      endTsMs: now + 1200, firstTokenTsMs: now + 1000, lastTokenTsMs: now + 1100, metadata: null,
    });
    db.logRequest({
      requestId: 'perf_m1_s2', timestamp: now + 1000, apiKeyId: 'key_1', provider: 'copilot',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm1', inputTokens: 160, outputTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 3000, stream: true,
      endTsMs: now + 1000 + 3000, firstTokenTsMs: now + 1000 + 2000, lastTokenTsMs: now + 1000 + 2500, metadata: null,
    });
    db.logRequest({
      requestId: 'perf_m1_failed', timestamp: now + 2000, apiKeyId: 'key_1', provider: 'copilot',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm1', inputTokens: 500, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      status: 500, error: 'boom', durationMs: 50, stream: true,
      endTsMs: now + 2050, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });
    // m1 yesterday: one legacy non-streaming row (e2e only, via durationMs).
    db.logRequest({
      requestId: 'perf_m1_legacy', timestamp: now - day, apiKeyId: 'key_1', provider: 'copilot',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm1', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 500, stream: false,
      endTsMs: null, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });
    // m2 today: one streaming row with full timing.
    db.logRequest({
      requestId: 'perf_m2_s1', timestamp: now + 3000, apiKeyId: 'key_1', provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm2', inputTokens: 300, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 2000, stream: true,
      endTsMs: now + 3000 + 2000, firstTokenTsMs: now + 3000 + 400, lastTokenTsMs: now + 3000 + 1800, metadata: null,
    });

    const localDate = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const today = localDate(now);
    const yesterday = localDate(now - day);

    const data = stats.dailyPerf({ days: 7 });
    // The rolling window intersects days+1 calendar dates: the head date
    // is partial (window starts mid-day) but its rows are chartable.
    expect(data.dates).toHaveLength(8);
    expect(data.dates.at(-1)).toBe(today);
    expect(data.dates.at(-2)).toBe(yesterday);
    expect(data.dates[0]).toBe(localDate(now - 7 * day));
    expect(data.models).toEqual(['m1', 'm2']);

    const cell = (date: string, model: string) =>
      data.rows.find((row) => row.date === date && row.model === model);

    // m1 today: ttft (1.0s, 2.0s), prefill ((100+50)/1.0=150,
    // (160+40)/2.0=100), decode (10/0.1=100, 50/0.5=100),
    // e2e (1.2, 3.0) — the failed row must not skew any average.
    expect(cell(today, 'm1')).toMatchObject({
      ttft: { avg: 1.5, p95: 1.95, p99: 1.99 },
      prefill: { avg: 125, p95: 147.5, p99: 149.5 },
      decode: { avg: 100, p95: 100, p99: 100 },
    });
    expect(cell(today, 'm1')?.e2e).toEqual(
      expect.objectContaining({ avg: expect.closeTo(2.1), p95: expect.closeTo(2.91), p99: expect.closeTo(2.982) }),
    );
    // m1 yesterday: legacy row carries e2e only → ttft/prefill/decode
    // cells stay null.
    expect(cell(yesterday, 'm1')).toMatchObject({
      ttft: null,
      prefill: null,
      decode: null,
      e2e: { avg: 0.5, p95: 0.5, p99: 0.5 },
    });
    // m2 today: streaming row carries all four metrics.
    expect(cell(today, 'm2')).toMatchObject({
      ttft: { avg: 0.4, p95: 0.4, p99: 0.4 },
      prefill: { avg: 750, p95: 750, p99: 750 },
      decode: { avg: expect.closeTo(60 / 1.4), p95: expect.closeTo(60 / 1.4), p99: expect.closeTo(60 / 1.4) },
      e2e: { avg: 2, p95: 2, p99: 2 },
    });
    // rows are dense per (date, model) pair present, sorted by date then model.
    expect(data.rows.map((row) => `${row.date}|${row.model}`)).toEqual([
      `${yesterday}|m1`, `${today}|m1`, `${today}|m2`,
    ]);
  });

  it('exposes one raw point per successful request for the scatter charts', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    db.logRequest({
      requestId: 'scatter_stream', timestamp: now, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 400, outputTokens: 80, cacheReadTokens: 120, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 5000, stream: true,
      endTsMs: now + 5000, firstTokenTsMs: now + 1000, lastTokenTsMs: now + 4800, metadata: null,
    });
    db.logRequest({
      requestId: 'scatter_nonstream', timestamp: now + 1000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 2000, stream: false,
      endTsMs: now + 3000, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });
    db.logRequest({
      requestId: 'scatter_failed', timestamp: now + 2000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 10, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      status: 500, error: 'boom', durationMs: 100, stream: true,
      endTsMs: now + 2100, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });

    const pts = stats.perfPoints({ days: 1 });
    // fromMs derives server-side from the (slightly later) call time.
    expect(pts.fromMs).toBeGreaterThanOrEqual(now - 86_400_000 - 5000);
    expect(pts.fromMs).toBeLessThanOrEqual(now);
    expect(pts.toMs).toBeGreaterThanOrEqual(now);
    expect(pts.models).toEqual(['sp']);
    // Success-only: the failed request is absent, exactly 2 points.
    expect(pts.points).toHaveLength(2);
    // Time-sorted (stable by model on equal ts).
    expect(pts.points.map((pt) => pt.ts)).toEqual([now, now + 1000]);
    const [stream, nonstream] = pts.points;
    expect(stream).toEqual({
      ts: now,
      model: 'sp',
      provider: 'bl',
      ttft: 1,
      prefill: 520 / 1,
      decode: 80 / 3.8,
      burst: false,
      e2e: 5,
    });
    // Non-streaming rows keep e2e, drop the token-window metrics.
    expect(nonstream).toEqual({ ts: now + 1000, model: 'sp', provider: 'bl', ttft: null, prefill: null, decode: null, burst: false, e2e: 2 });
  });

  it('thins the scatter points to a deterministic time-stride subset above the cap', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    for (let i = 0; i < 7; i++) {
      db.logRequest({
        requestId: `scatter_cap_${i}`,
        timestamp: now - (7 - i) * 60_000,
        apiKeyId: 'key_1',
        provider: 'bl',
        publicPath: '/api/v1/chat/completions',
        upstreamPath: '/chat/completions',
        model: i % 2 === 0 ? 'cap_a' : 'cap_b',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: 200,
        error: null,
        durationMs: 1000,
        stream: false,
        endTsMs: now - (7 - i) * 60_000 + 1000,
        firstTokenTsMs: null,
        lastTokenTsMs: null,
        metadata: null,
      });
    }

    const all = stats.perfPoints({ days: 1 });
    expect(all.sampled).toBe(false);
    expect(all.total).toBe(7);
    expect(all.points).toHaveLength(7);
    expect(all.models).toEqual(['cap_a', 'cap_b']);

    const capped = stats.perfPoints({ days: 1 }, 5);
    expect(capped.sampled).toBe(true);
    expect(capped.total).toBe(7);
    expect(capped.points).toHaveLength(5);
    // Uniform stride over the time-sorted set keeps the first and last
    // raw points and thins deterministically.
    expect(capped.points[0].ts).toBe(all.points[0].ts);
    expect(capped.points[4].ts).toBe(all.points[6].ts);
    expect(capped.points.map((pt) => pt.ts))
      .toEqual(stats.perfPoints({ days: 1 }, 5).points.map((pt) => pt.ts));
    // The subset never mutates raw values and keeps both models visible.
    for (const pt of capped.points) {
      expect(all.points).toContainEqual(pt);
    }
    expect(capped.models).toEqual(['cap_a', 'cap_b']);
  });

  it.each([0, 12, 23])('keeps both calendar dates of a 24h window at local hour %i', async (hour) => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 1, hour, 30).getTime());
    const { db, stats } = await loadModules();
    // A rolling 24h window always crosses local midnight; days=1 must
    // expose BOTH intersecting calendar dates so charts do not silently
    // drop the partial previous day (verified live: ~half of the rows
    // in the window dated yesterday were off the 1-slot axis).
    const now = Date.now();
    const day = 86_400_000;
    // Choose a point halfway between the rolling lower bound and midnight.
    // A fixed "now - 23h" is already today when this test runs after 23:00.
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const yesterday = Math.floor((now - day + midnight.getTime()) / 2);
    db.logRequest({
      requestId: 'perf_h1_yesterday', timestamp: yesterday, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'h1', inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 2600, stream: true,
      endTsMs: yesterday + 2600, firstTokenTsMs: yesterday + 1300,
      lastTokenTsMs: yesterday + 2500, metadata: null,
    });
    // Anchor TODAY at the query moment itself — `now - 3h` would fall in
    // YESTERDAY when the suite happens to run right after local midnight.
    db.logRequest({
      requestId: 'perf_h1_today', timestamp: now, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'h1', inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 800, stream: true,
      endTsMs: now + 800, firstTokenTsMs: now + 400,
      lastTokenTsMs: now + 700, metadata: null,
    });

    const localDate = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    const data = stats.dailyPerf({ days: 1 });
    expect(data.dates).toEqual([localDate(now - day), localDate(now)]);
    expect(data.rows.some((r) => r.model === 'h1' && r.date === localDate(now - day))).toBe(true);
    expect(data.rows.some((r) => r.model === 'h1' && r.date === localDate(now))).toBe(true);
  });

  it('scopes the perf response rows to the selected model', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    const localDate = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };
    db.logRequest({
      requestId: 'scoped_m2', timestamp: now, apiKeyId: 'key_1', provider: 'self-host',
      publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm2', inputTokens: 300, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 2000, stream: true,
      endTsMs: now + 2000, firstTokenTsMs: now + 400, lastTokenTsMs: now + 1800, metadata: null,
    });
    db.logRequest({
      requestId: 'scoped_m1', timestamp: now, apiKeyId: 'key_1', provider: 'copilot',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'm1', inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 1200, stream: true,
      endTsMs: now + 1200, firstTokenTsMs: now + 1000, lastTokenTsMs: now + 1100, metadata: null,
    });

    // Model filter scopes the whole response: only the matching model's rows
    // and name come back, with its own calendar date.
    const scoped = stats.dailyPerf({ days: 7, model: 'm2' });
    expect(scoped.models).toEqual(['m2']);
    expect(scoped.rows).toHaveLength(1);
    expect(scoped.rows[0].date).toBe(localDate(now));
  });
});

describe('perfPoints burst flag', () => {
  it('flags streaming rows whose output arrived inside an unresolvable decode window', async () => {
    const { db, stats } = await loadModules();
    const now = Date.now();
    // Normal streaming row: 3.8 s token window.
    db.logRequest({
      requestId: 'burst_normal', timestamp: now, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 100, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 5000, stream: true,
      endTsMs: now + 5000, firstTokenTsMs: now + 1000, lastTokenTsMs: now + 4800, metadata: null,
    });
    // Delivery burst: 35 tokens whose first and last observed token
    // frames landed 1 ms apart (the 9-16 35K t/s-shaped row).
    db.logRequest({
      requestId: 'burst_burst', timestamp: now + 2000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 200, outputTokens: 35, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 1000, stream: true,
      endTsMs: now + 3000, firstTokenTsMs: now + 2700, lastTokenTsMs: now + 2701, metadata: null,
    });
    // Resolvable 0.5 s window — NOT flagged.
    db.logRequest({
      requestId: 'burst_shortwindow', timestamp: now + 4000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 1500, stream: true,
      endTsMs: now + 5500, firstTokenTsMs: now + 4600, lastTokenTsMs: now + 5100, metadata: null,
    });
    // Streaming success with NO token frames at all: decode window
    // unmeasurable -> burst.
    db.logRequest({
      requestId: 'burst_noframes', timestamp: now + 6000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 50, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 800, stream: true,
      endTsMs: now + 6800, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });
    // Non-streaming success with output tokens: never a burst.
    db.logRequest({
      requestId: 'burst_nonstream', timestamp: now + 8000, apiKeyId: 'key_1', provider: 'bl',
      publicPath: '/api/v1/chat/completions', upstreamPath: '/chat/completions',
      model: 'sp', inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0,
      status: 200, error: null, durationMs: 2000, stream: false,
      endTsMs: now + 10000, firstTokenTsMs: null, lastTokenTsMs: null, metadata: null,
    });

    const pts = stats.perfPoints({ days: 1 });
    const byTs = new Map(pts.points.map((pt) => [pt.ts, pt]));
    expect(byTs.get(now)?.burst).toBe(false);
    expect(byTs.get(now + 2000)?.burst).toBe(true);
    // The raw measured rate still rides on the wire (hover honesty).
    expect(byTs.get(now + 2000)?.decode).toBeCloseTo(35 / 0.001, 0);
    expect(byTs.get(now + 4000)?.burst).toBe(false);
    expect(byTs.get(now + 6000)?.burst).toBe(true);
    expect(byTs.get(now + 6000)?.decode).toBeNull();
    expect(byTs.get(now + 8000)?.burst).toBe(false);
  });
});
