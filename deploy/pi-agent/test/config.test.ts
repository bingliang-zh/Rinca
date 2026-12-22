import { describe, it, expect } from 'vitest';
import {
  loadBridgeConfig,
  applySearxngEnv,
  applyExaEnv,
  createSearchService,
  PI_AGENT_DEFAULT_HOST,
  PI_AGENT_INTERNAL_TOKEN_MIN_BYTES,
} from '../src/config.js';

const VALID = {
  PI_SEARXNG_BASE_URL: 'https://search.example.com',
  PI_AGENT_INTERNAL_TOKEN: 'x'.repeat(PI_AGENT_INTERNAL_TOKEN_MIN_BYTES),
};

describe('loadBridgeConfig', () => {
  it('returns a disabled config when the SearXNG base URL is missing', () => {
    const empty = loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: '' });
    expect(empty.searxngBaseUrl).toBeNull();
    const blank = loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: '   ' });
    expect(blank.searxngBaseUrl).toBeNull();
    // A fully unconfigured instance: the bridge remains up but unready so the
    // Hub preflight can report the missing required capability.
    // must also start disabled, with the token not enforced.
    const unconfigured = loadBridgeConfig({});
    expect(unconfigured.searxngBaseUrl).toBeNull();
    expect(unconfigured.internalToken).toBe('');
  });

  it('still requires a valid-SearXNG URL format and strong token when configured', () => {
    // Malformed URL is a misconfiguration, not a disabled instance.
    expect(() => loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: 'not a url' })).toThrow(/valid/i);
    expect(() =>
      loadBridgeConfig({ PI_SEARXNG_BASE_URL: 'https://search.example.com', PI_AGENT_INTERNAL_TOKEN: '' }),
    ).toThrow(/at least 32/i);
  });

  it('requires an internal token of at least 32 bytes', () => {
    expect(() =>
      loadBridgeConfig({ ...VALID, PI_AGENT_INTERNAL_TOKEN: 'short-token' }),
    ).toThrow(/at least 32/i);
    expect(() =>
      loadBridgeConfig({ ...VALID, PI_AGENT_INTERNAL_TOKEN: 'x'.repeat(31) }),
    ).toThrow(/at least 32/i);
  });

  it('accepts a 32-byte token', () => {
    const cfg = loadBridgeConfig(VALID);
    expect(cfg.internalToken).toBe(VALID.PI_AGENT_INTERNAL_TOKEN);
  });

  it('uses fixed bridge limits and listen settings', () => {
    const cfg = loadBridgeConfig(VALID);
    expect(cfg.host).toBe(PI_AGENT_DEFAULT_HOST);
    expect(cfg.port).toBe(4317);
    expect(cfg.maxConcurrentTurns).toBe(4);
    expect(cfg.maxQueue).toBe(16);
    expect(cfg.requestTimeoutMs).toBe(180_000);
    expect(cfg.hardDeadlineGraceMs).toBe(15_000);
    expect(cfg.searchMaxRetries).toBe(3);
  });

  it('ignores obsolete bridge tuning variables', () => {
    const cfg = loadBridgeConfig({
      ...VALID,
      PI_AGENT_HOST: '127.0.0.1',
      PI_AGENT_PORT: 'not a port',
      PI_AGENT_MAX_CONCURRENT_TURNS: '0',
      PI_AGENT_MAX_QUEUE: '999',
      PI_AGENT_REQUEST_TIMEOUT_MS: 'invalid',
      PI_AGENT_HARD_DEADLINE_GRACE_MS: '100',
      PI_AGENT_SEARCH_MAX_RETRIES: '-1',
    });
    expect(cfg).toEqual(loadBridgeConfig(VALID));
  });

  it('rejects non-http(s), malformed URLs, and credentials', () => {
    expect(() => loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: 'ftp://x.com' })).toThrow(/http/i);
    expect(() => loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: 'not a url' })).toThrow(/valid/i);
    expect(() =>
      loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: 'https://user:pass@x.com' }),
    ).toThrow(/credentials/i);
  });

  it('normalizes the base URL (trailing slashes stripped, query/hash removed)', () => {
    const cfg = loadBridgeConfig({
      ...VALID,
      PI_SEARXNG_BASE_URL: 'https://search.example.com/search/?q=1#frag',
    });
    expect(cfg.searxngBaseUrl).toBe('https://search.example.com/search');
  });

  it('permits loopback for local operator testing', () => {
    const cfg = loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: 'http://127.0.0.1:8888' });
    expect(cfg.searxngBaseUrl).toBe('http://127.0.0.1:8888');
  });
});

