import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  searchSearxng,
  isSafePublicUrl,
  normalizeResultUrl,
  sourceIdForUrl,
} from '../src/searxng.js';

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

describe('searchSearxng', () => {
  it('requests the JSON format endpoint and parses safe results', async () => {
    let captured: { url: URL; init?: RequestInit } | null = null;
    installFetch(async (url, init) => {
      captured = { url, init };
      return fakeResponse({
        results: [
          { title: 'One', url: 'https://example.com/1', content: 'snippet one' },
          { title: 'Two', url: 'https://private-ip.invalid/', content: 'not safe' },
          { title: 'Three', url: 'https://example.com/3?utm=x#frag', content: 'snippet three' },
        ],
      });
    });
    const results = await searchSearxng({
      baseUrl: 'https://search.example.com/',
      query: 'hello',
      maxResults: 5,
      deadlineMs: 1000,
    });
    expect(captured).not.toBeNull();
    expect(captured!.url.origin).toBe('https://search.example.com');
    expect(captured!.url.pathname).toBe('/search');
    expect(captured!.url.searchParams.get('q')).toBe('hello');
    expect(captured!.url.searchParams.get('format')).toBe('json');
    // only safe public urls, deduplicated; hash stripped
    expect(results.map((r) => r.url)).toEqual(['https://example.com/1', 'https://example.com/3?utm=x']);
    expect(results[0].title).toBe('One');
    expect(results[0].snippet).toBe('snippet one');
  });

  it('returns empty results for a successful search with zero results', async () => {
    installFetch(async () => fakeResponse({ results: [] }));
    const results = await searchSearxng({ baseUrl: 'http://127.0.0.1:8888', query: 'x', maxResults: 5, deadlineMs: 1000 });
    expect(results).toEqual([]);
  });

  it('throws on transport failures (no retry requested)', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      throw new Error('socket hang up');
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000, maxRetries: 0 }),
    ).rejects.toThrow(/transport failure/i);
    expect(calls).toBe(1);
  });

  it('throws on non-ok HTTP status (no retry requested)', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return fakeResponse({}, 500);
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000, maxRetries: 0 }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(1);
  });

  it('throws on invalid JSON (no retry requested)', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return fakeResponse('not json');
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000, maxRetries: 0 }),
    ).rejects.toThrow(/invalid JSON response/i);
    expect(calls).toBe(1);
  });

  it('rejects invalid configuration', async () => {
    await expect(
      searchSearxng({ baseUrl: 'file:///tmp', query: 'x', maxResults: 5, deadlineMs: 1000 }),
    ).rejects.toThrow(/base url is invalid/i);
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: '   ', maxResults: 5, deadlineMs: 1000 }),
    ).rejects.toThrow(/query must be non-empty/i);
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 0, deadlineMs: 1000 }),
    ).rejects.toThrow(/maxResults/i);
  });

  it('honors maxResults and bounds snippets', async () => {
    const results = Array.from({ length: 10 }, (_, i) => ({
      title: `T${i}`,
      url: `https://example.com/${i}`,
      content: `c${i}`,
    }));
    installFetch(async () => fakeResponse({ results }));
    const out = await searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 3, deadlineMs: 1000 });
    expect(out.length).toBe(3);
  });
});

