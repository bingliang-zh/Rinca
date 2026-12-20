import { describe, it, expect, vi, afterEach } from 'vitest';
vi.mock('../src/db', () => ({ logRequest: vi.fn() }));
vi.mock('../src/providerResolver', () => ({ resolveProviderRoute: vi.fn(async () => ({ providerId: 'self-host', modelId: 'qwen', upstreamModelId: 'qwen' })) }));
import { parseCodexSearchRequest, handleCodexSearch, CODEX_SEARCH_NOTICE } from '../src/codexSearch';
import { resolveProviderRoute } from '../src/providerResolver';
import { logRequest } from '../src/db';
const request = (commands: unknown = { search_query: [{ q: 'OpenAI', domains: ['openai.com'], recency: 7 }] }) => ({ id: 'thread', model: 'qwen', commands, settings: { external_web_access: true, allowed_callers: ['direct'] }, input: [{ role: 'user', content: 'PRIVATE' }], max_output_tokens: 2000 });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); delete process.env.PI_AGENT_INTERNAL_TOKEN; });
describe('Codex standalone request contract', () => {
  it('drops conversation input, builds bounded exact filters and freshness', () => {
    const p = parseCodexSearchRequest(request());
    expect(JSON.stringify(p)).not.toContain('PRIVATE');
    expect(p.queries[0]).toMatchObject({ query: 'OpenAI', recency: 7, domains: ['openai.com'] });
  });
  it('returns a recoverable limitation for a mixed request without executable queries', () => {
    const p = parseCodexSearchRequest(request({ search_query: [{ q: 'test' }], open: [{ ref_id: 'https://example.com' }] }));
    expect(p.unsupported).toBeTruthy(); expect(p.queries).toEqual([]);
  });
  it.each([false, 'cached', 'indexed'])('does not silently execute mode %s as live', mode => {
    const p = parseCodexSearchRequest({ ...request(), settings: { external_web_access: mode } });
    expect(p.unsupported).toBeTruthy(); expect(p.queries).toEqual([]);
  });
  it.each([{}, { search_query: [] }, { search_query: [{ q: '' }] }, { search_query: [{ q: 'x', recency: -1 }] }, { search_query: [{ q: 'x', domains: ['bad..test'] }] }])('rejects malformed supported commands %j', commands => {
    expect(() => parseCodexSearchRequest(request(commands))).toThrow();
  });
  it('rejects undersized output budgets before backend work', () => {
    expect(() => parseCodexSearchRequest({ ...request(), max_output_tokens: 1 })).toThrow();
  });
  it('marks unsupported recency rather than rounding it', () => expect(parseCodexSearchRequest(request({ search_query: [{ q: 'x', recency: 3 }] })).unsupported).toBeTruthy());
});
function response() { return { statusCode: 200, writableEnded: false, status: vi.fn(function(this: any, n: number) { this.statusCode = n; return this; }), json: vi.fn(), once: vi.fn(), removeListener: vi.fn() } as any; }
function req(body: unknown) { return { body, apiKey: { id: 'key' }, requestId: 'r1', path: '/api/v1/alpha/search', once: vi.fn(), removeListener: vi.fn() } as any; }
describe('Hub standalone gateway', () => {
  it('authorizes even unsupported commands, without contacting the bridge', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch); const res = response();
    await handleCodexSearch(req(request({ open: [{ ref_id: 'x' }] })), res);
    expect(resolveProviderRoute).toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].output).toContain('CODEX_SEARCH_UNSUPPORTED:');
  });
  it('uses private search, never forwards input or provider credentials, records null tokens', async () => {
    process.env.PI_AGENT_INTERNAL_TOKEN = 'x'.repeat(32);
    const fetch = vi.fn(async () => new Response(JSON.stringify({ output: CODEX_SEARCH_NOTICE + '\nfound', result_count: 1, query_count: 1, outcome: 'success' })));
    vi.stubGlobal('fetch', fetch); const res = response(); await handleCodexSearch(req(request()), res, 'self-host');
    expect(String(fetch.mock.calls[0][0])).toMatch(/\/search$/);
    expect(JSON.stringify(fetch.mock.calls)).not.toContain('PRIVATE');
    expect(resolveProviderRoute).toHaveBeenCalledWith(expect.objectContaining({ requestedProvider: 'self-host', endpointKind: 'responses' }));
    expect(res.json.mock.calls[0][0]).toMatchObject({ results: [], encrypted_output: null });
    expect(logRequest).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: null, outputTokens: null, metadata: expect.objectContaining({ codex_standalone_search: true }) }));
  });
  it('redacts bridge failures and does not turn failure into HTTP 200', async () => {
    process.env.PI_AGENT_INTERNAL_TOKEN = 'x'.repeat(32);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('PRIVATE SECRET', { status: 500 })));
    const res = response(); await handleCodexSearch(req(request()), res);
    expect(res.statusCode).toBe(502); expect(JSON.stringify(res.json.mock.calls)).not.toContain('PRIVATE');
  });
});
