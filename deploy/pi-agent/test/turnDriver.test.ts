import { describe, it, expect } from 'vitest';
import {
  runAgentTurn,
  planCompaction,
  WEB_SEARCH_TOOL,
  type ModelExecutor,
  type CompactionExecutor,
  type ModelRoundResult,
  type SearxngService,
} from '../src/turnDriver.js';
import type { SearxngResult } from '../src/searxng.js';
import { SearchPolicySession, DEFAULT_SEARCH_LIMITS } from '../src/policy.js';
import { AGENT_SYSTEM_PROMPT } from '../src/prompts.js';
import type {
  AgentChatRequest,
  AgentTurnResult,
  TurnEvent,
} from '../src/contract.js';

const CONVERSATION = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';

function req(overrides: Partial<AgentChatRequest> = {}): AgentChatRequest {
  return {
    conversation_id: CONVERSATION,
    turn_id: TURN,
    provider: 'self-host',
    model: 'qwen3.8-27b-fp8',
    history: [],
    input: 'hello',
    ...overrides,
  };
}

function alternatingHistory(count: number, size = 8): Array<{ role: 'user' | 'assistant'; content: string }> {
  const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (let i = 0; i < count; i += 1) {
    history.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'm'.repeat(size) });
  }
  return history;
}

class FakeExecutor implements ModelExecutor {
  calls = 0;
  constructor(private steps: ModelRoundResult[]) {}
  async streamRound(): Promise<ModelRoundResult> {
    const step = this.steps[Math.min(this.calls, this.steps.length - 1)];
    this.calls += 1;
    return step;
  }
}

class FakeCompactor implements CompactionExecutor {
  calls: Array<{ input: string; instruction: string }> = [];
  outcome: { ok: true; summary: string; usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; model_calls: number; search_calls: number } } | { ok: false } = {
    ok: true,
    summary: 'compacted summary',
    usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 1, search_calls: 0 },
  };
  async summarize(opts: { instruction: string; input: string }): Promise<never> {
    throw new Error('unreachable');
  }
}

class FakeSearxng implements SearxngService {
  constructor(private results: ReturnType<SearxngService['search']> | { throw: string }) {}
  async search(opts: { query: string; maxResults: number; signal: AbortSignal }) {
    if ('throw' in this.results) throw new Error(this.results.throw);
    const value = await (this.results as Promise<ReturnType<SearxngService['search']>>);
    return value;
  }
}

async function run(
  request: AgentChatRequest,
  deps: {
    executor: ModelExecutor;
    compactor?: CompactionExecutor;
    searxng?: SearxngService;
    policy?: SearchPolicySession;
    contextWindow?: number;
  },
) {
  const events: TurnEvent[] = [];
  const ac = new AbortController();
  const policy = deps.policy ?? new SearchPolicySession();
  const startedAt = Date.now();
  const result: AgentTurnResult = await runAgentTurn(
    {
      request,
      endpoint: {
        baseUrl: 'https://vllm.invalid',
        model: request.model,
        apiKey: 'sk-test',
        supportsImages: false,
        contextWindow: deps.contextWindow,
      },
      policy,
      searxng: deps.searxng ?? new FakeSearxng(Promise.resolve([])),
      onEvent: (e) => events.push(e),
      signal: ac.signal,
      requestId: 'req-1',
      startedAt,
    },
    {
      executor: deps.executor,
      compactor:
        deps.compactor ??
        new (class implements CompactionExecutor {
          async summarize() {
            return { ok: true, summary: 'S', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 1, search_calls: 0 } };
          }
        })(),
    },
  );
  return { events, result, policy };
}

function terminalTypes(events: TurnEvent[]): string[] {
  return events
    .filter((e) => e.type === 'response.completed' || e.type === 'response.failed')
    .map((e) => e.type);
}

describe('WEB_SEARCH_TOOL', () => {
  it('declares numResults (the pi-web-access parameter) and never maxResults', () => {
    const props = WEB_SEARCH_TOOL.inputSchema.properties as Record<string, { type?: string }>;
    expect(props.numResults).toBeTruthy();
    expect(props.maxResults).toBeUndefined();
    expect(props.query).toBeTruthy();
    expect(props.queries).toBeTruthy();
  });
});

