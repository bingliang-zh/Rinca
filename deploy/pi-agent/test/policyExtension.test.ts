/**
 * Unit tests for the Hub-owned Pi policy extension (spec 22 "Hub-owned
 * policy extension"). The extension mirrors the bridge-boundary policy inside
 * the real Pi AgentSession: it normalizes every approved `web_search` call to
 * the exact arguments pi-web-access executes (provider searxng, workflow
 * none, canonical numResults, safe scoping knobs only, no other keys) and
 * fails the turn closed on unknown tools, unusable queries, bad knob values,
 * and per-turn budgets.
 */

import { describe, it, expect } from 'vitest';
import { DEFAULT_SEARCH_LIMITS, SearchPolicySession } from '../src/policy.js';
import { createHubPolicyExtensionFactory, HUB_POLICY_EXTENSION_ID } from '../src/policyExtension.js';
import { AGENT_SYSTEM_PROMPT } from '../src/prompts.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface RecordedHandler {
  (event: { toolName?: string; input?: Record<string, unknown> } | Record<string, unknown>): unknown;
}

/** Minimal structural stand-in for the Pi ExtensionAPI. */
function makePi(): {
  install(fn: (pi: ExtensionAPI) => void): void;
  call(event: string, payload: unknown): unknown;
  callsEvent(event: string): boolean;
} {
  const handlers = new Map<string, RecordedHandler[]>();
  const pi = {
    on(event: string, handler: RecordedHandler): void {
      const arr = handlers.get(event) ?? [];
      arr.push(handler);
      handlers.set(event, arr);
    },
  } as unknown as ExtensionAPI;
  return {
    install(fn: (p: ExtensionAPI) => void): void {
      fn(pi);
    },
    call(event: string, payload: unknown): unknown {
      const arr = handlers.get(event) ?? [];
      let last: unknown;
      for (const handler of arr) last = handler(payload as never);
      return last;
    },
    callsEvent(event: string): boolean {
      return handlers.has(event);
    },
  };
}

