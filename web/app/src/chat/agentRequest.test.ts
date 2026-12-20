import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentChatError,
  type AgentContextCheckpoint,
  type AgentEvent,
  type AgentHistorySource,
} from './agentTypes';
import { sendAgentChat } from './agentRequest';
import { fetchAgentModels } from './agent';
afterEach(() => {
  vi.unstubAllGlobals();
});
function streamResponse(text: string, status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
}
function frame(event: AgentEvent): string {
  return `event: agent\ndata: ${JSON.stringify(event)}\n\n`;
}
/* sendAgentChat reads performance.now() before it even calls fetch, so the
   fake clock must be installed by the test itself, before the call. A clock
   stubbed only when the response is produced lets the production start
   timestamp slip in from the real clock, and every derived elapsed value
   shifts down by however long the worker thread has already been alive. */
function fakeClock(tickMs = 1000) {
  let nowMs = 0;
  vi.stubGlobal('performance', { now: () => nowMs });
  return { advance() { nowMs += tickMs; } };
}
function timedStream(frames: string[], clock: { advance(): void }): Response {
  let index = 0;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    pull(controller) {
      if (index < frames.length) {
        controller.enqueue(encoder.encode(frames[index++]));
        clock.advance();
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const CHECKPOINT: AgentContextCheckpoint = {
  version: 1,
  summary: 'earlier summary',
  covered_history_messages: 4,
};
const SOURCES: AgentHistorySource[] = [
  { id: 's1', title: 'One', url: 'https://example.com/one' },
  { id: 's2', title: 'Two', url: 'https://example.com/two' },
];
describe('sendAgentChat request + stream', () => {
  it('omits authorization for token-free LAN discovery and Agent turns', async () => {
    const calls: RequestInit[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(init);
      return url.endsWith('/models')
        ? Response.json({ default_mode_enabled: true, data: [] })
        : streamResponse(frame({ type: 'response.completed', elapsed_ms: 10, stop_reason: 'stop' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    await fetchAgentModels('');
    await sendAgentChat('', {
      conversationId: 'lan-conversation', turnId: 'lan-turn', model: 'test-model',
      history: [], input: 'hello',
    }, {});
    expect(calls).toHaveLength(2);
    for (const init of calls) expect(new Headers(init.headers).has('Authorization')).toBe(false);
  });
  it('posts the correctly shaped agent-chat request', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return streamResponse(frame({ type: 'response.completed', elapsed_ms: 10, stop_reason: 'stop' }));
    }));
    await sendAgentChat('token_1', {
      conversationId: 'conv-1',
      turnId: 'turn-1',
      provider: 'openai-codex',
      model: 'Qwen3.8-8B-Instruct',
      checkpoint: CHECKPOINT,
      history: [{ role: 'assistant', content: 'kept answer', sources: SOURCES }],
      input: 'next question',
      reasoningEffort: 'low',
      endpoint: '/responses',
      system: '  Be concise.  ',
    }, {});
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/agent/chat');
    expect(calls[0].init.headers).toMatchObject({
      Authorization: 'Bearer token_1', Accept: 'text/event-stream',
    });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      conversation_id: 'conv-1',
      turn_id: 'turn-1',
      provider: 'openai-codex',
      model: 'Qwen3.8-8B-Instruct',
      checkpoint: CHECKPOINT,
      history: [{ role: 'assistant', content: 'kept answer', sources: SOURCES }],
      input: 'next question',
      reasoning_effort: 'low',
      api_endpoint: '/responses',
      system: 'Be concise.',
    });
  });
  it('posts ordered text/image parts and supports image-only input', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return streamResponse(frame({ type: 'response.completed', elapsed_ms: 10, stop_reason: 'stop' }));
    }));
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AAAA' };
    await sendAgentChat('token_1', {
      conversationId: 'conv-1', turnId: 'turn-1', model: 'vision-model',
      history: [{ role: 'user', content: [image] }],
      input: [{ type: 'text', text: 'Describe' }, image],
    }, {});
    await sendAgentChat('token_1', {
      conversationId: 'conv-1', turnId: 'turn-2', model: 'vision-model', history: [], input: [image],
    }, {});
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      history: [{ role: 'user', content: [image] }],
      input: [{ type: 'text', text: 'Describe' }, image],
    });
    expect(JSON.parse(String(calls[1].init.body)).input).toEqual([image]);
  });
  it('uses the authoritative final-round token pair for decode speed', async () => {
    const frames = [
      frame({ type: 'turn.started', conversation_id: 'c', turn_id: 't', request_id: 'r', provider: 'self-host', model: 'm' }),
      frame({ type: 'web_search.started', query_count: 1 }),
      frame({ type: 'web_search.completed', result_count: 2, sources: SOURCES }),
      frame({ type: 'output_text.delta', text: 'hello there ' }),
      frame({ type: 'usage', input_tokens: 10, output_tokens: 100, final_call_output_tokens: 60, final_call_duration_ms: 2000, model_calls: 2, search_calls: 1 }),
      frame({ type: 'response.completed', elapsed_ms: 1000, stop_reason: 'stop' }),
    ];
    const clock = fakeClock();
    vi.stubGlobal('fetch', vi.fn(async () => timedStream(frames, clock)));
    const result = await sendAgentChat('token_1', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {});
    expect(result.metadata.outputTokens).toBe(100);
    expect(result.metadata.ttftMs).toBeGreaterThan(4000);
    expect(result.metadata.ttftMs).toBeLessThan(6000);
    expect(result.metadata.decodeTokensPerSecond).toBeCloseTo(30);
    expect(result.sources).toEqual(SOURCES);
  });
  it('uses final_call_duration_ms so hidden reasoning does not inflate speed', async () => {
    const frames = [
      frame({ type: 'turn.started', conversation_id: 'c', turn_id: 't', request_id: 'r', provider: 'self-host', model: 'm' }),
      frame({ type: 'output_text.delta', text: 'hello there ' }),
      frame({ type: 'usage', input_tokens: 10, output_tokens: 900, final_call_output_tokens: 800, final_call_duration_ms: 10000, model_calls: 2, search_calls: 1 }),
      frame({ type: 'response.completed', elapsed_ms: 1000, stop_reason: 'stop' }),
    ];
    const clock = fakeClock();
    vi.stubGlobal('fetch', vi.fn(async () => timedStream(frames, clock)));
    const result = await sendAgentChat('token_1', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {});
    expect(result.metadata.ttftMs).toBeGreaterThan(2000);
    expect(result.metadata.ttftMs).toBeLessThan(4000);
    expect(result.metadata.outputTokens).toBe(900);
    expect(result.metadata.decodeTokensPerSecond).toBeCloseTo(80);
  });
  it('does not derive decode speed from aggregate output tokens', async () => {
    const frames = [
      frame({ type: 'turn.started', conversation_id: 'c', turn_id: 't', request_id: 'r', provider: 'self-host', model: 'm' }),
      frame({ type: 'output_text.delta', text: 'hello there ' }),
      frame({ type: 'usage', input_tokens: 10, output_tokens: 100, model_calls: 2, search_calls: 1 }),
      frame({ type: 'response.completed', elapsed_ms: 1000, stop_reason: 'stop' }),
    ];
    const clock = fakeClock();
    vi.stubGlobal('fetch', vi.fn(async () => timedStream(frames, clock)));
    const result = await sendAgentChat('token_1', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {});
    expect(result.metadata.ttftMs).toBeGreaterThan(2000);
    expect(result.metadata.ttftMs).toBeLessThan(4000);
    expect(result.metadata.outputTokens).toBe(100);
    expect(result.metadata.decodeTokensPerSecond).toBeNull();
    expect(result.metadata.decodeCharsPerSecond).toBeGreaterThan(0);
  });
  it('delivers turn, search, compaction, delta, and usage handlers', async () => {
    const seen: string[] = [];
    let delta = '';
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse([
      frame({ type: 'turn.started', conversation_id: 'c', turn_id: 't', request_id: 'r', provider: 'self-host', model: 'm' }),
      frame({ type: 'web_search.started', query_count: 1 }),
      frame({ type: 'web_search.completed', result_count: 2, sources: SOURCES }),
      frame({ type: 'context_compaction.started' }),
      frame({ type: 'context_compaction.completed', checkpoint: CHECKPOINT, retained_history_messages: 2, covered_history_messages: 4 }),
      frame({ type: 'output_text.delta', text: 'Hel' }),
      frame({ type: 'output_text.delta', text: 'lo' }),
      frame({ type: 'usage', input_tokens: 12, output_tokens: 5, model_calls: 1, search_calls: 1 }),
      frame({ type: 'response.completed', elapsed_ms: 100, stop_reason: 'stop' }),
    ].join(''))));
    const result = await sendAgentChat('token_1', {
      conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi',
    }, {
      onTurnStarted: () => seen.push('turn'),
      onSearchStarted: () => seen.push('search:start'),
      onSearchCompleted: () => seen.push('search:done'),
      onCompactionStarted: () => seen.push('compact:start'),
      onCompactionCompleted: () => seen.push('compact:done'),
      onDelta: (text) => { delta += text; seen.push('delta'); },
      onUsage: () => seen.push('usage'),
    });
    expect(seen).toEqual(['turn', 'search:start', 'search:done', 'compact:start', 'compact:done', 'delta', 'delta', 'usage']);
    expect(delta).toBe('Hello');
    expect(result.checkpoint).toEqual(CHECKPOINT);
    expect(result.sources).toEqual(SOURCES);
    expect(result.metadata.outputChars).toBe(5);
    expect(result.metadata.outputTokens).toBe(5);
  });
  it('throws a structured error on response.failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse([
      frame({ type: 'output_text.delta', text: 'partial' }),
      frame({ type: 'response.failed', code: 'agent_search_failed', retryable: true, message: 'SearXNG down' }),
    ].join(''))));
    await expect(sendAgentChat('t', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {}))
      .rejects.toMatchObject({ code: 'agent_search_failed', retryable: true, message: 'SearXNG down' });
  });
  it.each(['http', 'sse', 'closed', 'network'])('retains a trace ID for %s failures', async kind => {
    let sentId = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sentId = (init.headers as Record<string, string>)['X-Request-Id'];
      if (kind === 'network') throw new TypeError('Connection failed');
      if (kind === 'http') return new Response('Unavailable', {
        status: 502, headers: { 'X-Request-Id': 'canonical-server-trace' },
      });
      return streamResponse(kind === 'sse'
        ? frame({ type: 'response.failed', code: 'agent_runtime_unavailable', retryable: true }) : '');
    }));
    const error = await sendAgentChat('t', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {})
      .catch((value: unknown) => value);
    expect(sentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(error).toMatchObject({ requestId: kind === 'http' ? 'canonical-server-trace' : sentId });
  });
  it('maps pre-stream HTTP errors to structured AgentChatError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { code: 'turn_in_progress', retryable: true, message: 'busy' } }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    )));
    const err = await sendAgentChat('t', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentChatError);
    expect(err).toMatchObject({ code: 'turn_in_progress', retryable: true, message: 'busy' });
  });
  it('classifies abort and early stream closure as unavailable or aborted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('aborted', 'AbortError');
    }));
    const aborted = await sendAgentChat('t', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {})
      .catch((e: unknown) => e);
    expect(aborted).toMatchObject({ code: 'aborted', retryable: false });
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse(
      frame({ type: 'output_text.delta', text: 'no terminal' }),
    )));
    const closed = await sendAgentChat('t', { conversationId: 'c', turnId: 't', model: 'm', history: [], input: 'hi' }, {})
      .catch((e: unknown) => e);
    expect(closed).toMatchObject({ code: 'agent_runtime_unavailable', retryable: true });
  });
});