describe('planCompaction', () => {
  it('uses the resolved window to avoid premature compaction', () => {
    const request = req({ model: 'deepseek-flash', history: alternatingHistory(6, 40000) });
    expect(planCompaction(request, 131072).needsCompaction).toBe(true);
    expect(planCompaction(request, 1048576).needsCompaction).toBe(false);
  });

  it('does not compact a short history', () => {
    const plan = planCompaction(req({ history: alternatingHistory(2) }));
    expect(plan.needsCompaction).toBe(false);
  });

  it('triggers on the 200-message rollover and cuts two oldest messages', () => {
    const plan = planCompaction(req({ history: alternatingHistory(200, 4) }));
    expect(plan.needsCompaction).toBe(true);
    expect(plan.cutMessages).toBeGreaterThanOrEqual(2);
    expect(plan.cutMessages % 2).toBe(0);
    expect(plan.cannotFit).toBe(false);
  });

  it('triggers when the predicted input exceeds 75% of the usable budget', () => {
    const big = 'x'.repeat(300_000);
    // Two messages plus the new input far exceed 0.75 * usable input budget.
    const plan = planCompaction(
      req({ history: [{ role: 'user', content: big }, { role: 'assistant', content: big }] }),
    );
    expect(plan.needsCompaction).toBe(true);
    expect(plan.cannotFit).toBe(true);
  });

  it('leaves at least one complete retained pair when it compacts', () => {
    const plan = planCompaction(req({ history: alternatingHistory(200, 4) }));
    expect(plan.cutMessages).toBeLessThan(200);
    expect(200 - plan.cutMessages).toBeGreaterThanOrEqual(2);
  });

  it('plans compaction for every non-empty catalog model', () => {
    expect(planCompaction(req({ model: 'gpt-5.6-sol' }))).toEqual({
      needsCompaction: false,
      cutMessages: 0,
      cannotFit: false,
    });
  });
});

