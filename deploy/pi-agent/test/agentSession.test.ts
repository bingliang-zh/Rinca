/**
 * Integration tests for the real Pi `AgentSession` runtime (review item #1).
 *
 * These tests run the genuine Pi SDK tool loop against fake OpenAI-compatible
 * vLLM and SearXNG back-ends. They prove:
 *  - one `streamRound` runs the full internal Pi tool loop (tool call + final
 *    answer) against the fresh per-turn runtime/provider;
 *  - the public event surface is exactly the mapped subset (web_search.started/
 *    completed, output_text.delta, snake_case usage)
 *  - unsafe result URLs are dropped before they reach public `sources`;
 *  - the driver's own SearXNG loop is never used when the real runtime is
 *    installed ("must not search" stub);
 *  - a single shared runtime adapter isolates two endpoints by key/credential
 *    even under concurrency (review item #2).
 *
 * The fake vLLM emits `prompt_tokens`/`completion_tokens` (with
 * `prompt_tokens_details.cached_tokens`) because pi-ai ignores the
 * `input_tokens`/`output_tokens` aliases.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { PiAgentSessionRuntime, createPiSdkProbe, probePiSdkWith, runPiSdkProbe } from '../src/agentSession.js';
import { createPiRuntimeAdapter, type ModelRuntimeAdapter } from '../src/piAdapter.js';
import { DEFAULT_SEARCH_LIMITS, SearchPolicySession } from '../src/policy.js';
import {
  runAgentTurn,
  WEB_SEARCH_TOOL,
  type CompactionExecutor,
  type RuntimeEndpoint,
  type SearxngService,
} from '../src/turnDriver.js';
import type { AgentChatRequest, AgentUsage, TurnEvent } from '../src/contract.js';
import { AGENT_SYSTEM_PROMPT } from '../src/prompts.js';
import { createFakeVllm, createFakeSearxng, type FakeSearxngHandle, type FakeVllmHandle } from './helpers/fakeVllm.js';

const MODEL = 'qwen3.8-27b-fp8';
const KEY_A = 'sk-endpoint-a-0123456789abcdef0123456789abcdef';
const KEY_B = 'sk-endpoint-b-0123456789abcdef0123456789abcdef';

interface VllmSpec {
  vllm: FakeVllmHandle;
  searxng: FakeSearxngHandle;
}

/** One full turn fixture: fake vLLM + fake SearXNG pointing at each other. */
async function startTurn(spec: {
  query: string;
  finalText: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  finalUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  toolUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  omitFinalUsage?: boolean;
  finalRoundStaggerMs?: number;
  results?: Array<{ url: string; title: string; snippet: string }>;
}): Promise<VllmSpec> {
  const searxng = await createFakeSearxng({
    results: spec.results ?? [
      { url: 'https://httpbin.org/alpha', title: 'Alpha Article', snippet: 'alpha snippet' },
      { url: 'https://httpbin.org/beta', title: 'Beta Post', snippet: 'beta snippet' },
    ],
  });
  process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
  const vllm = await createFakeVllm({
    model: MODEL,
    toolName: 'web_search',
    toolArgs: { query: spec.query },
    finalText: spec.finalText,
    usage: spec.usage ?? { input: 40, output: 12, cacheRead: 3, cacheWrite: 0 },
    finalUsage: spec.finalUsage,
    toolUsage: spec.toolUsage,
    omitFinalUsage: spec.omitFinalUsage,
    finalRoundStaggerMs: spec.finalRoundStaggerMs,
  });
  return { vllm, searxng };
}

function endpoint(baseUrl: string, apiKey: string): RuntimeEndpoint {
  return { baseUrl, model: MODEL, apiKey, supportsImages: true };
}

async function closeTurn(spec: VllmSpec): Promise<void> {
  await spec.vllm.close();
  await spec.searxng.close();
}

function collectEvents(): { events: TurnEvent[]; emit: (e: TurnEvent) => void } {
  const events: TurnEvent[] = [];
  return { events, emit: (e) => events.push(e) };
}

