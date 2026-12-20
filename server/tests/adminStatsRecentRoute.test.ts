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

function cookieFrom(res: Response): string {
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function login(): Promise<string> {
  const loginPage = await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual' });
  const firstCookie = cookieFrom(loginPage);
  const html = await loginPage.text();
  const csrf = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  if (!csrf) throw new Error('missing csrf token');

  const res = await realFetch(`${baseUrl}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      cookie: firstCookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ username: 'admin', password: 'pw', csrfToken: csrf }),
  });
  return cookieFrom(res) || firstCookie;
}

async function seedRequests(): Promise<{ keyA: string; keyB: string }> {
  const { createKey } = await import('../src/auth');
  const { logRequest } = await import('../src/db');
  const keyA = createKey('key-a');
  const keyB = createKey('key-b');
  const now = Date.now();
  logRequest({
    requestId: 'req_a_stream', timestamp: now - 3000, apiKeyId: keyA.id, provider: 'self-host',
    publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
    model: 'deepseek-v4-flash-0731', inputTokens: 100, outputTokens: 10, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningEnabled: true, reasoningEffort: 'high', status: 200,
    error: null, durationMs: 1200, stream: true,
    endTsMs: now + 900, firstTokenTsMs: now - 2900, lastTokenTsMs: now - 2100,
  });
  logRequest({
    requestId: 'req_b_plain', timestamp: now - 60000, apiKeyId: keyB.id, provider: 'copilot',
    publicPath: '/api/v1/messages', upstreamPath: '/v1/messages',
    model: 'claude-opus-4', inputTokens: 50, outputTokens: 20, cacheReadTokens: 5,
    cacheWriteTokens: 0, reasoningEnabled: false, status: 502, error: 'upstream timeout',
    durationMs: 120000, stream: false,
  });
  logRequest({
    requestId: 'req_older', timestamp: now - 40 * 86400000, apiKeyId: keyA.id, provider: 'self-host',
    publicPath: '/api/self-host/v1/chat/completions', upstreamPath: '/chat/completions',
    model: 'deepseek-v4-flash-0731', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningEnabled: false, status: 200, error: null,
    durationMs: 5, stream: true,
  });
  return { keyA: keyA.id, keyB: keyB.id };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-admin-recent-'));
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

describe('GET /admin/api/stats/recent', () => {
  it('keeps provider identity in model options and applies it to all admin usage reads', async () => {
    const { keyA } = await seedRequests();
    const { logRequest } = await import('../src/db');
    for (const [i, provider] of ['one', 'two', null].entries()) {
      logRequest({ requestId: `admin-pair-${i}`, timestamp: Date.now(), apiKeyId: keyA, provider,
        model: 'shared', publicPath: '/api/v1/responses', inputTokens: 1, outputTokens: 1,
        cacheReadTokens: 0, cacheWriteTokens: 0, status: 200, error: null, durationMs: 10, stream: false });
    }
    await startApp();
    const headers = { cookie: await login() };
    const models = await realFetch(`${baseUrl}/admin/api/stats/models?keyId=${keyA}`, { headers }).then((r) => r.json()) as any;
    expect(models.providerModels.filter((row: any) => row.model === 'shared')).toHaveLength(3);
    for (const filter of ['provider=one', 'provider=two', 'providerIsNull=1']) {
      for (const endpoint of ['daily', 'perf', 'recent']) {
        const res = await realFetch(`${baseUrl}/admin/api/stats/${endpoint}?model=shared&keyId=${keyA}&${filter}`, { headers });
        expect(res.status).toBe(200);
        const body = await res.json() as any;
        if (endpoint === 'daily') { expect(body.summary.requests).toBe(1); expect(body.byModel).toHaveLength(1); }
        else expect(body.total).toBe(1);
      }
    }
    for (const endpoint of ['daily', 'perf', 'recent', 'models']) {
      expect((await realFetch(`${baseUrl}/admin/api/stats/${endpoint}?provider=one&providerIsNull=1`, { headers })).status).toBe(400);
    }
  });
  it('requires admin session auth', async () => {
    await startApp();
    const res = await realFetch(`${baseUrl}/admin/api/stats/recent`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login');
  });

  it('lists recent requests newest first with the read-time stream flag and metrics', async () => {
    const { keyA } = await seedRequests();
    await startApp();
    const cookie = await login();

    const res = await realFetch(`${baseUrl}/admin/api/stats/recent?days=30&limit=10`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.days).toBe(30);
    expect(body.total).toBe(2); // the 40-day-old row is outside the window
    expect(body.rows.map((r: any) => r.requestId)).toEqual(['req_a_stream', 'req_b_plain']);

    const streamed = body.rows[0];
    expect(streamed.stream).toBe(true);
    expect(streamed.apiKeyId).toBe(keyA);
    expect(streamed.status).toBe(200);
    expect(streamed.model).toBe('deepseek-v4-flash-0731');
    // Read-time metrics are seconds; raw timestamps stay hidden.
    expect(streamed.duration).toBeCloseTo(3.9, 3);
    expect(streamed.ttft).toBeCloseTo(0.1, 3);
    expect(streamed).not.toHaveProperty('endTsMs');
    expect(streamed).not.toHaveProperty('firstTokenTsMs');

    const plain = body.rows[1];
    expect(plain.stream).toBe(false);
    expect(plain.status).toBe(502);
    expect(plain.error).toBe('upstream timeout');
    expect(plain.duration).toBeCloseTo(120, 3);
  });

  it('scopes by key and model', async () => {
    const { keyA, keyB } = await seedRequests();
    await startApp();
    const cookie = await login();

    const byKey = await realFetch(`${baseUrl}/admin/api/stats/recent?days=30&keyId=${keyB}`, {
      headers: { cookie }, redirect: 'manual',
    });
    const byKeyBody = (await byKey.json()) as any;
    expect(byKeyBody.total).toBe(1);
    expect(byKeyBody.rows[0].requestId).toBe('req_b_plain');

    const byModel = await realFetch(
      `${baseUrl}/admin/api/stats/recent?days=30&model=deepseek-v4-flash-0731&keyId=${keyA}`,
      { headers: { cookie }, redirect: 'manual' },
    );
    const byModelBody = (await byModel.json()) as any;
    expect(byModelBody.total).toBe(1);
    expect(byModelBody.rows[0].requestId).toBe('req_a_stream');
  });

  it('paginates with limit/offset', async () => {
    await seedRequests();
    await startApp();
    const cookie = await login();

    const res = await realFetch(`${baseUrl}/admin/api/stats/recent?days=30&limit=1&offset=1`, {
      headers: { cookie }, redirect: 'manual',
    });
    const body = (await res.json()) as any;
    expect(body.total).toBe(2);
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].requestId).toBe('req_b_plain');
  });
});

describe('GET /admin/api/stats/daily request health', () => {
  it('returns a scoped total and success rate alongside daily usage', async () => {
    const { keyA, keyB } = await seedRequests();
    await startApp();
    const cookie = await login();

    const ok = await realFetch(`${baseUrl}/admin/api/stats/daily?days=1&keyId=${keyA}`, {
      headers: { cookie }, redirect: 'manual',
    });
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as any;
    expect(okBody).toMatchObject({
      summary: { totalRequests: 1, successRate: 1 },
    });
    expect(okBody.byKey).toEqual([
      expect.objectContaining({ apiKeyId: keyA, requests: 1 }),
    ]);

    const failed = await realFetch(`${baseUrl}/admin/api/stats/daily?days=1&keyId=${keyB}`, {
      headers: { cookie }, redirect: 'manual',
    });
    await expect(failed.json()).resolves.toMatchObject({
      summary: { totalRequests: 1, successRate: 0 },
    });
  });
});

describe('GET /admin/api/stats/models and usage surface scoping', () => {
  it('returns the lightweight scoped model list instead of the global stats report', async () => {
    await seedRequests();
    await startApp();
    const cookie = await login();

    const res = await realFetch(`${baseUrl}/admin/api/stats/models?days=30&surface=llm`, {
      headers: { cookie }, redirect: 'manual',
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ models: ['claude-opus-4', 'deepseek-v4-flash-0731'], providerModels: [
      { provider: 'copilot', model: 'claude-opus-4' }, { provider: 'self-host', model: 'deepseek-v4-flash-0731' },
    ] });
  });

  it('filters recent requests by the requested usage surface', async () => {
    await seedRequests();
    const { logRequest } = await import('../src/db');
    logRequest({
      requestId: 'req_image',
      timestamp: Date.now() - 500,
      apiKeyId: null,
      provider: null,
      publicPath: '/api/extra/images/generations',
      upstreamPath: '/images/generations',
      model: 'gpt-image-2-1',
      inputTokens: null,
      outputTokens: 1,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      status: 200,
      error: null,
      durationMs: 5,
      stream: false,
    });
    await startApp();
    const cookie = await login();

    const res = await realFetch(`${baseUrl}/admin/api/stats/recent?days=30&surface=llm`, {
      headers: { cookie }, redirect: 'manual',
    });
    const body = (await res.json()) as any;
    expect(body.total).toBe(2);
    expect(body.rows.map((row: any) => row.publicPath)).toEqual([
      '/api/self-host/v1/chat/completions',
      '/api/v1/messages',
    ]);
  });
});
