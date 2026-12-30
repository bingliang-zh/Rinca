import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

function writeCredentials(): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: '',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: 'admin',
    adminPasswordHash: hashPassword('pw'),
    sessionEpoch: 1,
  }));
}

async function seedRequests(): Promise<{ keyA: string; keyB: string; rawA: string }> {
  const { createKey } = await import('../src/auth');
  const { logRequest } = await import('../src/db');
  const keyA = createKey('key-a');
  const keyB = createKey('key-b');
  const now = Date.now();
  // Successful streaming request: ttft 0.1 s, decode window 0.8 s, e2e 3.9 s.
  logRequest({
    requestId: 'req_a_stream', timestamp: now - 3000, apiKeyId: keyA.id, provider: 'self-host',
    publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
    model: 'deepseek-v4-flash-0731', inputTokens: 100, outputTokens: 10, cacheReadTokens: 5,
    cacheWriteTokens: 0, reasoningEnabled: true, reasoningEffort: 'high', status: 200,
    error: null, durationMs: 1200, stream: true,
    endTsMs: now + 900, firstTokenTsMs: now - 2900, lastTokenTsMs: now - 2100,
  });
  // Another key's failed request: excluded from the success-only perf scope.
  logRequest({
    requestId: 'req_b_failed', timestamp: now - 60000, apiKeyId: keyB.id, provider: 'copilot',
    publicPath: '/api/v1/messages', upstreamPath: '/v1/messages',
    model: 'claude-opus-4', inputTokens: 50, outputTokens: 0, cacheReadTokens: 5,
    cacheWriteTokens: 0, reasoningEnabled: false, status: 502, error: 'upstream timeout',
    durationMs: 120000, stream: false,
  });
  // Key A's own request outside the default 30-day window.
  logRequest({
    requestId: 'req_a_older', timestamp: now - 40 * 86400000, apiKeyId: keyA.id, provider: 'self-host',
    publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
    model: 'deepseek-v4-flash-0731', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningEnabled: false, status: 200, error: null,
    durationMs: 5, stream: true,
  });
  return { keyA: keyA.id, keyB: keyB.id, rawA: keyA.key };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-usage-perf-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.SELF_HOST_BASE_URL = 'http://user:secret@127.0.0.1:8000/v1';
  vi.resetModules();
  writeCredentials();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  baseUrl = '';
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /api/usage/perf', () => {
  it('applies exact provider and null-provider scopes to every user usage endpoint', async () => {
    const { keyA, rawA } = await seedRequests();
    const { logRequest } = await import('../src/db');
    for (const [i, provider] of ['named / provider', null].entries()) {
      logRequest({ requestId: `same-${i}`, timestamp: Date.now(), apiKeyId: keyA, provider,
        model: 'shared/model', publicPath: '/api/v1/responses', inputTokens: 10, outputTokens: 3,
        cacheReadTokens: 0, cacheWriteTokens: 0, status: 200, error: null, durationMs: 10, stream: false });
    }
    await startApp();
    const headers = { authorization: `Bearer ${rawA}` };
    const points = await realFetch(`${baseUrl}/api/usage/perf?view=points&surface=llm`, { headers }).then(r => r.json());
    expect(points.points.length).toBeGreaterThan(0);
    expect(points).not.toHaveProperty('rows');
    const models = await realFetch(`${baseUrl}/api/usage/models?surface=llm`, { headers }).then((r) => r.json()) as any;
    expect(models.providerModels).toContainEqual({ provider: null, model: 'shared/model' });
    expect(models.providerModels).toContainEqual({ provider: 'named / provider', model: 'shared/model' });
    expect((await realFetch(`${baseUrl}/api/usage/daily-by-model`, { headers })).status).toBe(404);
    for (const filter of ['provider=named%20%2F%20provider', 'providerIsNull=1']) {
      for (const endpoint of ['summary', 'daily', 'recent', 'perf']) {
        const res = await realFetch(`${baseUrl}/api/usage/${endpoint}?days=7&model=shared%2Fmodel&${filter}`, { headers });
        expect(res.status).toBe(200);
        const body = await res.json() as any;
        if (endpoint === 'summary' || endpoint === 'daily') expect(body.summary.requests).toBe(1);
        if (endpoint === 'daily') expect(body.byModelDaily).toEqual([expect.objectContaining({ model: 'shared/model', requests: 1 })]);
        if (endpoint === 'recent') expect(body.total).toBe(1);
        if (endpoint === 'perf') expect(body.total).toBe(1);
      }
    }
    for (const endpoint of ['summary', 'daily', 'recent', 'perf', 'models']) {
      const res = await realFetch(`${baseUrl}/api/usage/${endpoint}?provider=x&providerIsNull=1`, { headers });
      expect(res.status).toBe(400);
    }
  });
  it('requires a bearer API key', async () => {
    await seedRequests();
    await startApp();
    const res = await realFetch(`${baseUrl}/api/usage/perf?days=30&surface=llm`, { redirect: 'manual' });
    expect(res.status).toBe(401);
  });

  it('serves the perf contract (scatter points + daily summaries) scoped to the bearer key', async () => {
    const { keyB, rawA } = await seedRequests();
    await startApp();
    const res = await realFetch(`${baseUrl}/api/usage/perf?days=30&surface=llm`, {
      headers: { authorization: `Bearer ${rawA}` },
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    //Window and dense date axis (30-day window -> 31 calendar days).
    expect(body.days).toBe(30);
    expect(typeof body.fromMs).toBe('number');
    expect(typeof body.toMs).toBe('number');
    expect(Array.isArray(body.dates)).toBe(true);
    expect(body.dates).toHaveLength(31);

    // Only key A's successful in-window request yields a point; key B's
    // failed row and key A's 40-day-old row are excluded.
    expect(body.points).toHaveLength(1);
    const point = body.points[0];
    expect(point.model).toBe('deepseek-v4-flash-0731');
    expect(point.ttft).toBeCloseTo(0.1, 3);
    expect(point.prefill).toBeCloseTo(105 / 0.1, 1);          // (100 input + 5 cache) / ttft
    expect(point.decode).toBeCloseTo(10 / 0.8, 3);             // out / first->last window
    expect(point.burst).toBe(false);                            // 0.8 s window resolves the rate
    expect(point.e2e).toBeCloseTo(3.9, 3);                      // end - start
    expect(body.models).toEqual(['deepseek-v4-flash-0731']);

    // Daily summaries ride along for the scoped (day, model) cells.
    expect(rowsOf(body)).toHaveLength(1);
    expect(rowsOf(body)[0].model).toBe('deepseek-v4-flash-0731');

    function rowsOf(b: any): any[] {
      return b.rows;
    }
    // The row for key B's model must not appear in either rendering.
    expect(JSON.stringify(body)).not.toContain('claude-opus-4');
    expect(keyB).toBeTruthy();
  });

  it('applies the page-level model filter', async () => {
    const { rawA } = await seedRequests();
    await startApp();
    const res = await realFetch(
      `${baseUrl}/api/usage/perf?days=30&model=claude-opus-4&surface=llm`,
      { headers: { authorization: `Bearer ${rawA}` }, redirect: 'manual' },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.points).toHaveLength(0);
    expect(body.rows).toHaveLength(0);
    expect(body.models).toEqual([]);
  });
});
