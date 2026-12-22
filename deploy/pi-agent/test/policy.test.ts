import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  SearchPolicySession,
  DEFAULT_SEARCH_LIMITS,
  SEARCH_TOOL_NAME,
  computePolicyDigest,
  allowedSearchProviders,
} from '../src/policy.js';
import {
  AGENT_SYSTEM_PROMPT,
  SUMMARIZATION_SYSTEM_PROMPT,
  COMPACTION_INSTRUCTION,
} from '../src/prompts.js';

describe('SearchPolicySession', () => {
  it('fails closed on non-object arguments', () => {
    const policy = new SearchPolicySession();
    for (const bad of [null, undefined, 'query', [1, 2], 42]) {
      const v = policy.evaluate(bad);
      expect(v.ok).toBe(false);
    }
  });

  it('sanitizes unknown extra arguments instead of failing the turn', () => {
    // Extra keys are not part of the pinned schema; the policy extension
    // strips them at execution, so they must not kill the turn (spec 22
    // revision — sanitize at execution, not reject at admission).
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ query: 'x', pixel: 1 });
    expect(v.ok).toBe(true);
  });

  it('normalizes an absent provider to the approved searxng query', () => {
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ query: '  hello world ' });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.queries).toEqual(['hello world']);
      expect(v.maxResults).toBe(DEFAULT_SEARCH_LIMITS.maxResultsPerQuery);
    }
  });

  it('respects the client provider: allowlist passes through, anything else fails closed', () => {
    // The policy no longer silently rewrites the provider. Absent or
    // searxng (or a Responses-style empty / searxng-only array) is
    // approved; every other provider value is an explicit rejection so
    // the caller never believes a different provider ran its search.
    let policy = new SearchPolicySession();
    expect(policy.evaluate({ provider: 'searxng', query: 'x' }).ok).toBe(true);
    for (const provider of ['all', 'google', 'bing', 'duckduckgo', 'tavily', 'you', ['searxng', 'brave'], ['brave'], 7, true]) {
      // Fresh session per case: passing evaluations count against the
      // per-turn search budget (maxSearchCallsPerTurn), which a shared
      // session would exhaust mid-loop.
      policy = new SearchPolicySession();
      const v = policy.evaluate({ provider, query: 'x' });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.code).toBe('agent_invalid_request');
      expect(policy.failureCode).toBeNull(); // rejections alone do not mark the turn
    }
    // Absent / null / empty-array provider defaults to the approved one.
    for (const args of [{ query: 'x' }, { query: 'x', provider: null }, { query: 'x', provider: [] }, { query: 'x', provider: ['searxng'] }]) {
      policy = new SearchPolicySession();
      const v = policy.evaluate(args);
      expect(v.ok).toBe(true);
      if (v.ok) expect(v.provider).toBe('searxng');
    }
    expect(policy.stats.provider).toBe('searxng');
  });

  it('sanitizes non-none workflows and content/fetch options without failing the turn', () => {
    let policy = new SearchPolicySession();
    expect(policy.evaluate({ query: 'x', workflow: 'none' }).ok).toBe(true);
    for (const workflow of ['search-then-read', 'browse', 'auto', 'summary-review', 'auto-summary']) {
      // Fresh session per case: the per-turn search budget (3 passing
      // evaluations) would otherwise be exhausted mid-loop.
      policy = new SearchPolicySession();
      expect(policy.evaluate({ query: 'x', workflow }).ok).toBe(true);
    }
    // The installed pi-web-access schema advertises includeContent, so its
    // mere PRESENCE (any value, including false/0/null/'') must be sanitized
    // at execution (stripped, never fetched), never a turn failure.
    for (const opts of [
      { query: 'x', includeContent: true },
      { query: 'x', includeContent: 'all' },
      { query: 'x', includeContent: false },
      { query: 'x', includeContent: 0 },
      { query: 'x', includeContent: null },
      { query: 'x', includeContent: '' },
      { query: 'x', fetchContent: true },
      { query: 'x', fetchContent: false },
      { query: 'x', fetchContent: 1 },
      { query: 'x', fetchContent: null },
    ]) {
      policy = new SearchPolicySession();
      expect(policy.evaluate(opts).ok).toBe(true);
    }
  });

  it('enforces the query-count and query-length limits', () => {
    const policy = new SearchPolicySession();
    // Multiple queries clamped to maxQueriesPerSearch in order
    const many = policy.evaluate({ queries: ['a', 'b', 'c', 'd'] });
    expect(many.ok).toBe(true);
    if (many.ok) expect(many.queries).toEqual(['a', 'b']);

    // Empty / non-string queries rejected
    expect(policy.evaluate({ queries: ['', 'x'] }).ok).toBe(false);
    expect(policy.evaluate({ queries: [1] }).ok).toBe(false);
    expect(policy.evaluate({ query: '' }).ok).toBe(false);
    expect(policy.evaluate({ query: '   ' }).ok).toBe(false);

    // Long queries rejected by code point count
    const longQuery = '界'.repeat(DEFAULT_SEARCH_LIMITS.maxQueryCodePoints + 1);
    const longV = policy.evaluate({ query: longQuery });
    expect(longV.ok).toBe(false);
  });

  it('sanitizes inert legacy aliases but still requires a usable query', () => {
    // Inert legacy aliases (maxResults/count/limit) are not part of the
    // pinned pi-web-access schema: they are sanitized (ignored), never a
    // turn failure. A legacy query carrier, however, cannot stand in for
    // query/queries, so a call with no usable query still fails closed.
    const policy = new SearchPolicySession();
    expect(policy.evaluate({ query: 'x', maxResults: 5 }).ok).toBe(true);
    expect(policy.evaluate({ query: 'x', count: 2 }).ok).toBe(true);
    expect(policy.evaluate({ query: 'x', limit: 3 }).ok).toBe(true);
    const v = policy.evaluate({ queryList: ['one', 'two'] });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/requires a non-empty query/i);
  });

  it('accepts numResults values and clamps above-the-cap requests down to the per-query bound', () => {
    // pi-web-access advertises numResults 1..20 and real models (e.g. Qwen3.8
    // via vLLM) legitimately emit values above the Hub's per-query cap. Those
    // must be clamped down (like the query list), not reject the whole call;
    // malformed / non-positive values still fail closed.
    expect(new SearchPolicySession().evaluate({ query: 'x', numResults: 5 }).ok).toBe(true);
    const capped = new SearchPolicySession().evaluate({ query: 'x', numResults: 8 });
    expect(capped.ok).toBe(true);
    if (capped.ok) expect(capped.maxResults).toBe(DEFAULT_SEARCH_LIMITS.maxResultsPerQuery);
    const big = new SearchPolicySession().evaluate({ query: 'x', numResults: 20 });
    expect(big.ok).toBe(true);
    if (big.ok) expect(big.maxResults).toBe(DEFAULT_SEARCH_LIMITS.maxResultsPerQuery);
    for (const bad of [0, -1, 1.5, 'many', '5', true, false, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(new SearchPolicySession().evaluate({ query: 'x', numResults: bad }).ok).toBe(false);
    }
    // Legacy result-count aliases are sanitized (ignored) and never a turn
    // failure; only the canonical numResults is honored at execution.
    for (const alias of ['maxResults', 'count', 'limit']) {
      expect(new SearchPolicySession().evaluate({ query: 'x', [alias]: 3 }).ok).toBe(true);
    }
  });

  it('normalizes numResults (the pi-web-access parameter) into the approved verdict', () => {
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ query: 'x', numResults: 4 });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.maxResults).toBe(4);
    // numResults is a supported knob; unknown keys are sanitized (stripped
    // at execution) and keep the call approved.
    expect(policy.evaluate({ query: 'x', numResults: 4, bogus: 1 }).ok).toBe(true);
  });

  it('enforces the per-turn search-call budget', () => {
    const policy = new SearchPolicySession();
    for (let i = 0; i < DEFAULT_SEARCH_LIMITS.maxSearchCallsPerTurn; i += 1) {
      const v = policy.evaluate({ query: `q${i}` });
      expect(v.ok).toBe(true);
    }
    const beyond = policy.evaluate({ query: 'overflow' });
    expect(beyond.ok).toBe(false);
    if (!beyond.ok) expect(beyond.reason).toMatch(/budget exceeded/i);
  });

  it('enforces the per-turn tool-round budget via pushToolRound', () => {
    const policy = new SearchPolicySession();
    for (let i = 0; i < DEFAULT_SEARCH_LIMITS.maxToolRounds; i += 1) {
      expect(policy.pushToolRound()).toBeNull();
    }
    const beyond = policy.pushToolRound();
    expect(beyond).not.toBeNull();
    if (beyond) expect(beyond.ok).toBe(false);
  });

  it('tracks combined model-facing output bytes and rejects overflow', () => {
    const policy = new SearchPolicySession();
    const budget = DEFAULT_SEARCH_LIMITS.maxCombinedOutputBytes;
    expect(policy.recordOutputBytes(budget)).toBe(true);
    expect(policy.recordOutputBytes(1)).toBe(false);
  });

  it('exposes structured stats without query text', () => {
    const policy = new SearchPolicySession();
    policy.evaluate({ query: 'secret query text' });
    policy.evaluate({ queries: ['one', 'two'] });
    const stats = policy.describe();
    expect(stats.searchCalls).toBe(2);
    expect(stats.queryCount).toBe(3);
    expect(stats.provider).toBe('searxng');
    expect(stats.workflow).toBe('none');
    expect(JSON.stringify(stats)).not.toContain('secret query text');
  });

  it('uses the configured limits when provided', () => {
    const policy = new SearchPolicySession({ ...DEFAULT_SEARCH_LIMITS, maxSearchCallsPerTurn: 1 });
    expect(policy.evaluate({ query: 'a' }).ok).toBe(true);
    expect(policy.evaluate({ query: 'b' }).ok).toBe(false);
  });

  it('accepts and forwards a supported recencyFilter range', () => {
    // pi-web-access 0.24.1's real web_search schema exposes recencyFilter and
    // real models (e.g. Qwen3.8) emit it, so it must be part of the pinned
    // allowlist rather than rejected as an unknown argument.
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ queries: ['nvidia gpus'], recencyFilter: 'month' });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.recencyFilter).toBe('month');
    // null is treated as absent (consistent with numResults/provider), so only
    // malformed or out-of-range values fail closed.
    for (const bad of ['decade', 'ever', 5, true, '', 'weekly']) {
      const b = new SearchPolicySession().evaluate({ query: 'x', recencyFilter: bad });
      expect(b.ok).toBe(false);
    }
  });

  it('accepts and forwards domainFilter as a list of non-empty strings', () => {
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ queries: ['rust'], domainFilter: ['rust-lang.org', '-reddit.com'] });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.domainFilter).toEqual(['rust-lang.org', '-reddit.com']);
    for (const bad of ['rust-lang.org', 7, ['rust-lang.org', 7], [''], ['a', null], { d: 'x' }]) {
      const b = new SearchPolicySession().evaluate({ query: 'x', domainFilter: bad as never });
      expect(b.ok).toBe(false);
    }
  });

  it('prefers the plural queries list when both query and queries are present', () => {
    // The pinned schema accepts both shapes; when both arrive the ordered
    // plural list wins (matching the shape the extension normalizes to). The
    // per-call cap still clamps the list independently.
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ query: 'single fallback', queries: ['alpha', 'beta'] });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.queries).toEqual(['alpha', 'beta']);
    // A malformed plural list still fails closed even when query is present.
    expect(policy.evaluate({ query: 'x', queries: ['ok', ''] }).ok).toBe(false);
  });

  it('accepts empty optional arrays emitted by Responses tools without discarding a valid query', () => {
    const verdict = new SearchPolicySession().evaluate({
      query: 'Tromsø weather today', queries: [], domainFilter: [],
      numResults: 5, recencyFilter: 'day', includeContent: false,
      provider: [], workflow: 'none',
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.queries).toEqual(['Tromsø weather today']);
      expect(verdict.domainFilter).toBeUndefined();
      expect(verdict.recencyFilter).toBe('day');
    }
    expect(new SearchPolicySession().evaluate({ queries: [] }).ok).toBe(false);
    expect(new SearchPolicySession().evaluate({ query: 'x', queries: [''] }).ok).toBe(false);
    expect(new SearchPolicySession().evaluate({ query: 'x', domainFilter: [''] }).ok).toBe(false);
  });

  it('validates domainFilter entries as real domains (fail-closed, never silent no-op)', () => {
    // Entries that pi-web-access would silently drop must be rejected so the
    // model never believes a filter applied when it did not. The optional
    // leading `-` block marker survives normalization.
    const policy = new SearchPolicySession();
    const v = policy.evaluate({ query: 'rust', domainFilter: ['rust-lang.org', '-reddit.com', 'sub.pkg.go.dev'] });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.domainFilter).toEqual(['rust-lang.org', '-reddit.com', 'sub.pkg.go.dev']);
    // A malformed entry poisons the whole list: partial filters never apply.
    for (const bad of ['oops_no_tld', 'not a domain', '', 'a..b', 'exa mple.com', 7, null]) {
      const b = new SearchPolicySession().evaluate({ query: 'x', domainFilter: ['example.com', bad as never] });
      expect(b.ok).toBe(false);
      if (!b.ok) expect(b.reason).toMatch(/domainFilter entries must be valid domains/i);
    }
    // Bare non-array values fail the structural check instead.
    for (const bad of ['localhost', 'example.com', { d: 'x' }]) {
      const b = new SearchPolicySession().evaluate({ query: 'x', domainFilter: bad as never });
      expect(b.ok).toBe(false);
      if (!b.ok) expect(b.reason).toMatch(/domainFilter must be a non-empty array/i);
    }
  });

  it('bounds and canonicalizes domainFilter entries before forwarding', () => {
    const policy = new SearchPolicySession();
    const canonical = policy.evaluate({
      query: 'rust',
      domainFilter: [
        ' https://Docs.Rust-Lang.org/book/ch01 ',
        '-HTTPS://WWW.Reddit.COM/r/rust',
      ],
    });
    expect(canonical.ok).toBe(true);
    if (canonical.ok) {
      expect(canonical.domainFilter).toEqual(['docs.rust-lang.org', '-www.reddit.com']);
    }

    const tooMany = Array.from(
      { length: DEFAULT_SEARCH_LIMITS.maxDomainFiltersPerSearch + 1 },
      (_, i) => `site-${i}.example.com`,
    );
    expect(new SearchPolicySession().evaluate({ query: 'x', domainFilter: tooMany }).ok).toBe(false);

    const tooLong = `a${'.a'.repeat(DEFAULT_SEARCH_LIMITS.maxDomainFilterCodePoints)}.com`;
    expect([...tooLong].length).toBeGreaterThan(DEFAULT_SEARCH_LIMITS.maxDomainFilterCodePoints);
    expect(new SearchPolicySession().evaluate({ query: 'x', domainFilter: [tooLong] }).ok).toBe(false);
  });

  it('tracks the approved query count after clamping for public metadata', () => {
    // The bridge reports web_search.started from lastApprovedQueryCount so the
    // public stream never claims more queries than actually ran.
    const policy = new SearchPolicySession();
    expect(policy.lastApprovedQueryCount).toBe(0);
    const v = policy.evaluate({ queries: ['a', 'b', 'c', 'd'] }); // clamped to the per-call cap
    expect(v.ok).toBe(true);
    expect(policy.lastApprovedQueryCount).toBe(DEFAULT_SEARCH_LIMITS.maxQueriesPerSearch);
    policy.evaluate({ query: 'single' });
    expect(policy.lastApprovedQueryCount).toBe(1);
    // A rejected call (no usable query) does not update the approved count.
    policy.evaluate({ query: '' });
    expect(policy.lastApprovedQueryCount).toBe(1);
  });

  it('sanitizes content/fetch options even alongside the scoping knobs (never executed, never a turn failure)', () => {
    // The content/fetch flags are always stripped at execution; a valid
    // recencyFilter or domainFilter changes nothing about that, and the call
    // stays approved either way (spec 22 revision).
    expect(new SearchPolicySession().evaluate({ query: 'x', recencyFilter: 'week', includeContent: false }).ok).toBe(true);
    expect(new SearchPolicySession().evaluate({ query: 'x', domainFilter: ['a.com'], fetchContent: false }).ok).toBe(true);
    expect(new SearchPolicySession().evaluate({ query: 'x', recencyFilter: 'day', domainFilter: ['a.com'], includeContent: 0 }).ok).toBe(true);
  });
});

