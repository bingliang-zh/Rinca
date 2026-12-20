import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
const realFetch = fetch; let dir: string, server: Server, url: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'codex-search-route-')); process.env.AI_PROXY_HUB_DATA_DIR = dir; process.env.PI_AGENT_INTERNAL_TOKEN = 'x'.repeat(32); vi.resetModules();
  const { saveSelfHostEndpoint } = await import('../src/selfHostEndpoints'); saveSelfHostEndpoint({ name: 'search', baseUrl: 'http://model.test/v1' });
  vi.stubGlobal('fetch', vi.fn(async (input: any) => {
    if (String(input).endsWith('/openapi.json')) return new Response(JSON.stringify({ paths: { '/v1/responses': {} } }));
    if (String(input).endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'qwen', object: 'model', max_model_len: 32768 }] }));
    if (String(input).endsWith('/search')) return new Response(JSON.stringify({ output: 'Capabilities: search_query only\nURL: https://example.com/', query_count: 1, result_count: 1, outcome: 'success' }));
    throw new Error('Unexpected upstream');
  }));
  const { createApp } = await import('../src/server'); server = createServer(createApp()); await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(r => server.close(() => r())); (await import('../src/db')).closeDbForTests(); vi.unstubAllGlobals(); vi.resetModules(); delete process.env.AI_PROXY_HUB_DATA_DIR; delete process.env.PI_AGENT_INTERNAL_TOKEN; rmSync(dir, { recursive: true, force: true }); });
const body = { id: 'thread', model: 'qwen', commands: { search_query: [{ q: 'test' }] }, settings: { external_web_access: true } };
it('serves both route forms with public authentication and logs no inferred tokens', async () => {
  const { createKey } = await import('../src/auth'); const key = createKey('search');
  for (const path of ['/api/v1/alpha/search', '/api/self-host/v1/alpha/search']) {
    expect((await realFetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status).toBe(401);
    const r = await realFetch(url + path, { method: 'POST', headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const decoded = await r.json(); expect(r.status, JSON.stringify(decoded)).toBe(200); expect(decoded).toMatchObject({ results: [], encrypted_output: null });
  }
  const { recent } = await import('../src/stats'); const rows = recent({ apiKeyId: key.id }).rows;
  expect(rows).toHaveLength(2); expect(rows.every(r => r.inputTokens === null && r.outputTokens === null && r.endpoint?.endsWith('/alpha/search'))).toBe(true);
}, 20000);
it('rejects oversized and malformed bodies with redacted JSON before the general parser', async () => {
  const r = await realFetch(url + '/api/v1/alpha/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, input: 'PRIVATE'.repeat(50000) }) });
  expect(r.status).toBe(413); expect(await r.json()).toEqual({ error: { code: 'codex_search_request_too_large' } });
  const malformed = await realFetch(url + '/api/v1/alpha/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"private":' });
  expect(malformed.status).toBe(400); expect(await malformed.text()).not.toContain('private');
}, 20000);
it('enforces scoped permissions before returning unsupported-operation text', async () => {
  const { createKey, updateKey } = await import('../src/auth'); const key = createKey('denied'); updateKey(key.id, { providers: { 'self-host': false } });
  const r = await realFetch(url + '/api/self-host/v1/alpha/search', { method: 'POST', headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, commands: { open: [{ ref_id: 'https://example.com/' }] } }) });
  expect(r.status).toBe(403); expect(await r.json()).toMatchObject({ error: { code: 'provider_disabled' } });
}, 20000);