describe('searchSearxng internal retries', () => {
  function resultsBody(n = 1) {
    return { results: Array.from({ length: n }, (_, i) => ({ title: `T${i}`, url: `https://example.com/${i}` })) };
  }

  it('retries a 5xx and returns results when a later attempt succeeds', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return calls < 3 ? fakeResponse({}, 502) : fakeResponse(resultsBody(2));
    });
    const results = await searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000 });
    expect(calls).toBe(3);
    expect(results.map((r) => r.title)).toEqual(['T0', 'T1']);
  });

  it('retries transport failures', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      if (calls < 2) throw new Error('socket hang up');
      return fakeResponse(resultsBody());
    });
    const results = await searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000 });
    expect(calls).toBe(2);
    expect(results.map((r) => r.title)).toEqual(['T0']);
  });

  it('retries a 2xx body that is not a SearXNG JSON object', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return calls < 2 ? fakeResponse('not json') : fakeResponse(resultsBody());
    });
    const results = await searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000 });
    expect(calls).toBe(2);
    expect(results).toHaveLength(1);
  });

  it('gives up after the default of three retries (four attempts total)', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return fakeResponse({}, 500);
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000 }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(4);
  });

  it('honors an explicit maxRetries budget', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return fakeResponse({}, 500);
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000, maxRetries: 1 }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(2);
  });

  it('does not retry 4xx responses', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      return fakeResponse({}, 404);
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1000 }),
    ).rejects.toThrow(/HTTP 404/);
    expect(calls).toBe(1);
  });

  it('stops retrying when the caller aborts between attempts', async () => {
    let calls = 0;
    const ctrl = new AbortController();
    installFetch(async () => {
      calls += 1;
      throw new Error('socket hang up');
    });
    const pending = searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 5000, signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toThrow();
    // Give the first backoff window time to elapse; no further attempt may run.
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toBe(1);
  });

  it('shares one deadline across attempts and skips a retry without budget left', async () => {
    let calls = 0;
    installFetch(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 900));
      return fakeResponse({}, 500);
    });
    await expect(
      searchSearxng({ baseUrl: 'https://search.example.com', query: 'x', maxResults: 5, deadlineMs: 1100 }),
    ).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(1);
  });
});

describe('isSafePublicUrl', () => {
  it('accepts public http(s) URLs without credentials', () => {
    expect(isSafePublicUrl('https://example.com')).toBe(true);
    expect(isSafePublicUrl('http://example.com/a?b=1')).toBe(true);
  });

  it('rejects non-http schemes and credentialed urls', () => {
    expect(isSafePublicUrl('file:///etc/passwd')).toBe(false);
    expect(isSafePublicUrl('data:text/plain,hi')).toBe(false);
    expect(isSafePublicUrl('https://user:pass@example.com')).toBe(false);
    expect(isSafePublicUrl('not a url')).toBe(false);
    expect(isSafePublicUrl(42)).toBe(false);
  });

  it('rejects loopback, private, and link-local hosts', () => {
    for (const url of [
      'http://localhost/x',
      'http://127.0.0.1/x',
      'http://10.0.0.1/x',
      'http://192.168.1.1/x',
      'http://172.16.0.1/x',
      'http://169.254.1.1/x',
      'http://[::1]/x',
      'http://[fc00::1]/x',
      'http://[::]/x',
      'http://[::ffff:127.0.0.1]/x',
      'http://[::ffff:7f00:1]/x',
      'http://[::192.168.1.1]/x',
      'http://[::c0a8:101]/x',
      'http://[::10.0.0.1]/x',
      'http://[::ffff:169.254.0.1]/x',
    ]) {
      expect(isSafePublicUrl(url)).toBe(false);
    }
  });

  it('allows public IPv4-mapped IPv6 and ordinary public IPv6 hosts', () => {
    // ::ffff:8.8.8.8 normalizes to [::ffff:808:808] — dotted public IPv4 stays allowed.
    expect(isSafePublicUrl('http://[::ffff:8.8.8.8]/x')).toBe(true);
    expect(isSafePublicUrl('http://[2001:4860:4860::8888]/x')).toBe(true);
  });

  it('normalizes result urls (removes hash, keeps query)', () => {
    expect(normalizeResultUrl('https://example.com/a#frag')).toBe('https://example.com/a');
    expect(normalizeResultUrl('http://127.0.0.1/x')).toBeNull();
  });

  it('derives deterministic source ids', () => {
    const a = sourceIdForUrl('https://example.com/a');
    const b = sourceIdForUrl('https://example.com/a');
    const c = sourceIdForUrl('https://example.com/b');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith('s-')).toBe(true);
  });
});