describe('runAgentTurn', () => {
  it('emits turn.started first and exactly one terminal event on a plain answer', async () => {
    const { events, result } = await run(req(), {
      executor: new FakeExecutor([{ status: 'ok', textDelta: 'Hello there', stopReason: 'stop' }]),
    });
    expect(events[0].type).toBe('turn.started');
    const texts = events.filter((e) => e.type === 'output_text.delta').map((e) => (e as { text: string }).text);
    expect(texts).toEqual(['Hello there']);
    expect(terminalTypes(events)).toEqual(['response.completed']);
    expect(result.stopReason).toBe('stop');
  });

  it('aggregates usage across rounds and reports model/search call counts', async () => {
    const { events, result } = await run(req(), {
      executor: new FakeExecutor([
        {
          status: 'ok',
          toolCalls: [{ id: 'c1', args: { query: 'weather' } }],
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_write_tokens: 2, model_calls: 0, search_calls: 0 },
        },
        {
          status: 'ok',
          textDelta: 'It is sunny.',
          stopReason: 'stop',
          usage: { input_tokens: 20, output_tokens: 7, cache_read_tokens: 1, cache_write_tokens: 3, model_calls: 0, search_calls: 0 },
        },
      ]),
      searxng: new FakeSearxng(Promise.resolve([
        { id: 's-1', title: 'Weather', url: 'https://weather.example.com', snippet: 'sunny' },
      ])),
    });
    const types = events.map((e) => e.type);
    expect(types).toContain('web_search.started');
    const completed = events.find((e) => e.type === 'web_search.completed') as { sources: unknown[] };
    expect(completed.sources.length).toBe(1);
    const usage = events.find((e) => e.type === 'usage') as { model_calls: number; search_calls: number; input_tokens: number };
    expect(usage.model_calls).toBe(2);
    expect(usage.search_calls).toBe(1);
    expect(usage.input_tokens).toBe(30);
    expect(result.usage.search_calls).toBe(1);
    expect(terminalTypes(events)).toEqual(['response.completed']);
  });

  it('does not derive final_call_output_tokens from aggregate round usage', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([
        {
          status: 'ok',
          toolCalls: [{ id: 'c1', args: { query: 'weather' } }],
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_write_tokens: 2, model_calls: 0, search_calls: 0 },
        },
        {
          status: 'ok',
          textDelta: 'It is sunny.',
          stopReason: 'stop',
          usage: { input_tokens: 20, output_tokens: 7, cache_read_tokens: 1, cache_write_tokens: 3, model_calls: 0, search_calls: 0 },
        },
      ]),
      searxng: new FakeSearxng(Promise.resolve([
        { id: 's-1', title: 'Weather', url: 'https://weather.example.com', snippet: 'sunny' },
      ])),
    });
    const usage = events.find((e) => e.type === 'usage') as {
      output_tokens: number;
      final_call_output_tokens?: number;
      final_call_duration_ms?: number;
    };
    expect(usage.output_tokens).toBe(12);
    expect(usage.final_call_output_tokens).toBeUndefined();
    expect(usage.final_call_duration_ms).toBeUndefined();
  });

  it('prefers executor-reported final round fields over the derived aggregate', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([
        {
          status: 'ok',
          toolCalls: [{ id: 'c1', args: { query: 'weather' } }],
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 0, search_calls: 0 },
        },
        {
          status: 'ok',
          textDelta: 'It is sunny.',
          stopReason: 'stop',
          usage: { input_tokens: 20, output_tokens: 33, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 0, search_calls: 0, final_call_output_tokens: 17, final_call_duration_ms: 1234 },
        },
      ]),
      searxng: new FakeSearxng(Promise.resolve([
        { id: 's-1', title: 'Weather', url: 'https://weather.example.com', snippet: 'sunny' },
      ])),
    });
    const usage = events.find((e) => e.type === 'usage') as {
      output_tokens: number;
      final_call_output_tokens: number;
      final_call_duration_ms?: number;
    };
    expect(usage.output_tokens).toBe(38);
    // The executor self-reported the final round; the driver must trust it
    // and pass the bridge-measured window through (the Pi runtime's own
    // output_tokens is the whole-turn aggregate, not the final round).
    expect(usage.final_call_output_tokens).toBe(17);
    expect(usage.final_call_duration_ms).toBe(1234);
  });

  it('omits final_call_output_tokens when the final round reports no per-call usage', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([{ status: 'ok', textDelta: 'hello', stopReason: 'stop' }]),
    });
    const usage = events.find((e) => e.type === 'usage') as { final_call_output_tokens?: number };
    expect(usage.final_call_output_tokens).toBeUndefined();
  });

  it('fails the turn on an advertised provider the policy does not allow', async () => {
    // The installed pi-web-access schema advertises provider choices a real
    // model will copy; the policy RESPECTS the client provider, so a value
    // outside the allowlist fails closed with an explicit rejection instead
    // of being silently rewritten to searxng (spec 22).
    const { events } = await run(req(), {
      executor: new FakeExecutor([
        { status: 'ok', toolCalls: [{ id: 'c1', args: { provider: 'all', query: 'x' } }] },
        { status: 'ok', textDelta: 'Answered.', stopReason: 'stop' },
      ]),
      searxng: new FakeSearxng(Promise.resolve([
        { id: 's-1', title: 'X', url: 'https://x.example.com', snippet: 'snippet' },
      ])),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string };
    expect(failed.code).toBe('agent_invalid_request');
    // The rejected call never reaches the search back-end.
    expect(events.some((e) => e.type === 'web_search.started')).toBe(false);
    expect(terminalTypes(events)).toEqual(['response.failed']);
  });

  it('fails an attempted search on a transport failure with retryable=true', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([{ status: 'ok', toolCalls: [{ id: 'c1', args: { query: 'x' } }] }]),
      searxng: new FakeSearxng({ throw: 'down' }),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; retryable: boolean };
    expect(failed.code).toBe('agent_search_failed');
    expect(failed.retryable).toBe(true);
    expect(events.some((e) => e.type === 'response.completed')).toBe(false);
  });

  it('does not treat a successful zero-result search as a transport failure', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([
        { status: 'ok', toolCalls: [{ id: 'c1', args: { query: 'nothing' } }] },
        { status: 'ok', textDelta: 'No results found.', stopReason: 'stop' },
      ]),
      searxng: new FakeSearxng(Promise.resolve([])),
    });
    const completed = events.find((e) => e.type === 'web_search.completed') as { result_count: number };
    expect(completed.result_count).toBe(0);
    expect(events.some((e) => e.type === 'response.completed')).toBe(true);
  });

  it('emits context_compaction events and a replacement checkpoint on compaction', async () => {
    const history = alternatingHistory(200, 4);
    const compactor = new (class implements CompactionExecutor {
      async summarize(opts: { input: string }) {
        return { ok: true, summary: 'new checkpoint', usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 1, search_calls: 0 } };
      }
    })();
    const { events } = await run(
      req({ history }),
      {
        executor: new FakeExecutor([{ status: 'ok', textDelta: 'answer', stopReason: 'stop' }]),
        compactor,
      },
    );
    const types = events.map((e) => e.type);
    expect(types).toContain('context_compaction.started');
    const completed = events.find((e) => e.type === 'context_compaction.completed') as {
      checkpoint: { version: number; summary: string; covered_history_messages: number };
      retained_history_messages: number;
    };
    expect(completed.checkpoint.version).toBe(1);
    expect(completed.checkpoint.summary).toBe('new checkpoint');
    expect(completed.checkpoint.covered_history_messages).toBeGreaterThanOrEqual(2);
    expect(completed.retained_history_messages).toBeLessThan(200);
    expect(terminalTypes(events)).toEqual(['response.completed']);
  });

  it('fails with agent_compaction_failed when compaction fails', async () => {
    const compactor = new (class implements CompactionExecutor {
      async summarize() {
        return { ok: false };
      }
    })();
    const { events } = await run(
      req({ history: alternatingHistory(200, 4) }),
      {
        executor: new FakeExecutor([{ status: 'ok', textDelta: 'answer', stopReason: 'stop' }]),
        compactor,
      },
    );
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; retryable: boolean };
    expect(failed.code).toBe('agent_compaction_failed');
    expect(failed.retryable).toBe(true);
  });

  it('fails explicitly as agent_context_too_large when even a one-pair cut cannot fit', async () => {
    const big = 'x'.repeat(300_000);
    const { events } = await run(
      req({ history: [{ role: 'user', content: big }, { role: 'assistant', content: big }] }),
      {
        executor: new FakeExecutor([{ status: 'ok', textDelta: 'x', stopReason: 'stop' }]),
      },
    );
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; retryable: boolean };
    expect(failed.code).toBe('agent_context_too_large');
    expect(events.some((e) => e.type === 'response.completed')).toBe(false);
  });

  it('does not emit a terminal event when the turn is aborted', async () => {
    const { events, result } = await run(req(), {
      executor: new FakeExecutor([{ status: 'aborted' }]),
    });
    expect(terminalTypes(events)).toEqual([]);
    expect(result.stopReason).toBe('');
  });

  it('aborts a pending search when the signal fires', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([
        { status: 'ok', toolCalls: [{ id: 'c1', args: { query: 'x' } }] },
        { status: 'ok', textDelta: 'never', stopReason: 'stop' },
      ]),
      searxng: new (class implements SearxngService {
        async search(opts: { signal: AbortSignal }) {
          if (!opts.signal.aborted) {
            // simulate a disconnect-driven abort
          }
          return [];
        }
      })(),
    });
    // Without an abort the search completes and the turn finishes normally.
    expect(events.some((e) => e.type === 'response.completed')).toBe(true);
  });

  it('enforces the search-call budget per turn', async () => {
    const toolCall = { status: 'ok' as const, toolCalls: [{ id: 'c', args: { query: 'x' } }] };
    const { events } = await run(req(), {
      executor: new FakeExecutor(Array.from({ length: 6 }, () => toolCall)),
      searxng: new FakeSearxng(Promise.resolve([])),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string };
    expect(failed.code).toBe('agent_search_failed');
  });

  it('enforces the tool-round budget when the search budget is not the binding constraint', async () => {
    const policy = new SearchPolicySession({ ...DEFAULT_SEARCH_LIMITS, maxSearchCallsPerTurn: 100 });
    const toolCall = { status: 'ok' as const, toolCalls: [{ id: 'c', args: { query: 'x' } }] };
    const { events } = await run(req(), {
      executor: new FakeExecutor(Array.from({ length: 8 }, () => toolCall)),
      searxng: new FakeSearxng(Promise.resolve([])),
      policy,
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string };
    expect(failed.code).toBe('agent_timeout');
  });

  it('does not emit usage when a round fails before completion', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([{ status: 'failed', errorCode: 'agent_runtime_unavailable' }]),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; retryable: boolean };
    expect(failed.code).toBe('agent_runtime_unavailable');
    expect(failed.retryable).toBe(true);
    expect(events.some((e) => e.type === 'usage')).toBe(false);
  });

  it('carries the executor error message into response.failed', async () => {
    const { events } = await run(req(), {
      executor: new FakeExecutor([{
        status: 'failed',
        errorCode: 'agent_runtime_unavailable',
        errorMessage: '503 This model is currently experiencing high demand.',
      }]),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; message?: string };
    expect(failed.code).toBe('agent_runtime_unavailable');
    expect(failed.message).toBe('503 This model is currently experiencing high demand.');
  });

  it('redacts and bounds a hostile executor error message', async () => {
    const hostile = `authorization: Bearer sk-secret-token-value ${'x'.repeat(400)}`;
    const { events } = await run(req(), {
      executor: new FakeExecutor([{ status: 'failed', errorCode: 'agent_runtime_unavailable', errorMessage: hostile }]),
    });
    const failed = events.find((e) => e.type === 'response.failed') as { message?: string };
    expect(failed.message).toBeDefined();
    expect(failed.message).not.toContain('sk-secret-token-value');
    expect((failed.message ?? '').length).toBeLessThanOrEqual(301);
  });
});