describe('PiAgentSessionRuntime (real AgentSession + pi-web-access)', () => {
  beforeAll(() => {
    const cfgDir = join(tmpdir(), 'pi-agent-test-config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'web-search.json'), JSON.stringify({
      searchProvider: 'searxng',
      provider: 'searxng',
      workflow: 'none',
      tools: {
        webSearch: { enabled: true },
        sourceCheck: { enabled: false },
        fetchContent: { enabled: false },
        getSearchContent: { enabled: false },
      },
      // The fake SearXNG runs on loopback; pi-web-access must be allowed to
      // reach it. Public result URLs are still filtered by the Hub's own
      // safe-source predicate before they reach the browser or the model.
      ssrf: { allowRanges: ['127.0.0.0/8'] },
    }));
    process.env.PI_CODING_AGENT_DIR = cfgDir;
  });

  afterAll(() => {
    delete process.env.SEARXNG_BASE_URL;
    delete process.env.PI_CODING_AGENT_DIR;
  });

  it.each([400, 429, 500])('fails explicitly when Pi records an upstream HTTP %i error without throwing', async status => {
    const upstream = createServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Synthetic provider failure', type: 'invalid_request_error' } }));
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Missing upstream address');
    const executor = new PiAgentSessionRuntime({
      runtime: await createPiRuntimeAdapter(), policy: new SearchPolicySession(),
    });
    try {
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(`http://127.0.0.1:${address.port}/v1`, KEY_A),
        system: 'Be concise.', messages: [{ role: 'user', content: 'Hello' }],
        tool: WEB_SEARCH_TOOL, signal: new AbortController().signal, emit,
      });
      expect(result).toMatchObject({ status: 'failed', errorCode: 'agent_runtime_unavailable' });
      expect(events.filter(event => event.type === 'output_text.delta')).toEqual([]);
    } finally {
      await executor.dispose();
      await new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()); });
    }
  });

  it('runs the whole internal Pi tool loop in one streamRound (2 vLLM requests) with a real search', async () => {
    const { vllm, searxng } = await startTurn({ query: 'tokyo weather', finalText: 'Warm and sunny in Tokyo.' });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();

      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: `You are a research assistant.\n\n${AGENT_SYSTEM_PROMPT}`,
        messages: [{ role: 'user', content: 'What is the weather in Tokyo?' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });

      // Two completions: round 1 asks for the tool, round 2 answers with the
      // tool result in context.
      expect(vllm.requests).toHaveLength(2);
      expect(vllm.requests[0].toolResultSeen).toBe(false);
      expect(vllm.requests[1].toolResultSeen).toBe(true);
      expect(searxng.queries).toContain('tokyo weather');
      for (const request of vllm.requests) {
        const body = request.body as { messages: Array<{ role: string; content: unknown }> };
        expect(body.messages.filter((message) => message.role === 'system' || message.role === 'developer'))
          .toEqual([{ role: 'system', content: `You are a research assistant.\n\n${AGENT_SYSTEM_PROMPT}` }]);
      }

      expect(result.status).toBe('ok');
      expect(result.usage).toMatchObject<Partial<AgentUsage>>({
        // pi splits `prompt_tokens` into fresh input (37) + cached read (3).
        input_tokens: 37,
        output_tokens: 12,
        cache_read_tokens: 3,
        cache_write_tokens: 0,
        model_calls: 2,
        search_calls: 1,
      });

      const started = events.find((e) => e.type === 'web_search.started');
      expect(started && started.type === 'web_search.started' && started.query_count).toBe(1);
      const completed = events.find((e) => e.type === 'web_search.completed');
      expect(completed && completed.type === 'web_search.completed').toBe(true);
      if (completed && completed.type === 'web_search.completed') {
        expect(completed.result_count).toBe(2);
        for (const s of completed.sources) expect(s.url).toMatch(/^https:\/\/httpbin\.org\//);
      }
      const deltas = events.filter((e) => e.type === 'output_text.delta');
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.map((d) => (d.type === 'output_text.delta' ? d.text : '')).join('')).toContain('Warm and sunny');
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('measures the final assistant round wall time and reports its per-round output', async () => {
    const { vllm, searxng } = await startTurn({
      query: 'timing probe',
      finalText: 'Timed final answer.',
      usage: { input: 40, output: 12, cacheRead: 3, cacheWrite: 0 },
      finalUsage: { input: 40, output: 77, cacheRead: 0, cacheWrite: 0 },
      finalRoundStaggerMs: 200,
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();

      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'What is the weather in Tokyo?' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });

      expect(result.status).toBe('ok');
      expect(vllm.requests).toHaveLength(2);
      // The fake's tool round emits no usage chunk, so the aggregate equals
      // the final round's 77 here; the per-round fields (spec 22 "Stream")
      // still must name the final round and its measured duration, which is
      // what a client divides the comparable token count by.
      expect(result.usage.output_tokens).toBe(77);
      expect(result.usage.final_call_output_tokens).toBe(77);
      // The SDK opens the round at the first streamed chunk, so the
      // bridge-measured window covers the three sleeps after it (3 x 200 ms)
      // plus processing; the upper bound keeps a wedged stream from passing.
      expect(result.usage.final_call_duration_ms).toBeGreaterThanOrEqual(550);
      expect(result.usage.final_call_duration_ms).toBeLessThan(15000);
      expect(events.some((e) => e.type === 'output_text.delta')).toBe(true);
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('does not pair a previous round token count with a final round that has no usage', async () => {
    const { vllm, searxng } = await startTurn({
      query: 'missing final usage',
      finalText: 'Final answer without usage.',
      usage: { input: 40, output: 12, cacheRead: 3, cacheWrite: 0 },
      toolUsage: { input: 40, output: 31, cacheRead: 0, cacheWrite: 0 },
      omitFinalUsage: true,
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();

      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'What is the weather?' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });

      expect(result.status).toBe('ok');
      expect(vllm.requests).toHaveLength(2);
      expect(result.usage.output_tokens).toBe(31);
      expect(result.usage.final_call_output_tokens).toBeUndefined();
      expect(result.usage.final_call_duration_ms).toBeUndefined();
      expect(events.some((e) => e.type === 'output_text.delta')).toBe(true);
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('drops unsafe result URLs (private/example) before they reach public sources', async () => {
    const { vllm, searxng } = await startTurn({
      query: 'mixed safety',
      finalText: 'Here are the results.',
      results: [
        { url: 'https://httpbin.org/safe-a', title: 'Safe A', snippet: 'ok' },
        { url: 'https://httpbin.org/safe-b', title: 'Safe B', snippet: 'ok' },
        { url: 'https://results.example/unsafe', title: 'Unsafe Example', snippet: 'bad' },
        { url: 'http://127.0.0.1:9999/private', title: 'Private', snippet: 'bad' },
      ],
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const executor = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });
      const { events, emit } = collectEvents();

      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search and report.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      expect(result.status).toBe('ok');

      const completed = events.find((e) => e.type === 'web_search.completed');
      expect(completed && completed.type === 'web_search.completed').toBe(true);
      if (completed && completed.type === 'web_search.completed') {
        const urls = completed.sources.map((s) => s.url);
        expect(urls).toHaveLength(2);
        for (const url of urls) expect(url).toMatch(/^https:\/\/httpbin\.org\//);
        expect(urls.some((u) => u.includes('.example'))).toBe(false);
        expect(urls.some((u) => u.includes('127.0.0.1'))).toBe(false);
      }
      void searxng;
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('drives the public turn sequence through runAgentTurn without using the driver search path', async () => {
    const { vllm, searxng } = await startTurn({ query: 'who is Ada Lovelace', finalText: 'Ada Lovelace was a mathematician.' });
    try {
      const runtime = await createPiRuntimeAdapter();
      const executor = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });

      // If the driver's own tool loop ever ran, this would throw and fail the
      // turn; the real runtime returns no toolCalls so it must stay dormant.
      const mustNotSearch: SearxngService = {
        async search() { throw new Error('driver SearXNG path must never run'); },
      };
      const neverCompactor: CompactionExecutor = {
        async summarize() { throw new Error('compaction must never run'); },
      };
      const request: AgentChatRequest = {
        conversation_id: 'conv-driver',
        turn_id: 'turn-driver',
        provider: 'self-host',
        model: MODEL,
        history: [],
        input: 'Who was Ada Lovelace?',
      };
      const { events, emit } = collectEvents();
      const result = await runAgentTurn(
        {
          request,
          endpoint: endpoint(vllm.baseUrl, KEY_A),
          policy: new SearchPolicySession(),
          searxng: mustNotSearch,
          onEvent: emit,
          signal: new AbortController().signal,
          requestId: 'req-driver',
          startedAt: Date.now(),
        },
        { executor, compactor: neverCompactor },
      );

      expect(result.stopReason).toBe('stop');
      const types = events.map((e) => e.type);
      expect(types[0]).toBe('turn.started');
      expect(types).toContain('web_search.started');
      expect(types).toContain('web_search.completed');
      expect(types).toContain('output_text.delta');
      expect(types.at(-2)).toBe('usage');
      expect(types.at(-1)).toBe('response.completed');

      const usage = events.filter((e) => e.type === 'usage').at(-1);
      expect(usage && usage.type === 'usage').toBe(true);
      if (usage && usage.type === 'usage') {
        // Aggregate snake_case usage across the internal Pi tool loop
        // (pi splits cached tokens out of the fresh input count).
        expect(usage.input_tokens).toBe(37);
        expect(usage.output_tokens).toBe(12);
        expect(usage.cache_read_tokens).toBe(3);
        expect(usage.cache_write_tokens).toBe(0);
        expect(usage.model_calls).toBe(2);
        expect(usage.search_calls).toBe(1);
      }
      expect(searxng.queries).toContain('who is Ada Lovelace');
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('throws agent_model_not_supported when the endpoint model cannot be resolved', async () => {
    const stub = { getModel: () => undefined } as unknown as ModelRuntimeAdapter;
    const executor = new PiAgentSessionRuntime({ runtime: stub, policy: new SearchPolicySession() });
    await expect(
      executor.streamRound({
        endpoint: {
          baseUrl: 'http://unresolvable',
          model: 'not-in-catalog',
          apiKey: KEY_A,
          supportsImages: true,
        },
        system: 's',
        messages: [{ role: 'user', content: 'hi' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('agent_model_not_supported');
  });

  it('passes current-turn images through prompt while preserving ordered text', async () => {
    const vllm = await createFakeVllm({
      model: MODEL,
      toolName: 'web_search',
      toolArgs: { query: 'image probe' },
      finalText: 'Image received.',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const executor = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });
      await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' },
          ],
        }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
      });
      expect(vllm.requests.length).toBeGreaterThan(0);
      const firstMessages = (vllm.requests[0].body as {
        messages?: Array<{ role?: string; content?: unknown }>;
      }).messages ?? [];
      const user = firstMessages.find((message) => message.role === 'user');
      expect(user?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: 'What is in this image?' }),
        expect.objectContaining({
          type: 'image_url',
          image_url: expect.objectContaining({ url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' }),
        }),
      ]));
    } finally {
      await vllm.close();
    }
  });

  it('accepts an image-only prompt with no synthesized text part', async () => {
    const { vllm, searxng } = await startTurn({
      query: 'image-only probe',
      finalText: 'Image received.',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const executor = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{
          role: 'user',
          content: [{ type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' }],
        }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
      });
      expect(result.status).toBe('ok');
      expect(vllm.requests.length).toBeGreaterThan(0);
      const firstMessages = (vllm.requests[0].body as {
        messages?: Array<{ role?: string; content?: unknown }>;
      }).messages ?? [];
      const user = firstMessages.find((message) => message.role === 'user');
      expect(user?.content).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'image_url',
          image_url: expect.objectContaining({ url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==' }),
        }),
      ]));
    } finally {
      await closeTurn({ vllm, searxng });
    }
  });

  it('isolates two endpoints on one shared runtime adapter even concurrently', async () => {
    const alpha = await createFakeVllm({
      model: MODEL, toolName: 'web_search', toolArgs: { query: 'alpha topic' }, finalText: 'Alpha answer.',
    });
    const beta = await createFakeVllm({
      model: MODEL, toolName: 'web_search', toolArgs: { query: 'beta topic' }, finalText: 'Beta answer.',
    });
    const searxng = await createFakeSearxng({
      results: [{ url: 'https://httpbin.org/shared', title: 'Shared', snippet: 'shared snippet' }],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    try {
      // ONE adapter serves two different endpoints concurrently: the per-
      // endpoint provider registry must never cross base URL or credential.
      const runtime = await createPiRuntimeAdapter();
      const runner = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });
      const runFor = (ep: RuntimeEndpoint, input: string): ReturnType<typeof runner.streamRound> =>
        runner.streamRound({
          endpoint: ep,
          system: 'You are a research assistant.',
          messages: [{ role: 'user', content: input }],
          tool: WEB_SEARCH_TOOL,
          signal: new AbortController().signal,
        });

      const [ra, rb] = await Promise.all([
        runFor(endpoint(alpha.baseUrl, KEY_A), 'Tell me about alpha.'),
        runFor(endpoint(beta.baseUrl, KEY_B), 'Tell me about beta.'),
      ]);

      expect(ra.status).toBe('ok');
      expect(rb.status).toBe('ok');

      // Every request to each fake server carried exactly its own credential.
      expect(alpha.requests.length).toBeGreaterThan(0);
      expect(beta.requests.length).toBeGreaterThan(0);
      for (const req of alpha.requests) expect(req.auth).toBe(`Bearer ${KEY_A}`);
      for (const req of beta.requests) expect(req.auth).toBe(`Bearer ${KEY_B}`);
      // And the queries actually landed on the shared SearXNG backend.
      expect(searxng.queries.sort()).toEqual(['alpha topic', 'beta topic'].sort());
    } finally {
      await alpha.close();
      await beta.close();
      await searxng.close();
    }
  });

  it('fails the turn explicitly when the SearXNG search transport fails (no green success)', async () => {
    const searxng = await createFakeSearxng({ results: [], fail: true });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL, toolName: 'web_search', toolArgs: { query: 'transport failure probe' }, finalText: 'should never surface as ok',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search for the latest news and answer.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      expect(result.status).toBe('failed');
      if (result.status === 'failed') expect(result.errorCode).toBe('agent_search_failed');
      // The failed transport still observed the attempted search.
      expect(searxng.queries).toContain('transport failure probe');
      const completed = events.find((e) => e.type === 'web_search.completed');
      expect(completed && completed.type === 'web_search.completed').toBe(true);
      if (completed && completed.type === 'web_search.completed') expect(completed.result_count).toBe(0);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('fails the turn explicitly when ONE of several SearXNG queries fails (partial transport failure)', async () => {
    // pi-web-access aggregates per-query results: one query returns a real
    // result and the other hits an HTTP 500. The turn must still fail closed
    // because not every query succeeded (review round 3, finding #1).
    const searxng = await createFakeSearxng({
      results: [{ url: 'https://httpbin.org/ok', title: 'OK', snippet: 'ok snippet' }],
      failQueries: ['bad query'],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL,
      toolName: 'web_search',
      toolArgs: { queries: ['ok query', 'bad query'] },
      finalText: 'must not surface as ok',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search both topics and answer.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      // The turn must not return a green ok even though one query succeeded.
      expect(result.status).toBe('failed');
      if (result.status === 'failed') expect(result.errorCode).toBe('agent_search_failed');
      // Both queries were actually attempted against SearXNG.
      expect(searxng.queries.sort()).toEqual(['bad query', 'ok query']);
      const completed = events.find((e) => e.type === 'web_search.completed');
      expect(completed && completed.type === 'web_search.completed').toBe(true);
      if (completed && completed.type === 'web_search.completed') expect(completed.result_count).toBe(1);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('clamps the public web_search.started query_count to the policy-approved list', async () => {
    // The model requests 3 queries; the per-search cap is 2. web_search.started
    // must report the approved count (2), never the raw model request (3), and
    // only the approved queries may reach SearXNG (review: metadata truth).
    const searxng = await createFakeSearxng({
      results: [
        { url: 'https://httpbin.org/one', title: 'One', snippet: 'one' },
        { url: 'https://httpbin.org/two', title: 'Two', snippet: 'two' },
        { url: 'https://httpbin.org/three', title: 'Three', snippet: 'three' },
      ],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL,
      toolName: 'web_search',
      toolArgs: { queries: ['tokyo', 'osaka', 'kyoto'] }, // 3 raw queries
      finalText: 'Three Japanese cities.',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession();
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search three cities and answer.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      expect(result.status).toBe('ok');
      const started = events.find((e) => e.type === 'web_search.started');
      expect(started && started.type === 'web_search.started' && started.query_count).toBe(2);
      // Only the first two (approved) queries reach SearXNG.
      expect(searxng.queries.sort()).toEqual(['osaka', 'tokyo']);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('surfaces the precise agent_invalid_request code for a blocked tool call', async () => {
    // A tool call with no usable query (query/queries absent) is still
    // blocked by the policy extension (policy.failureCode =
    // agent_invalid_request). Even if the loop later observes a
    // transport-style flag, terminalFailure must keep the precise policy
    // code instead of masking it with agent_search_failed.
    const searxng = await createFakeSearxng({
      results: [{ url: 'https://httpbin.org/noop', title: 'Noop', snippet: 'noop' }],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL,
      toolName: 'web_search',
      toolArgs: { bogus: 'no usable query carrier' },
      finalText: 'must not surface',
      loopToolRounds: 1,
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const searchResults: Array<{ resultCount: number }> = [];
      const executor = new PiAgentSessionRuntime({
        runtime,
        policy: new SearchPolicySession(),
        hooks: {
          onSearchResult: ({ resultCount }) => searchResults.push({ resultCount }),
        },
      });
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Go.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      expect(result.status).toBe('failed');
      if (result.status === 'failed') expect(result.errorCode).toBe('agent_invalid_request');
      // No approved search ran (the call was blocked before execution).
      expect(searxng.queries).toEqual([]);
      expect(events.filter((event) => event.type === 'web_search.started')).toEqual([]);
      expect(events.filter((event) => event.type === 'web_search.completed')).toEqual([]);
      expect(result.usage?.search_calls).toBe(0);
      expect(searchResults).toEqual([]);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('pairs parallel tool calls by toolCallId: a blocked sibling cannot consume the approved slot', async () => {
    // Round 1 emits two PARALLEL web_search calls in one assistant message:
    //   call_ok  -> approved; runs the real fake SearXNG search
    //   call_bad -> blocked by policy (no usable query), terminate:true
    // The SDK finalizes a blocked call IMMEDIATELY during batch preparation,
    // so call_bad's tool_execution_end lands BEFORE the still-in-flight
    // call_ok's end. With the old counter-based pairing that early end would
    // consume the single approved slot: the approved search's
    // web_search.completed + sources would be suppressed and a spurious
    // completed (result_count 0) would surface for the blocked error body.
    // toolCallId pairing keeps the two calls strictly apart.
    const searxng = await createFakeSearxng({
      results: [
        { url: 'https://httpbin.org/alpha', title: 'Alpha Article', snippet: 'alpha snippet' },
        { url: 'https://httpbin.org/beta', title: 'Beta Post', snippet: 'beta snippet' },
      ],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL,
      toolName: 'web_search',
      toolArgs: { query: 'ok query' },
      toolCallBatch: [
        { id: 'call_ok', arguments: JSON.stringify({ query: 'ok query' }) },
        { id: 'call_bad', arguments: JSON.stringify({ bogus: 'no usable query carrier' }) },
      ],
      finalText: 'One search approved, one malformed.',
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const searchResults: Array<{ resultCount: number; sources: Array<{ url: string }> }> = [];
      const executor = new PiAgentSessionRuntime({
        runtime,
        policy: new SearchPolicySession(),
        hooks: {
          onSearchResult: ({ resultCount, sources }) =>
            searchResults.push({ resultCount, sources: sources.map((src) => ({ url: src.url })) }),
        },
      });
      const { events, emit } = collectEvents();
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search twice in parallel; one of them is malformed.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
        emit,
      });
      // The blocked call still surfaces the precise policy failure; the batch
      // is not fully-terminated (only call_bad carries terminate) so the loop
      // runs its final answer round.
      expect(result.status).toBe('failed');
      if (result.status === 'failed') expect(result.errorCode).toBe('agent_invalid_request');
      expect(vllm.requests).toHaveLength(2);
      expect(searxng.queries).toEqual(['ok query']);

      // Exactly one started event (the approved call) and exactly ONE
      // completed -- for the approved call, with its safe sources intact and
      // in order (no spurious zero-result completed for the blocked body).
      const started = events.filter((e) => e.type === 'web_search.started');
      expect(started).toHaveLength(1);
      const completed = events.filter((e) => e.type === 'web_search.completed');
      expect(completed).toHaveLength(1);
      if (started[0]?.type === 'web_search.started') expect(started[0].query_count).toBe(1);
      const done = completed[0];
      if (done?.type === 'web_search.completed') {
        expect(done.result_count).toBe(2);
        expect(done.sources.map((src) => src.url)).toEqual([
          'https://httpbin.org/alpha',
          'https://httpbin.org/beta',
        ]);
      }
      // The search-result hook fires exactly once, for the approved call.
      expect(searchResults).toEqual([{
        resultCount: 2,
        sources: [
          { url: 'https://httpbin.org/alpha' },
          { url: 'https://httpbin.org/beta' },
        ],
      }]);
      expect(result.usage?.search_calls).toBe(1);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('enforces the per-turn model/tool round cap inside the Pi internal loop', async () => {
    // The fake model keeps issuing web_search tool calls far past the 4-round
    // cap (search budget raised so only the round cap can trip); the runtime
    // must abort and fail instead of letting Pi keep going.
    const searxng = await createFakeSearxng({
      results: [{ url: 'https://httpbin.org/round', title: 'Round', snippet: 'round snippet' }],
    });
    process.env.SEARXNG_BASE_URL = `http://127.0.0.1:${searxng.port}`;
    const vllm = await createFakeVllm({
      model: MODEL, toolName: 'web_search', toolArgs: { query: 'loop probe' }, finalText: 'terminal answer',
      loopToolRounds: 12,
    });
    try {
      const runtime = await createPiRuntimeAdapter();
      const policy = new SearchPolicySession({
        ...DEFAULT_SEARCH_LIMITS,
        maxSearchCallsPerTurn: 10,
        maxToolRounds: 4,
      });
      const executor = new PiAgentSessionRuntime({ runtime, policy });
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Keep searching until I say stop.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
      });
      expect(result.status).toBe('failed');
      if (result.status === 'failed') expect(result.errorCode).toBe('agent_timeout');
      // The cap must be enforced BEFORE the next model request fires: with a
      // 4-round cap the fake vLLM must never see a 5th completion (review
      // round 3, finding #2). The 4th round's tool-call message trips the cap.
      expect(vllm.requests.length).toBeLessThanOrEqual(4);
    } finally {
      await vllm.close();
      await searxng.close();
    }
  });

  it('removes its request-scoped scratch directory after the turn', async () => {
    const scratchBase = join(tmpdir(), 'pi-agent');
    rmSync(scratchBase, { recursive: true, force: true });
    const { vllm, searxng } = await startTurn({ query: 'cleanup probe', finalText: 'clean.' });
    try {
      const runtime = await createPiRuntimeAdapter();
      const executor = new PiAgentSessionRuntime({ runtime, policy: new SearchPolicySession() });
      const result = await executor.streamRound({
        endpoint: endpoint(vllm.baseUrl, KEY_A),
        system: 'You are a research assistant.',
        messages: [{ role: 'user', content: 'Search once.' }],
        tool: WEB_SEARCH_TOOL,
        signal: new AbortController().signal,
      });
      expect(result.status).toBe('ok');
      // Only the request-scoped child must be cleaned up; the shared parent
      // /tmp/pi-agent may persist by design.
      const leftovers = existsSync(scratchBase) ? readdirSync(scratchBase) : [];
      expect(leftovers).toHaveLength(0);
    } finally {
      await closeTurn({ vllm, searxng });
      rmSync(scratchBase, { recursive: true, force: true });
    }
  });
});

describe('SDK/loader probe (createPiSdkProbe + runPiSdkProbe)', () => {
  it('reports the effective tool allowlist from the real session, not a hard-coded sibling constant', async () => {
    // The probe must reflect the ACTUAL pi-web-access registration on the
    // loader/session (review round 3, finding #3), so tools comes from
    // session.getActiveToolNames() and never a local constant.
    const result = await createPiSdkProbe();
    expect(result.ok).toBe(true);
    expect(result.tools).toEqual(['web_search']);
    // The upstream extension may register extra helpers (e.g. web_enable);
    // registered tools may exceed the policy allowlist.
    expect(result.registeredTools).toContain('web_search');
  });

  it('builds and disposes a real session for a live endpoint without sending a model request (no prompt)', async () => {
    const vllm = await createFakeVllm({
      model: MODEL, toolName: 'web_search', toolArgs: { query: 'probe' }, finalText: 'never used',
    });
    try {
      const result = await probePiSdkWith({
        baseUrl: vllm.baseUrl,
        model: MODEL,
        apiKey: KEY_A,
        supportsImages: true,
      });
      expect(result.ok).toBe(true);
      expect(result.tools).toEqual(['web_search']);
      // Construction + disposal only; no prompt() was ever invoked, so the
      // fake vLLM must never see a completion request.
      expect(vllm.requests).toHaveLength(0);
    } finally {
      await vllm.close();
    }
  });

  it('fails closed when pi-web-access is NOT registered (allowlist diverges from web_search)', async () => {
    // With no extension paths the loader registers nothing, so the real
    // effective allowlist is empty and the probe must NOT claim success.
    const result = await runPiSdkProbe({
      endpoint: {
        baseUrl: 'http://127.0.0.1:1',
        model: 'sdk-probe-model',
        apiKey: 'sdk-probe-key',
        supportsImages: false,
      },
      extensionPaths: [],
    });
    expect(result.ok).toBe(false);
    expect(result.tools).toEqual([]);
    expect(result.error).toMatch(/web_search/i);
  });

  it('fails closed when an extension fails to load', async () => {
    // A bogus extension path must surface as a load error and fail the probe
    // instead of being silently ignored (review round 3, finding #3).
    const result = await runPiSdkProbe({
      endpoint: {
        baseUrl: 'http://127.0.0.1:1',
        model: 'sdk-probe-model',
        apiKey: 'sdk-probe-key',
        supportsImages: false,
      },
      extensionPaths: [join(tmpdir(), 'pi-agent-missing-extension-does-not-exist', 'package.json')],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});