describe('SearchPolicySession provider selection (PI_SEARCH_PROVIDER)', () => {
  it('in exa mode accepts exa and rejects searxng explicitly', () => {
    const policy = new SearchPolicySession(DEFAULT_SEARCH_LIMITS, 'exa');
    const ok = policy.evaluate({ provider: 'exa', query: 'x' });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.provider).toBe('exa');
    // The other known provider is NOT implicitly allowed just because it
    // exists elsewhere: absent provider now defaults to exa, searxng is a
    // stale explicit value and must fail closed.
    const sx = policy.evaluate({ provider: 'searxng', query: 'x' });
    expect(sx.ok).toBe(false);
    const dflt = new SearchPolicySession(DEFAULT_SEARCH_LIMITS, 'exa').evaluate({ query: 'x' });
    expect(dflt.ok).toBe(true);
    if (dflt.ok) expect(dflt.provider).toBe('exa');
    expect(policy.stats.provider).toBe('exa');
  });

  it('allowedSearchProviders maps the operator choice to exactly one value', () => {
    expect(allowedSearchProviders()).toEqual(['searxng']);
    expect(allowedSearchProviders('searxng')).toEqual(['searxng']);
    expect(allowedSearchProviders('exa')).toEqual(['exa']);
    expect(allowedSearchProviders('brave')).toEqual(['searxng']);
  });
});