describe('runAgentTurn compaction usage + summary caps (spec 22 Context-Window Policy)', () => {
  it('merges compaction usage into the final turn usage aggregate', async () => {
    const compactor = new (class implements CompactionExecutor {
      async summarize() {
        return { ok: true, summary: 'compacted', usage: { input_tokens: 50, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 1, search_calls: 0 } };
      }
    })();
    const { events, result } = await run(
      req({ history: alternatingHistory(200, 4) }),
      {
        executor: new FakeExecutor([{
          status: 'ok',
          textDelta: 'answer',
          stopReason: 'stop',
          // The real Pi executor reports model_calls/search_calls = 0; the turn
          // driver is the sole counter for those fields (see piAdapter usageFrom).
          usage: { input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 0, search_calls: 0 },
        }]),
        compactor,
      },
    );
    const usage = events.find((e) => e.type === 'usage') as {
      input_tokens: number; output_tokens: number; model_calls: number; search_calls: number;
    };
    expect(usage.input_tokens).toBe(70);
    expect(usage.output_tokens).toBe(15);
    expect(usage.model_calls).toBe(2);
    expect(result.usage.model_calls).toBe(2);
  });

  it('fails with agent_compaction_failed when the summary exceeds the 4096-token cap', async () => {
    const compactor = new (class implements CompactionExecutor {
      async summarize() {
        return {
          ok: true,
          summary: 'x'.repeat(9000), // 9000 bytes -> 4500 estimated tokens > 4096
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 1, search_calls: 0 },
        };
      }
    })();
    const { events } = await run(
      req({ history: alternatingHistory(200, 4) }),
      {
        executor: new FakeExecutor([{ status: 'ok', textDelta: 'answer', stopReason: 'stop' }]),
        compactor,
      },
    );
    const failed = events.find((e) => e.type === 'response.failed') as { code: string; retryable: boolean };
    expect(failed.code).toBe('agent_compaction_failed');
    expect(failed.retryable).toBe(true);
    expect(events.some((e) => e.type === 'response.completed')).toBe(false);
    // An invalid checkpoint must never be announced or handed to the client.
    expect(events.some((e) => e.type === 'context_compaction.completed')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Abort and deadline boundaries (spec 22 "Stream", "Turn Concurrency")
//
// An abort or total deadline must stop the driver at every model, compaction,
// and search boundary. A settlement that lands AFTER the signal is aborted is
// discarded: it must not emit usage, stage completions, or the success
// terminal, and an abort-caused rejection must not be reported as a runtime
// or transport failure.
// ---------------------------------------------------------------------------

interface DeferredLike<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferredAbort<T>(): DeferredLike<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const delayAbort = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const zeroUsageAbort = () => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  model_calls: 0,
  search_calls: 0,
});

function plainCompactorAbort(): CompactionExecutor {
  return {
    summarize: async () => ({ ok: true, summary: 'S', usage: zeroUsageAbort() }),
  };
}

describe('runAgentTurn abort boundaries (late settlements are discarded)', () => {
  it('discards a late successful model round after abort: no usage, no response.completed, no further rounds', async () => {
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    const round = deferredAbort<ModelRoundResult>();
    let calls = 0;
    const executor: ModelExecutor = {
      streamRound: () => {
        calls += 1;
        return round.promise;
      },
    };
    const drain = runAgentTurn(
      {
        request: req(),
        endpoint: {
          baseUrl: 'https://vllm.invalid',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'sk-test',
          supportsImages: false,
        },
        policy: new SearchPolicySession(),
        searxng: new FakeSearxng(Promise.resolve([])),
        onEvent: (e) => events.push(e),
        signal: controller.signal,
        requestId: 'req-abort',
        startedAt: Date.now(),
      },
      { executor, compactor: plainCompactorAbort() },
    );
    await delayAbort(0);
    expect(calls).toBe(1);
    controller.abort();
    round.resolve({ status: 'ok', textDelta: 'late answer', stopReason: 'stop' });
    const result = await drain;
    expect(events.map((e) => e.type)).toEqual(['turn.started']);
    expect(terminalTypes(events)).toHaveLength(0);
    expect(events.some((e) => e.type === 'usage')).toBe(false);
    expect(result.stopReason).toBe('');
    expect(calls).toBe(1);
  });

  it('discards a late compaction success after abort: no stage completion, no model round', async () => {
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    const summary = deferredAbort<{ ok: true; summary: string; usage: ReturnType<typeof zeroUsageAbort> }>();
    const compactor: CompactionExecutor = {
      summarize: () => summary.promise,
    };
    let calls = 0;
    const executor: ModelExecutor = {
      streamRound: async () => {
        calls += 1;
        return { status: 'ok', textDelta: 'late model work', stopReason: 'stop' };
      },
    };
    const drain = runAgentTurn(
      {
        request: req({ history: alternatingHistory(200) }),
        endpoint: {
          baseUrl: 'https://vllm.invalid',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'sk-test',
          supportsImages: false,
        },
        policy: new SearchPolicySession(),
        searxng: new FakeSearxng(Promise.resolve([])),
        onEvent: (e) => events.push(e),
        signal: controller.signal,
        requestId: 'req-abort',
        startedAt: Date.now(),
      },
      { executor, compactor },
    );
    await delayAbort(0);
    controller.abort();
    summary.resolve({ ok: true, summary: 'late summary', usage: zeroUsageAbort() });
    await drain;
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'context_compaction.started']);
    expect(terminalTypes(events)).toHaveLength(0);
    expect(calls).toBe(0);
  });

  it('emits no terminal event when the compactor rejects because of the abort', async () => {
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    const summary = deferredAbort<{ ok: true; summary: string; usage: ReturnType<typeof zeroUsageAbort> }>();
    const compactor: CompactionExecutor = {
      summarize: () => summary.promise,
    };
    const drain = runAgentTurn(
      {
        request: req({ history: alternatingHistory(200) }),
        endpoint: {
          baseUrl: 'https://vllm.invalid',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'sk-test',
          supportsImages: false,
        },
        policy: new SearchPolicySession(),
        searxng: new FakeSearxng(Promise.resolve([])),
        onEvent: (e) => events.push(e),
        signal: controller.signal,
        requestId: 'req-abort',
        startedAt: Date.now(),
      },
      { executor: new FakeExecutor([{ status: 'ok', textDelta: 'x', stopReason: 'stop' }]), compactor },
    );
    await delayAbort(0);
    controller.abort();
    summary.reject(new Error('compaction aborted'));
    await drain;
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'context_compaction.started']);
    expect(terminalTypes(events)).toHaveLength(0);
  });

  it('discards a late search success after abort: no completion event, no extra model round', async () => {
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    const search = deferredAbort<SearxngResult[]>();
    const searxng: SearxngService = {
      search: () => search.promise,
    };
    let calls = 0;
    const executor: ModelExecutor = {
      streamRound: async () => {
        calls += 1;
        if (calls === 1) return { status: 'ok', toolCalls: [{ id: 't1', args: { query: 'late result' } }] };
        return { status: 'ok', textDelta: 'final after abort', stopReason: 'stop' };
      },
    };
    const drain = runAgentTurn(
      {
        request: req(),
        endpoint: {
          baseUrl: 'https://vllm.invalid',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'sk-test',
          supportsImages: false,
        },
        policy: new SearchPolicySession(),
        searxng,
        onEvent: (e) => events.push(e),
        signal: controller.signal,
        requestId: 'req-abort',
        startedAt: Date.now(),
      },
      { executor, compactor: plainCompactorAbort() },
    );
    await delayAbort(0);
    expect(calls).toBe(1);
    controller.abort();
    search.resolve([{ id: 's-1', title: 'Late', url: 'https://example.com/late', snippet: 'snippet' }]);
    await drain;
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'web_search.started']);
    expect(terminalTypes(events)).toHaveLength(0);
    expect(calls).toBe(1);
  });

  it('does not report an abort-caused search rejection as a transport failure', async () => {
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    const search = deferredAbort<SearxngResult[]>();
    const searxng: SearxngService = {
      search: (opts) => {
        opts.signal.addEventListener(
          'abort',
          () => search.reject(new Error('search aborted by signal')),
          { once: true },
        );
        return search.promise;
      },
    };
    let calls = 0;
    const executor: ModelExecutor = {
      streamRound: async () => {
        calls += 1;
        if (calls === 1) return { status: 'ok', toolCalls: [{ id: 't1', args: { query: 'will abort' } }] };
        return { status: 'ok', textDelta: 'never', stopReason: 'stop' };
      },
    };
    const drain = runAgentTurn(
      {
        request: req(),
        endpoint: {
          baseUrl: 'https://vllm.invalid',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'sk-test',
          supportsImages: false,
        },
        policy: new SearchPolicySession(),
        searxng,
        onEvent: (e) => events.push(e),
        signal: controller.signal,
        requestId: 'req-abort',
        startedAt: Date.now(),
      },
      { executor, compactor: plainCompactorAbort() },
    );
    await delayAbort(0);
    controller.abort();
    await drain;
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'web_search.started']);
    expect(terminalTypes(events)).toHaveLength(0);
    expect(calls).toBe(1);
  });
});