describe('createHubPolicyExtensionFactory (fail-closed hub policy)', () => {
  it('registers the fixed agent prompt and the tool lifecycle hooks', () => {
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(new SearchPolicySession()));
    expect(pi.callsEvent('before_agent_start')).toBe(true);
    expect(pi.callsEvent('tool_call')).toBe(true);
    expect(pi.callsEvent('tool_result')).toBe(true);
    expect(pi.callsEvent('turn_end')).toBe(true);
    const prompt = pi.call('before_agent_start', {});
    expect(prompt).toEqual({ systemPrompt: AGENT_SYSTEM_PROMPT });
  });

  it('installs the backend-composed system prompt unchanged on every model round', () => {
    const pi = makePi();
    const system = `Be concise.\n\n${AGENT_SYSTEM_PROMPT}`;
    pi.install(createHubPolicyExtensionFactory(new SearchPolicySession(), { system }));
    expect(pi.call('before_agent_start', {})).toEqual({ systemPrompt: system });
    expect(pi.call('before_agent_start', {})).toEqual({ systemPrompt: system });
  });

  it.each(['/chat/completions', '/responses', '/messages'] as const)('preserves future efforts and removes SDK defaults on %s', apiEndpoint => {
    for (const effort of [undefined, 'none', 'minimal', 'future-upstream-level']) {
      const pi = makePi();
      pi.install(createHubPolicyExtensionFactory(new SearchPolicySession(), { apiEndpoint, reasoning: effort }));
      const payload = apiEndpoint === '/responses' ? { reasoning: { effort: 'sdk-default' } }
        : apiEndpoint === '/messages' ? { output_config: { effort: 'sdk-default' }, thinking: { type: 'adaptive' } }
        : { reasoning_effort: 'sdk-default' };
      const result = pi.call('before_provider_request', { payload }) as any;
      expect(apiEndpoint === '/responses' ? result.reasoning?.effort : apiEndpoint === '/messages' ? result.output_config?.effort : result.reasoning_effort).toBe(effort);
      if (apiEndpoint === '/messages') expect(result.thinking).toEqual(effort ? { type: 'adaptive' } : undefined);
    }
  });

  // Spec 60 "Standard Request Contract": a declared none tier means the caller
  // sends its API's standard off field, so on Messages that is the Anthropic
  // disabled value rather than an omitted thinking field.
  it('sends the standard Messages off field when the endpoint declares none', () => {
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(new SearchPolicySession(), {
      apiEndpoint: '/messages', reasoning: 'off', reasoningOffMode: 'none',
    }));
    const result = pi.call('before_provider_request', {
      payload: { output_config: { effort: 'sdk-default' }, thinking: { type: 'adaptive' } },
    }) as any;
    expect(result.thinking).toEqual({ type: 'disabled' });
    expect(result.output_config).toBeUndefined();
  });

  it.each(['/chat/completions', '/responses', '/messages'] as const)('matches DeepSeek native reasoning fields on %s', apiEndpoint => {
    for (const effort of [undefined, 'none', 'minimal']) {
      const pi = makePi();
      pi.install(createHubPolicyExtensionFactory(new SearchPolicySession(), { apiEndpoint, provider: 'deepseek', reasoning: effort }));
      const result = pi.call('before_provider_request', { payload: { thinking: { type: 'disabled' } } }) as any;
      if (apiEndpoint === '/responses') expect(result.reasoning.effort).toBe(effort ?? 'none');
      else expect(result.thinking).toEqual({ type: effort ? 'enabled' : 'disabled' });
    }
  });

  it('blocks an unknown tool fail-closed, records a terminal failure, and terminates the turn', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const input = { command: 'ls' };
    const outcome = pi.call('tool_call', { toolName: 'bash', input });
    expect(outcome).toMatchObject({ block: true, terminate: true });
    expect((outcome as { reason: string }).reason).toContain('Only web_search is allowed');
    expect(policy.failureCode).toBe('agent_invalid_request');
    // Fail-closed: nothing from the rejected call reaches pi-web-access.
    expect(input).toEqual({ command: 'ls' });
  });

  it('rejects a non-searxng provider explicitly: the turn fails closed, nothing is rewritten', () => {
    // The policy respects the client provider instead of silently pinning
    // it: a provider outside the allowlist blocks the call with a
    // terminal failure so the caller is never told a search ran through a
    // provider it did not request.
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const input = { query: 'news', provider: 'all' };
    const outcome = pi.call('tool_call', { toolName: 'web_search', input });
    expect(outcome).toMatchObject({ block: true, terminate: true });
    expect((outcome as { reason: string }).reason).toContain('provider');
    expect(input.provider).toBe('all'); // untouched: never silently rewritten
    expect(policy.failureCode).toBe('agent_invalid_request');
  });

  it('passes an allowlisted provider through unchanged', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const input = { query: 'news', provider: 'searxng' };
    const outcome = pi.call('tool_call', { toolName: 'web_search', input });
    expect(outcome).toBeUndefined();
    expect(input.provider).toBe('searxng');
    expect(policy.failureCode).toBeNull();
  });

  it('sanitizes any workflow to none without failing the turn', () => {
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(new SearchPolicySession()));
    const input = { query: 'x', workflow: 'auto-summary' };
    const outcome = pi.call('tool_call', { toolName: 'web_search', input });
    expect(outcome).toBeUndefined();
    expect(input.workflow).toBe('none');

    const ok = { query: 'x', workflow: 'none' };
    expect(pi.call('tool_call', { toolName: 'web_search', input: ok })).toBeUndefined();
    expect(ok.workflow).toBe('none');
  });

  it('sanitizes legacy result-count aliases and keeps the canonical numResults', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    // Inert legacy aliases are NOT part of the pinned schema -> stripped at
    // execution (canonical numResults applied), never a turn failure.
    for (const input of [
      { query: 'tokyo weather', maxResults: 3 },
      { query: 'osaka', count: 2 },
      { query: 'kyoto', limit: 4 },
    ]) {
      const outcome = pi.call('tool_call', { toolName: 'web_search', input });
      expect(outcome).toBeUndefined();
      expect(policy.failureCode).toBeNull();
      expect(input.maxResults).toBeUndefined();
      expect(input.count).toBeUndefined();
      expect(input.limit).toBeUndefined();
      expect(input.numResults).toBe(DEFAULT_SEARCH_LIMITS.maxResultsPerQuery);
    }
    // A legacy query carrier provides no usable query -> still terminal.
    const noQuery = { queryList: ['x'] };
    const blocked = pi.call('tool_call', { toolName: 'web_search', input: noQuery });
    expect(blocked).toMatchObject({ block: true, terminate: true });
    expect(policy.failureCode).toBe('agent_invalid_request');
    // numResults survives normalization (fresh session: the three accepted
    // alias evaluations above have filled the per-turn search budget).
    const freshPolicy = new SearchPolicySession();
    const freshPi = makePi();
    freshPi.install(createHubPolicyExtensionFactory(freshPolicy));
    const ok = { query: 'tokyo weather', numResults: 3 };
    const outcome = freshPi.call('tool_call', { toolName: 'web_search', input: ok });
    expect(outcome).toBeUndefined();
    expect(ok.provider).toBe('searxng');
    expect(ok.workflow).toBe('none');
    expect(ok.query).toBe('tokyo weather');
    expect(ok.numResults).toBe(3);
  });

  it('keeps an explicit validated numResults and fires the start hook', () => {
    const pi = makePi();
    const starts: Array<{ toolCallId: string; queryCount: number }> = [];
    pi.install(
      createHubPolicyExtensionFactory(new SearchPolicySession(), {
        onSearchStart: (o) => starts.push(o),
      }),
    );
    const input = { queries: ['a', 'b'], numResults: 5 };
    const outcome = pi.call('tool_call', { toolName: 'web_search', toolCallId: 'tc-parallel-1', input });
    expect(outcome).toBeUndefined();
    expect(input.numResults).toBe(5);
    expect(input.queries).toEqual(['a', 'b']);
    // The approved start hook must carry the SDK toolCallId so the session
    // runtime can pair the matching execution-end in parallel batches.
    expect(starts).toEqual([{ toolCallId: 'tc-parallel-1', queryCount: 2 }]);
  });

  it('binds every approved call to the provider the caller requested (default searxng)', () => {
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(new SearchPolicySession()));
    // A missing `provider` defaults to searxng and a present allowlisted
    // one passes through unchanged.
    const input = { query: 'x' };
    pi.call('tool_call', { toolName: 'web_search', input });
    expect(input.provider).toBe('searxng');
  });

  it('exposes a stable extension id', () => {
    expect(HUB_POLICY_EXTENSION_ID).toBe('hub:search-policy');
  });

  it('truncates an over-budget web_search result at the tool_result boundary and records a terminal failure', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const budget = policy.limits.maxCombinedOutputBytes;
    const bigText = 'x'.repeat(budget + 1);
    const outcome = pi.call('tool_result', {
      toolCallId: 'c1',
      toolName: 'web_search',
      input: { query: 'x' },
      content: [{ type: 'text', text: bigText }],
      isError: false,
    });
    expect(outcome).toMatchObject({ isError: true });
    const content = (outcome as { content: Array<{ type: string; text: string }> }).content;
    expect(content[0].text).toContain('exceeded the Hub policy byte budget');
    expect(policy.failureCode).toBe('agent_search_failed');
    expect(policy.stats.combinedOutputBytes).toBeGreaterThan(0);
  });

  it('accumulates byte budget across searches and rejects the first over-budget result', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const budget = policy.limits.maxCombinedOutputBytes;
    const half = Math.floor(budget / 2) + 1;
    pi.call('tool_result', {
      toolCallId: 'c1', toolName: 'web_search', input: { query: 'a' },
      content: [{ type: 'text', text: 'y'.repeat(half) }], isError: false,
    });
    expect(policy.failureCode).toBeNull();
    const outcome = pi.call('tool_result', {
      toolCallId: 'c2', toolName: 'web_search', input: { query: 'b' },
      content: [{ type: 'text', text: 'z'.repeat(half) }], isError: false,
    });
    expect(outcome).toMatchObject({ isError: true });
    expect(policy.failureCode).toBe('agent_search_failed');
  });


  it('forwards recencyFilter and domainFilter while pinning workflow and defaulting the provider', () => {
    // Real models (e.g. Qwen3.8 over vLLM) emit the pi-web-access-native
    // recencyFilter and domainFilter arguments; once validated by the
    // policy they must survive normalization so the model-facing tool sees
    // them.
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const input = { queries: ['rust', 'tokio'], recencyFilter: 'month', domainFilter: ['rust-lang.org'] };
    const outcome = pi.call('tool_call', { toolName: 'web_search', input });
    expect(outcome).toBeUndefined();
    expect(input.provider).toBe('searxng');
    expect(input.workflow).toBe('none');
    expect(input.recencyFilter).toBe('month');
    expect(input.domainFilter).toEqual(['rust-lang.org']);
    // Unknown args are stripped at execution even when a valid scoping knob
    // is present — without failing the turn (spec 22 revision).
    const bogus = { query: 'x', recencyFilter: 'week', bogus: 1 };
    const sanitized = pi.call('tool_call', { toolName: 'web_search', input: bogus });
    expect(sanitized).toBeUndefined();
    expect(bogus.bogus).toBeUndefined();
    expect(bogus.recencyFilter).toBe('week');
    expect(bogus.provider).toBe('searxng');
    expect(policy.failureCode).toBeNull();
  });

  it('leaves non-web_search tool results untouched', () => {
    const policy = new SearchPolicySession();
    const pi = makePi();
    pi.install(createHubPolicyExtensionFactory(policy));
    const outcome = pi.call('tool_result', {
      toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' },
      content: [{ type: 'text', text: 'output' }], isError: false,
    });
    expect(outcome).toBeUndefined();
    expect(policy.failureCode).toBeNull();
  });
});