describe('applySearxngEnv', () => {
  it('projects the bridge SearXNG base URL onto SEARXNG_BASE_URL for pi-web-access', () => {
    const env: NodeJS.ProcessEnv = {};
    applySearxngEnv({ searxngBaseUrl: 'https://search.example.com' }, env);
    expect(env.SEARXNG_BASE_URL).toBe('https://search.example.com');
  });

  it('overrides a stale SEARXNG_BASE_URL with the canonical bridge config', () => {
    const env: NodeJS.ProcessEnv = { SEARXNG_BASE_URL: 'http://old.example' };
    applySearxngEnv({ searxngBaseUrl: 'https://search.example.com' }, env);
    expect(env.SEARXNG_BASE_URL).toBe('https://search.example.com');
  });

  it('leaves the environment untouched in unconfigured mode', () => {
    const env: NodeJS.ProcessEnv = {};
    applySearxngEnv({ searxngBaseUrl: null }, env);
    expect(env.SEARXNG_BASE_URL).toBeUndefined();
  });
});

describe('PI_SEARCH_PROVIDER selection', () => {
  const EXA = { PI_SEARCH_PROVIDER: 'exa', EXA_API_KEY: 'exa-k' };

  it('defaults to searxng and keeps historical readiness semantics', () => {
    const cfg = loadBridgeConfig(VALID);
    expect(cfg.searchProvider).toBe('searxng');
    expect(cfg.searchReady).toBe(true);
    expect(loadBridgeConfig({ ...VALID, PI_SEARXNG_BASE_URL: '' }).searchReady).toBe(false);
  });

  it('is ready in exa mode without a SearXNG URL once an Exa key is present', () => {
    const cfg = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: VALID.PI_AGENT_INTERNAL_TOKEN, ...EXA });
    expect(cfg.searchProvider).toBe('exa');
    expect(cfg.searchReady).toBe(true);
    expect(cfg.searxngBaseUrl).toBeNull();
    expect(cfg.exaApiKey).toBe('exa-k');
    expect(cfg.exaBaseUrl).toBe('https://api.exa.ai');
  });

  it('stays unready (not crashed) in exa mode without a key, even with a stale SearXNG URL', () => {
    const cfg = loadBridgeConfig({ ...VALID, PI_SEARCH_PROVIDER: 'exa' });
    expect(cfg.searchProvider).toBe('exa');
    expect(cfg.searchReady).toBe(false);
    expect(cfg.exaApiKey).toBeNull();
  });

  it('rejects an unknown provider value fail-fast', () => {
    expect(() => loadBridgeConfig({ ...VALID, PI_SEARCH_PROVIDER: 'brave' })).toThrow(/PI_SEARCH_PROVIDER/);
  });

  it('enforces the internal token in ready exa mode', () => {
    expect(() => loadBridgeConfig({ ...EXA })).toThrow(/PI_AGENT_INTERNAL_TOKEN/);
  });

  it('validates PI_EXA_BASE_URL as an HTTP(S) URL without credentials', () => {
    const cfg = loadBridgeConfig({
      PI_AGENT_INTERNAL_TOKEN: VALID.PI_AGENT_INTERNAL_TOKEN, ...EXA,
      PI_EXA_BASE_URL: 'https://gw.example.com/exa/?x=1#f',
    });
    expect(cfg.exaBaseUrl).toBe('https://gw.example.com/exa');
    expect(() => loadBridgeConfig({
      PI_AGENT_INTERNAL_TOKEN: VALID.PI_AGENT_INTERNAL_TOKEN, ...EXA,
      PI_EXA_BASE_URL: 'not-a-url',
    })).toThrow(/PI_EXA_BASE_URL/);
  });

  it('keeps a configured SearXNG URL parsed in exa mode (both backends can coexist in config)', () => {
    const cfg = loadBridgeConfig({ ...VALID, PI_SEARCH_PROVIDER: 'exa', EXA_API_KEY: 'exa-k' });
    expect(cfg.searxngBaseUrl).toBe('https://search.example.com');
  });

  it('createSearchService dispatches on the selected provider', () => {
    const exa = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: VALID.PI_AGENT_INTERNAL_TOKEN, ...EXA });
    expect(createSearchService(exa)).not.toBeNull();
    const sx = loadBridgeConfig(VALID);
    expect(createSearchService(sx)).not.toBeNull();
    const off = loadBridgeConfig({ PI_AGENT_INTERNAL_TOKEN: VALID.PI_AGENT_INTERNAL_TOKEN, PI_SEARCH_PROVIDER: 'exa' });
    expect(createSearchService(off)).toBeNull();
  });
});

describe('applyExaEnv', () => {
  it('projects the Exa key in exa mode only', () => {
    const env: NodeJS.ProcessEnv = {};
    applyExaEnv({ searchProvider: 'exa', exaApiKey: 'exa-k' }, env);
    expect(env.EXA_API_KEY).toBe('exa-k');
    const env2: NodeJS.ProcessEnv = {};
    applyExaEnv({ searchProvider: 'searxng', exaApiKey: 'exa-k' }, env2);
    expect(env2.EXA_API_KEY).toBeUndefined();
    const env3: NodeJS.ProcessEnv = {};
    applyExaEnv({ searchProvider: 'exa', exaApiKey: null }, env3);
    expect(env3.EXA_API_KEY).toBeUndefined();
  });
});