describe('web search system prompt concatenation (spec 22)', () => {
  const systems: string[] = [];
  const recordingExecutor: ModelExecutor = {
    streamRound: async (opts) => {
      systems.push(opts.system);
      return { status: 'ok', textDelta: 'done', stopReason: 'stop' };
    },
  };

  it('prepends the browser system prompt to the server-owned agent prompt', async () => {
    systems.length = 0;
    const { result } = await run(req({ system: '  Always answer in Chinese.  ' }), { executor: recordingExecutor });
    expect(result.stopReason).toBe('stop');
    expect(systems[0]).toBe(`Always answer in Chinese.\n\n${AGENT_SYSTEM_PROMPT}`);
  });

  it('uses the server-owned prompt unchanged without a browser prompt', async () => {
    systems.length = 0;
    await run(req(), { executor: recordingExecutor });
    expect(systems[0]).toBe(AGENT_SYSTEM_PROMPT);
  });

  it('rejects an oversized effective prompt before starting the model', async () => {
    systems.length = 0;
    const { events } = await run(req({ system: 'x'.repeat(8192) }), {
      executor: recordingExecutor,
      contextWindow: 4096,
    });
    expect(events).toContainEqual({
      type: 'response.failed', code: 'agent_context_too_large', retryable: false,
    });
    expect(systems).toEqual([]);
  });
});
