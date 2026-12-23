import { createServer, type Server } from 'node:http';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { createStandaloneSearchHandler } from '../src/standaloneSearch.js';
import { loadBridgeConfig } from '../src/config.js';
const token = 'x'.repeat(32); let server: Server | undefined;
const payload = { queries: [{ query: 'hello', domains: [], recency: 7 }], allowedDomains: [], blockedDomains: [], maxResults: 2, maxOutputBytes: 2000 };
async function start(search: any) {
  const handler = createStandaloneSearchHandler(loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: token, PI_SEARXNG_BASE_URL: 'http://search' }), search);
  server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as any).port}/search`;
}
const headers = { authorization: `Bearer ${token}`, 'x-principal-id': 'a'.repeat(64), 'content-type': 'application/json' };
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(r => server!.close(() => r())); server = undefined; });
describe('private standalone HTTP boundary', () => {
  it('requires internal auth and validated principal before search', async () => {
    const search = vi.fn(); const url = await start(search);
    expect((await fetch(url, { method: 'POST', body: JSON.stringify(payload) })).status).toBe(401);
    expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(payload) })).status).toBe(400);
    expect(search).not.toHaveBeenCalled();
  });
  it('returns bounded text JSON and no model lifecycle', async () => {
    const search = vi.fn(async () => [{ id: '1', title: 'hi', url: 'https://example.com/', snippet: 'found' }]);
    const url = await start(search); const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    expect(r.status).toBe(200); expect(await r.json()).toMatchObject({ outcome: 'success', query_count: 1, result_count: 1 }); expect(search).toHaveBeenCalledTimes(1);
  });
  it('redacts backend failure and releases admission', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('private query secret')).mockResolvedValue([]);
    const url = await start(search); const failed = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    expect(failed.status).toBe(502); expect(await failed.text()).not.toContain('secret');
    expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })).status).toBe(200);
  });
  it('disconnect aborts a pending search and releases its slot', async () => {
    let aborted!: Promise<void>; let started!: () => void; const running = new Promise<void>(r => { started = r; });
    const search = vi.fn(async (opts: any) => { aborted = new Promise<void>(r => opts.signal.addEventListener('abort', () => r(), { once: true })); started(); return new Promise<any[]>(() => {}); });
    const url = await start(search); const controller = new AbortController();
    const result = fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal }).catch(() => {});
    await running; controller.abort(); await result; await aborted;
    search.mockResolvedValue([]);
    const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) }); expect(r.status).toBe(200);
  });
});
describe('real fake-service transport', () => {
  it('reaches SearXNG with exact freshness and query domain filters', async () => {
    let observed = '';
    const backend = createServer((req, res) => { observed = req.url!; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ results: [{ title: 'OpenAI', url: 'https://openai.com/', content: 'official' }] })); });
    await new Promise<void>(r => backend.listen(0, '127.0.0.1', r));
    const config = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: token, PI_SEARXNG_BASE_URL: `http://127.0.0.1:${(backend.address() as any).port}` });
    const handler = createStandaloneSearchHandler(config);
    server = createServer((req, res) => { void handler(req, res); }); await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as any).port}/search`, { method: 'POST', headers, body: JSON.stringify({ ...payload, queries: [{ query: 'official', domains: ['openai.com', '-blocked.openai.com'], recency: 7 }] }) });
      expect(r.status).toBe(200); expect((await r.json()).result_count).toBe(1);
      const u = new URL(observed, 'http://backend'); expect(u.searchParams.get('time_range')).toBe('week'); expect(u.searchParams.get('q')).toContain('site:openai.com'); expect(u.searchParams.get('q')).toContain('-site:blocked.openai.com');
    } finally { backend.closeAllConnections(); await new Promise<void>(r => backend.close(() => r())); }
  });
  it('search readiness remains healthy when the Pi SDK probe fails', async () => {
    const { createAgentBridgeServer } = await import('../src/server.js');
    const config = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: token, PI_SEARXNG_BASE_URL: 'http://search' });
    const deps = { createExecutor: vi.fn(), createCompactor: vi.fn(), searxng: { search: vi.fn() }, sdkProbe: { ok: false, tools: [] } };
    server = createAgentBridgeServer(config, deps); await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    expect((await fetch(base + '/health')).status).toBe(503);
    const r = await fetch(base + '/search/health'); expect(r.status).toBe(200); expect(await r.json()).toMatchObject({ ready: true, provider: 'searxng' });
    expect(deps.createExecutor).not.toHaveBeenCalled(); expect(deps.searxng.search).not.toHaveBeenCalled();
  });
  it('exa mode reports the selected provider and routes /search to the Exa endpoint', async () => {
    let observed = '';
    let observedAuth = '';
    const backend = createServer((req, res) => {
      observed = req.url!;
      observedAuth = String(req.headers.authorization ?? '');
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const sent = JSON.parse(body) as { domainFilters?: string[]; startPublishedDate?: string };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ web: [{ title: 'Rust', url: 'https://docs.rs/tokio/latest', text: 'official' }], _echo: sent }));
      });
    });
    await new Promise<void>(r => backend.listen(0, '127.0.0.1', r));
    const config = loadBridgeConfig({
      PI_AGENT_INTERNAL_TOKEN: token,
      PI_SEARCH_PROVIDER: 'exa', EXA_API_KEY: 'exa-test-key',
      PI_EXA_BASE_URL: `http://127.0.0.1:${(backend.address() as any).port}`,
    });
    const handler = createStandaloneSearchHandler(config);
    server = createServer((req, res) => { void handler(req, res); }); await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as any).port;
      const health = await fetch(`http://127.0.0.1:${port}/search`);
      expect(health.status).toBe(401); // still bearer-gated in exa mode
      const r = await fetch(`http://127.0.0.1:${port}/search`, {
        method: 'POST', headers,
        body: JSON.stringify({ ...payload, queries: [{ query: 'rust tokio', domains: ['docs.rs', '-pinterest.com'], recency: 7 }] }),
      });
      expect(r.status).toBe(200);
      expect((await r.json()).result_count).toBe(1);
      expect(observed).toBe('/search/');
      expect(observedAuth).toBe('Bearer exa-test-key');
    } finally { backend.closeAllConnections(); await new Promise<void>(r => backend.close(() => r())); server?.closeAllConnections(); }
  });
  it('a custom Exa gateway without a key stays unconfigured rather than sending queries elsewhere', async () => {
    const config = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: token, PI_SEARCH_PROVIDER: 'exa', PI_EXA_BASE_URL: 'https://private.example' });
    expect(config.searchReady).toBe(false);
    const { createAgentBridgeServer } = await import('../src/server.js');
    const deps = { createExecutor: vi.fn(), createCompactor: vi.fn(), searxng: { search: vi.fn() }, sdkProbe: { ok: true, tools: ['web_search'] } };
    server = createAgentBridgeServer(config, deps); await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const r = await fetch(base + '/search/health');
    expect(r.status).toBe(503); expect(await r.json()).toMatchObject({ ready: false, provider: 'exa' });
    const s = await fetch(base + '/search', { method: 'POST', headers, body: JSON.stringify(payload) });
    expect(s.status).toBe(503); expect(await s.json()).toMatchObject({ error: { code: 'codex_search_unavailable' } });
  });
});