describe('SEARCH_TOOL_NAME', () => {
  it('is web_search', () => {
    expect(SEARCH_TOOL_NAME).toBe('web_search');
  });
});

describe('computePolicyDigest', () => {
  it('is a deterministic stable 64-hex fingerprint of the effective policy', () => {
    const a = computePolicyDigest();
    const b = computePolicyDigest();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('differs between searxng and exa modes (observability contract)', () => {
    // A deployment switching PI_SEARCH_PROVIDER shifts the digest so the Hub
    // re-checks its policy digest on /health.
    expect(computePolicyDigest('exa')).not.toBe(computePolicyDigest('searxng'));
    expect(computePolicyDigest('exa')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('covers the pinned argument allowlist and recency knob set', () => {
    // Recompute the digest envelope exactly as policy.ts does (prompts plus
    // limits) but WITHOUT the allowlist/knob coverage that was added: a digest
    // that fails to include them would equal this legacy hash. This guards the
    // observability contract that schema changes shift the health fingerprint.
    const legacyMaterial = JSON.stringify({
      provider: 'searxng',
      tool: 'web_search',
      limits: DEFAULT_SEARCH_LIMITS,
      systemPrompt: AGENT_SYSTEM_PROMPT,
      summarizationPrompt: SUMMARIZATION_SYSTEM_PROMPT,
      compactionInstruction: COMPACTION_INSTRUCTION,
    });
    const legacyHash = createHash('sha256').update(legacyMaterial).digest('hex');
    expect(computePolicyDigest()).not.toBe(legacyHash);
  });
});
