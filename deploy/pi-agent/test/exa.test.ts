import { describe, it, expect, vi, afterEach } from 'vitest';
import { searchExa } from '../src/exa.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function installFetch(impl: (url: URL, init?: RequestInit) => Promise<Response>) {
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? new URL(input) : (input as URL);
    return impl(url, init);
  });
}

it('uses keyless advanced MCP with filters and normalizes the SSE result', async () => {
  installFetch(async (url, init) => {
    expect(url.origin).toBe('https://mcp.exa.ai');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init?.body)).params.arguments).toMatchObject({ includeDomains: ['example.org'] });
    const text = JSON.stringify({ results: [{ url: 'https://example.org/a', text: 'hello' }] });
    return new Response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ text }] } })}\n\n`);
  });
  expect(await searchExa({ ...BASE, apiKey: null, query: 'test', maxResults: 1, domains: ['example.org'] }))
    .toMatchObject([{ snippet: 'hello' }]);
});

const BASE = {
  baseUrl: 'https://api.exa.ai',
  apiKey: 'exa-test-key',
  deadlineMs: 20_000,
};

describe('searchExa', () => {
  it('posts the query to /search with bearer auth and parses safe results', async () => {
    let captured: { url: URL; init?: RequestInit } | null = null;
    installFetch(async (url, init) => {
      captured = { url, init };
      return fakeResponse({
        web: [
          { title: 'One', url: 'https://example.com/1', text: 'context one' },
          { title: 'Unsafe', url: 'https://127.0.0.1/private', text: 'private ip dropped' },
          { title: 'Dup', url: 'https://example.com/1#frag', text: 'dup collapsed' },
          { title: 'Three', url: 'https://example.com/3?utm=x#frag', text: 'context three' },
        ],
      });
    });
    const results = await searchExa({ ...BASE, query: 'rust tokio', maxResults: 5 });
    expect(captured).not.toBeNull();
    expect(captured!.url.toString()).toBe('https://api.exa.ai/search/');
    const body = JSON.parse(String(captured!.init?.body));
    expect(body.query).toBe('rust tokio');
    expect(body.numResults).toBe(5);
    const headers = captured!.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer exa-test-key');
    expect(results.map((r) => r.url)).toEqual([
      'https://example.com/1',
      'https://example.com/3?utm=x',
    ]);
    expect(results[0]!.snippet).toBe('context one');
  });

  it('maps domain filters and recency onto the Exa request body', async () => {
    let sent: Record<string, unknown> = {};
    installFetch(async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return fakeResponse({ web: [] });
    });
    const results = await searchExa({
      ...BASE, query: 'q', maxResults: 3,
      domains: ['docs.rs', '-pinterest.com'], recency: 30,
    });
    expect(results).toEqual([]);
    expect(sent.domainFilters).toEqual(['docs.rs', '-pinterest.com']);
    expect(typeof sent.startPublishedDate).toBe('string');
    // 30 days back: the floor must be recent, not ancient or future.
    const age = Date.now() - Date.parse(String(sent.startPublishedDate));
    expect(age).toBeGreaterThan(29 * 86400_000);
    expect(age).toBeLessThan(31 * 86400_000);
  });

  it('accepts the legacy results[] response shape', async () => {
    installFetch(async () => fakeResponse({
      results: [{ title: 'Legacy', url: 'https://example.com/legacy' }],
    }));
    const results = await searchExa({ ...BASE, query: 'q', maxResults: 2 });
    expect(results).toHaveLength(1);
    expect(results[0]!.snippet).toBe('');
  });

  it('retries transport failures and 429/5xx within the deadline and succeeds', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      if (calls === 2) return fakeResponse({}, 429);
      return fakeResponse({ web: [{ title: 'OK', url: 'https://example.com/x' }] });
    });
    const results = await searchExa({ ...BASE, query: 'q', maxResults: 2 });
    expect(calls).toBe(3);
    expect(results).toHaveLength(1);
  });

  it('fails fast on 4xx (bad key) without retrying', async () => {
    let calls = 0;
    installFetch(async () => { calls += 1; return fakeResponse({}, 401); });
    await expect(searchExa({ ...BASE, query: 'q', maxResults: 2 })).rejects.toThrow(/HTTP 401/);
    expect(calls).toBe(1);
  });

  it('treats a 2xx non-object or missing result list as retryable, then fails', async () => {
    let calls = 0;
    installFetch(async () => { calls += 1; return fakeResponse({ unexpected: true }); });
    await expect(searchExa({ ...BASE, query: 'q', maxResults: 2, maxRetries: 1 }))
      .rejects.toThrow(/invalid result list/);
    expect(calls).toBe(2);
  });

  it('rejects an invalid base URL or empty query before any request', async () => {
    installFetch(async () => { throw new Error('must not fetch'); });
    await expect(searchExa({ ...BASE, baseUrl: 'not a url', query: 'q', maxResults: 2 }))
      .rejects.toThrow(/base URL/i);
    await expect(searchExa({ ...BASE, query: '   ', maxResults: 2 }))
      .rejects.toThrow(/query must be non-empty/);
  });

  it('honors caller abort between attempts', async () => {
    const controller = new AbortController();
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      controller.abort();
      return fakeResponse({}, 500);
    });
    await expect(searchExa({ ...BASE, query: 'q', maxResults: 2, signal: controller.signal }))
      .rejects.toThrow();
    expect(calls).toBe(1);
  });
});
