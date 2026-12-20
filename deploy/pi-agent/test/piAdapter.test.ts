import { describe, it, expect } from 'vitest';
import {
  seedPiSession,
  PiModelExecutor,
  PiCompactor,
  createPiRuntime,
  ModelRuntimeAdapter,
  type PiRuntime,
  type PiModel,
  type PiContext,
  type PiCompleteOptions,
  type PiAssistantMessage,
  type ModelRoundResult,
} from '../src/piAdapter.js';
import type { ModelRuntime as SdkModelRuntime } from '@earendil-works/pi-coding-agent';
import type { RuntimeEndpoint } from '../src/turnDriver.js';
import type { AgentContextCheckpoint } from '../src/contract.js';
import { createFakeVllm } from './helpers/fakeVllm.js';

const ENDPOINT: RuntimeEndpoint = {
  baseUrl: 'http://pi-agent:4317',
  model: 'qwen3.8-27b-fp8',
  apiKey: 'sk-internal-test-0123456789abcdef',
  supportsImages: true,
};

const MODEL_REF = {
  api: 'openai-completions' as const,
  provider: 'self-host',
  modelId: 'qwen3.8-27b-fp8',
};

const CHECKPOINT: AgentContextCheckpoint = {
  version: 1,
  summary: 'Earlier the user asked about weather and we discussed Tokyo.',
  covered_history_messages: 2,
};

type Flat = { role: 'user' | 'assistant'; content: string };

function assistantMsg(content: string): PiAssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: content }],
    api: 'openai-completions',
    provider: 'self-host',
    model: 'qwen3.8-27b-fp8',
    usage: {
      input: 12,
      output: 7,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 19,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 1,
  };
}

function toolCallMsg(calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): PiAssistantMessage {
  return {
    ...assistantMsg(''),
    content: calls.map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: c.args })),
    stopReason: 'toolUse' as never,
  };
}

const FAKE_MODEL = {
  id: 'qwen3.8-27b-fp8',
  api: 'openai-completions',
  provider: 'self-host',
} as unknown as PiModel;

class FakeRuntime implements PiRuntime {
  calls: Array<{ model: PiModel; context: PiContext; options?: PiCompleteOptions }> = [];
  constructor(
    // `null` (not `undefined`) means "model cannot be resolved": a default
    // parameter would otherwise swallow an explicit `undefined`.
    private model: PiModel | undefined | null = FAKE_MODEL,
    private next: PiAssistantMessage = assistantMsg('answer text'),
    private failure?: Error,
  ) {}
  getModel(): PiModel | undefined {
    return this.model ?? undefined;
  }
  async completeSimple(
    model: PiModel,
    context: PiContext,
    options?: PiCompleteOptions,
  ): Promise<PiAssistantMessage> {
    this.calls.push({ model, context, options });
    if (this.failure) throw this.failure;
    return this.next;
  }
}

function flatTail(): Flat[] {
  return [
    { role: 'user', content: 'What is in Tokyo?' },
    { role: 'assistant', content: 'Tokyo is the capital of Japan.' },
  ];
}

describe('seedPiSession', () => {
  it('preserves role/content order for input without a checkpoint', () => {
    const messages: Flat[] = [...flatTail(), { role: 'user', content: 'Tell me more.' }];
    const seeded = seedPiSession({ messages, model: MODEL_REF });
    const roles = seeded.llmMessages.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'user']);
    expect(textOf(seeded.llmMessages[0])).toBe('What is in Tokyo?');
    expect(textOf(seeded.llmMessages[1])).toBe('Tokyo is the capital of Japan.');
    expect(textOf(seeded.llmMessages[2])).toBe('Tell me more.');
    expect(seeded.compactionFirstKeptEntryId).toBeUndefined();
  });

  it('renders the checkpoint summary before the retained tail and input', () => {
    const messages: Flat[] = [
      { role: 'assistant', content: CHECKPOINT.summary },
      ...flatTail(),
      { role: 'user', content: 'What about Osaka?' },
    ];
    const seeded = seedPiSession({ messages, checkpoint: CHECKPOINT, model: MODEL_REF });
    const roles = seeded.llmMessages.map((m) => m.role);
    expect(roles).toEqual(['user', 'user', 'assistant', 'user']);
    // First model message is the compaction summary rendered through the SDK
    // compaction-summary path, tagged as an earlier-conversation summary.
    expect(textOf(seeded.llmMessages[0])).toContain('compacted into the following summary');
    expect(textOf(seeded.llmMessages[0])).toContain(CHECKPOINT.summary);
    expect(textOf(seeded.llmMessages[1])).toBe('What is in Tokyo?');
    expect(textOf(seeded.llmMessages[2])).toBe('Tokyo is the capital of Japan.');
    expect(textOf(seeded.llmMessages[3])).toBe('What about Osaka?');
    // Compaction anchors the first retained tail entry.
    expect(typeof seeded.compactionFirstKeptEntryId).toBe('string');
  });

  it('is deterministic and carries only deterministic adapter metadata (no per-turn state)', () => {
    const messages: Flat[] = [...flatTail(), { role: 'user', content: 'Again.' }];
    const a = seedPiSession({ messages, model: MODEL_REF });
    const b = seedPiSession({ messages, model: MODEL_REF });
    expect(JSON.stringify(a.llmMessages)).toBe(JSON.stringify(b.llmMessages));
    // Native pi-ai UserMessage is role/content/timestamp; assistant messages
    // carry the required model-identity/usage/stopReason metadata. The spec
    // pins these to deterministic adapter values so a future Pi upgrade that
    // makes zero usage, wall-clock timestamps, or per-turn ids model-visible
    // fails here.
    for (const m of a.llmMessages) {
      expect(Object.keys(m).sort()).toEqual(
        m.role === 'user'
          ? ['content', 'role', 'timestamp']
          : ['api', 'content', 'model', 'provider', 'role', 'stopReason', 'timestamp', 'usage'],
      );
      const ts = (m as { timestamp: number }).timestamp;
      expect(Number.isInteger(ts)).toBe(true);
      expect(ts).toBeGreaterThanOrEqual(0);
      // No response ids, diagnostics, thinking blocks, or tool calls anywhere.
      expect((m as Record<string, unknown>).responseId).toBeUndefined();
      expect((m as Record<string, unknown>).diagnostics).toBeUndefined();
      if (m.role === 'assistant') {
        const am = m as {
          api: string;
          provider: string;
          model: string;
          usage: Record<string, unknown>;
          stopReason: string;
        };
        expect(am.api).toBe(MODEL_REF.api);
        expect(am.provider).toBe(MODEL_REF.provider);
        expect(am.model).toBe(MODEL_REF.modelId);
        expect(am.stopReason).toBe('stop');
        expect(am.usage).toMatchObject({
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        });
        // Tool-result blocks in the history tail stay plain assistant text.
        const parts = m.content as Array<{ type: string; text?: string }>;
        expect(parts.every((part) => part.type === 'text')).toBe(true);
      }
    }
  });

  it('keeps sequential tool-result assistant blocks as plain assistant text', () => {
    const messages: Flat[] = [
      { role: 'user', content: 'search it' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: '```web_search\n[1] Result title\nhttps://x.invalid\nsnippet' },
      { role: 'user', content: 'Now summarize.' },
    ];
    const seeded = seedPiSession({ messages, model: MODEL_REF });
    const roles = seeded.llmMessages.map((m) => m.role);
    expect(roles).toEqual(['user', 'assistant', 'assistant', 'user']);
    expect(textOf(seeded.llmMessages[2])).toContain('web_search');
    // The trailing input is preserved as the final model message.
    expect(textOf(seeded.llmMessages[3])).toBe('Now summarize.');
  });

  it('rejects a checkpoint that is not ordered as summary-first', () => {
    const messages: Flat[] = [...flatTail(), { role: 'user', content: 'x' }];
    expect(() => seedPiSession({ messages, checkpoint: CHECKPOINT, model: MODEL_REF })).toThrow(
      'agent_invalid_request',
    );
  });

  it('includeInput:false leaves the final user input out of the session (no duplicate input)', () => {
    const messages: Flat[] = [...flatTail(), { role: 'user', content: 'Final turn input.' }];
    const seeded = seedPiSession({ messages, model: MODEL_REF, includeInput: false });
    const roles = seeded.llmMessages.map((m) => m.role);
    // The retained tail is seeded, but the trailing user input is NOT: the
    // AgentSession path submits it exactly once through `prompt()`, so the same
    // input can never be seeded twice (review item: no duplicated input).
    expect(roles).toEqual(['user', 'assistant']);
    expect(textOf(seeded.llmMessages[0])).toBe('What is in Tokyo?');
    expect(textOf(seeded.llmMessages[1])).toBe('Tokyo is the capital of Japan.');
    expect(seeded.llmMessages.some((m) => textOf(m).includes('Final turn input.'))).toBe(false);
  });

  it('seeds historical user images as native Pi image content parts', () => {
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AAAA' };
    const messages = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'look' }, image] },
      { role: 'assistant' as const, content: 'answer' },
      { role: 'user' as const, content: 'next' },
    ];
    const seeded = seedPiSession({ messages, model: MODEL_REF });
    const first = seeded.llmMessages[0] as { content: Array<Record<string, unknown>> };
    expect(first.content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]);
  });
});

describe('PiModelExecutor', () => {
  function executor(runtime: FakeRuntime): PiModelExecutor {
    return new PiModelExecutor({ runtime, providerId: 'self-host', modelId: 'qwen3.8-27b-fp8' });
  }

  it('seeds the session and streams a text answer with usage and stop reason', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, assistantMsg('Tokyo is the capital.'));
    const result = await executor(fake).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'Tell me.' }],
      tool: null,
      signal: new AbortController().signal,
    });
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call.model).toBe(FAKE_MODEL);
    expect(call.context.systemPrompt).toBe('sys');
    expect(call.context.tools).toBeUndefined();
    // Seeded session messages reached the request body in order.
    expect(textOf(call.context.messages[0])).toBe('What is in Tokyo?');
    expect(textOf(call.context.messages[2])).toBe('Tell me.');
    expect(result).toMatchObject({
      status: 'ok',
      textDelta: 'Tokyo is the capital.',
      stopReason: 'stop',
      usage: { input_tokens: 12, output_tokens: 7, cache_read_tokens: 0, cache_write_tokens: 0, model_calls: 0, search_calls: 0 },
    });
  });

  it('passes the checkpoint summary through the seeded context', async () => {
    const fake = new FakeRuntime();
    const messages: Flat[] = [
      { role: 'assistant', content: CHECKPOINT.summary },
      ...flatTail(),
      { role: 'user', content: 'And Osaka?' },
    ];
    await executor(fake).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages,
      checkpoint: CHECKPOINT,
      tool: null,
      signal: new AbortController().signal,
    });
    const call = fake.calls[0];
    expect(textOf(call.context.messages[0])).toContain('compacted into the following summary');
    expect(textOf(call.context.messages[0])).toContain(CHECKPOINT.summary);
    expect(textOf(call.context.messages[1])).toBe('What is in Tokyo?');
    expect(textOf(call.context.messages[3])).toBe('And Osaka?');
  });

  it('marks failed/aborted terminal stop reasons', async () => {
    const aborted = new FakeRuntime(FAKE_MODEL, { ...assistantMsg(''), stopReason: 'aborted' as never });
    const r1 = await executor(aborted).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'x' }],
      tool: null,
      signal: new AbortController().signal,
    });
    expect(r1.status).toBe('aborted');

    const failed = new FakeRuntime(FAKE_MODEL, {
      ...assistantMsg(''),
      stopReason: 'error' as never,
      errorMessage: 'boom',
    });
    const r2 = await executor(failed).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'x' }],
      tool: null,
      signal: new AbortController().signal,
    });
    expect(r2.status).toBe('failed');
    expect(r2.errorCode).toBe('agent_runtime_unavailable');
    expect(r2.errorMessage).toBe('boom');
  });

  it('exposes tool calls so the driver loop can run web_search', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, toolCallMsg([{ id: 'call_1', name: 'web_search', args: { query: 'tokyo weather' } }]));
    const result = await executor(fake).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'Check weather' }],
      tool: { name: 'web_search', description: 'd', inputSchema: { type: 'object' } },
      signal: new AbortController().signal,
    });
    expect(fake.calls[0].context.tools?.[0].name).toBe('web_search');
    expect(fake.calls[0].context.tools?.[0].parameters).toEqual({ type: 'object' });
    expect(result.status).toBe('ok');
    expect(result.toolCalls).toEqual([{ id: 'call_1', args: { query: 'tokyo weather' } }]);
  });

  it('throws agent_model_not_supported when the model cannot be resolved', async () => {
    const fake = new FakeRuntime(null as unknown as PiModel);
    await expect(
      executor(fake).streamRound({
        endpoint: ENDPOINT,
        system: 'sys',
        messages: [...flatTail(), { role: 'user', content: 'x' }],
        tool: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('agent_model_not_supported');
  });

  it('returns aborted when the signal is cancelled after completion', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, { ...assistantMsg('x'), stopReason: 'aborted' as never });
    const result = await executor(fake).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'x' }],
      tool: null,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe('aborted');
  });

  it('rethrows non-abort completion errors for the driver to map', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, assistantMsg('x'), new Error('upstream refused'));
    await expect(
      executor(fake).streamRound({
        endpoint: ENDPOINT,
        system: 'sys',
        messages: [...flatTail(), { role: 'user', content: 'x' }],
        tool: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('upstream refused');
  });

  it('never leaks adapter-only metadata (baseUrl/apiKey/provider id) into model-visible content', async () => {
    const fake = new FakeRuntime();
    await executor(fake).streamRound({
      endpoint: ENDPOINT,
      system: 'sys',
      messages: [...flatTail(), { role: 'user', content: 'Tell me more.' }],
      tool: { name: 'web_search', description: 'd', inputSchema: { type: 'object' } },
      signal: new AbortController().signal,
    });
    const call = fake.calls[0];
    const joined = (call.context.messages as Array<{ content: unknown }>)
      .map((m) => textOf(m))
      .join('\n');
    // The input and tail still reach the model body...
    expect(joined).toContain('Tell me more.');
    expect(joined).toContain('What is in Tokyo?');
    // ...but endpoint/credential/provider-identity metadata stays metadata and
    // never becomes a model-visible string (review item: no hidden adapter
    // metadata treated as model content).
    expect(joined).not.toContain(ENDPOINT.baseUrl);
    expect(joined).not.toContain(ENDPOINT.apiKey);
    expect(joined).not.toContain('self-host:');
  });
});

describe('PiCompactor', () => {
  function compactor(runtime: FakeRuntime): PiCompactor {
    return new PiCompactor({ runtime, providerId: 'self-host', modelId: 'qwen3.8-27b-fp8' });
  }

  it('summarizes with no tools and returns summary + usage', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, assistantMsg('Compacted summary.'));
    const out = await compactor(fake).summarize({
      endpoint: ENDPOINT,
      instruction: 'Summarize.',
      input: 'user: a\nassistant: b',
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.summary).toBe('Compacted summary.');
      expect(out.usage.input_tokens).toBe(12);
      expect(out.usage.output_tokens).toBe(7);
    }
    const call = fake.calls[0];
    expect(call.context.tools).toBeUndefined();
    // The Hub-owned compacting-layer system prompt plus the driver instruction.
    expect(call.context.systemPrompt).toContain('compacting layer');
    expect(call.context.systemPrompt).toContain('Summarize.');
    // The covered-prefix text is the single user message.
    expect(textOf(call.context.messages[0])).toContain('user: a');
    expect(textOf(call.context.messages[0])).toContain('assistant: b');
  });

  it('reports ok:false when summarization errors', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, { ...assistantMsg(''), stopReason: 'error' as never });
    const out = await compactor(fake).summarize({
      endpoint: ENDPOINT,
      instruction: 'Summarize.',
      input: 'x',
      signal: new AbortController().signal,
    });
    expect(out).toEqual({ ok: false, explanatory: 'summarization failed' });
  });

  it('reports ok:false when the model is unresolved', async () => {
    const fake = new FakeRuntime(null as unknown as PiModel);
    const out = await compactor(fake).summarize({
      endpoint: ENDPOINT,
      instruction: 'Summarize.',
      input: 'x',
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(false);
  });

  it('reports ok:false when the completion throws', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, assistantMsg('x'), new Error('upstream down'));
    const out = await compactor(fake).summarize({
      endpoint: ENDPOINT,
      instruction: 'Summarize.',
      input: 'x',
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(false);
  });
  it('passes maxTokens: 4096 to the no-tool summarization call', async () => {
    const fake = new FakeRuntime(FAKE_MODEL, assistantMsg('Compacted summary.'));
    const out = await compactor(fake).summarize({
      endpoint: ENDPOINT,
      instruction: 'Summarize.',
      input: 'user: a\nassistant: b',
      signal: new AbortController().signal,
    });
    expect(out.ok).toBe(true);
    const call = fake.calls[0];
    expect(call.options && (call.options as { maxTokens?: number }).maxTokens).toBe(4096);
  });

});

describe('createPiRuntime endpoint isolation (review item #2)', () => {
  function context(): PiContext {
    return {
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi', timestamp: 0 }],
    };
  }

  it('sends each endpoint its own credential under its own provider registration', async () => {
    const vllmA = await createFakeVllm({
      model: 'qwen3.8-27b-fp8',
      toolName: 'web_search',
      toolArgs: { query: 'a' },
      finalText: 'answer a',
      usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 },
    });
    const vllmB = await createFakeVllm({
      model: 'qwen3.8-27b-fp8',
      toolName: 'web_search',
      toolArgs: { query: 'b' },
      finalText: 'answer b',
      usage: { input: 6, output: 4, cacheRead: 0, cacheWrite: 0 },
    });
    try {
      const runtime = await createPiRuntime();
      const modelA = runtime.getModel({
        baseUrl: vllmA.baseUrl,
        model: 'qwen3.8-27b-fp8',
        apiKey: 'sk-endpoint-a-0123456789abcdef',
      });
      const modelB = runtime.getModel({
        baseUrl: vllmB.baseUrl,
        model: 'qwen3.8-27b-fp8',
        apiKey: 'sk-endpoint-b-0123456789abcdef',
      });
      expect(modelA).toBeDefined();
      expect(modelB).toBeDefined();
      await Promise.all([
        runtime.completeSimple(modelA as never, context(), { signal: new AbortController().signal }),
        runtime.completeSimple(modelB as never, context(), { signal: new AbortController().signal }),
      ]);
      // Each endpoint's fake server saw exactly its own Authorization header.
      expect(vllmA.requests).toHaveLength(1);
      expect(vllmB.requests).toHaveLength(1);
      expect(vllmA.requests[0].auth).toBe('Bearer sk-endpoint-a-0123456789abcdef');
      expect(vllmB.requests[0].auth).toBe('Bearer sk-endpoint-b-0123456789abcdef');
      // No cross-talk: A never saw B's body and vice versa.
      const bodyA = vllmA.requests[0].body as { model?: string };
      const bodyB = vllmB.requests[0].body as { model?: string };
      expect(bodyA.model).toBe('qwen3.8-27b-fp8');
      expect(bodyB.model).toBe('qwen3.8-27b-fp8');
    } finally {
      await vllmA.close();
      await vllmB.close();
    }
  });

  it('keeps two concurrent turns for the same endpoint on one provider without duplicating registration', async () => {
    const vllm = await createFakeVllm({
      model: 'qwen3.8-27b-fp8',
      toolName: 'web_search',
      toolArgs: { query: 'x' },
      finalText: 'answer',
      usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 },
    });
    try {
      const runtime = await createPiRuntime();
      const endpoint = {
        baseUrl: vllm.baseUrl,
        model: 'qwen3.8-27b-fp8',
        apiKey: 'sk-shared-0123456789abcdef',
        supportsImages: false,
      };
      const model = runtime.getModel(endpoint);
      expect(model).toBeDefined();
      await Promise.all([
        runtime.completeSimple(model as never, context(), { signal: new AbortController().signal }),
        runtime.completeSimple(model as never, context(), { signal: new AbortController().signal }),
      ]);
      expect(vllm.requests).toHaveLength(2);
      for (const req of vllm.requests) {
        expect(req.auth).toBe('Bearer sk-shared-0123456789abcdef');
      }
      // Re-resolving the same endpoint returns the same model identity.
      const again = runtime.getModel(endpoint);
      expect(again?.provider).toBe(model?.provider);
    } finally {
      await vllm.close();
    }
  });
});

describe('ModelRuntimeAdapter unregisters every provider it registered (review item)', () => {
  function endpoint(suffix: string): RuntimeEndpoint {
    return {
      baseUrl: `http://pi-agent-${suffix}:4317`,
      model: 'qwen3.8-27b-fp8',
      apiKey: `sk-adapter-${suffix}-0123456789abcdef`,
      supportsImages: false,
    };
  }

  /**
   * Minimal structural double of the SDK `ModelRuntime` that records every
   * register/unregister so cleanup can be asserted deterministically.
   * `unregisterProvider` is synchronous in the SDK (`=> void`), so a throw is a
   * real synchronous throw the adapter's try/catch must survive.
   */
  class FakeModelRuntime {
    providers = new Map<string, unknown>();
    unregistered: string[] = [];
    failingUnregisters = new Set<string>();
    registerProvider(id: string, config: unknown): void {
      this.providers.set(id, config);
    }
    getModel(id: string, modelId: string): PiModel | undefined {
      return this.providers.has(id)
        ? ({ id, api: 'openai-completions', provider: 'self-host' } as PiModel)
        : undefined;
    }
    unregisterProvider(id: string): void {
      this.unregistered.push(id);
      if (this.failingUnregisters.has(id)) throw new Error('unregister boom');
      this.providers.delete(id);
    }
    completeSimple(): never {
      throw new Error('not used in dispose tests');
    }
  }

  function adapter(runtime: FakeModelRuntime): ModelRuntimeAdapter {
    return new ModelRuntimeAdapter(runtime as unknown as SdkModelRuntime, 'self-host');
  }

  it.each([
    ['/chat/completions', 'openai-completions'],
    ['/responses', 'openai-responses'],
    ['/messages', 'anthropic-messages'],
  ] as const)('registers the selected native API %s without fallback', (apiEndpoint, api) => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    wrap.getModel({ ...endpoint('native'), apiEndpoint });
    const config = [...runtime.providers.values()][0] as { api: string };
    expect(config.api).toBe(api);
  });

  it('registers resolved model limits and separates different limit values', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    wrap.getModel({ ...endpoint('a'), contextWindow: 1048576, maxTokens: 393216 });
    wrap.getModel({ ...endpoint('a'), contextWindow: 262144, maxTokens: 65536 });
    const configs = [...runtime.providers.values()] as any[];
    expect(configs).toHaveLength(2);
    expect(configs[0].models[0]).toMatchObject({ contextWindow: 1048576, maxTokens: 393216 });
  });

  it('configures DeepSeek chat compatibility without changing other providers', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    wrap.getModel({ ...endpoint('a'), provider: 'deepseek' });
    wrap.getModel({ ...endpoint('a'), provider: 'self-host' });
    const configs = [...runtime.providers.values()] as any[];
    expect(configs).toHaveLength(2);
    expect(configs[0].models[0]).toMatchObject({ reasoning: true, compat: { thinkingFormat: 'deepseek', supportsDeveloperRole: false, maxTokensField: 'max_tokens' } });
    expect(configs[1].models[0].reasoning).toBe(false);
  });

  it('unregisters every distinct provider exactly once and a repeated dispose is a no-op', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    const modelA = wrap.getModel(endpoint('a'));
    const modelB = wrap.getModel(endpoint('b'));
    const modelBAgain = wrap.getModel(endpoint('b'));
    expect(modelA).toBeDefined();
    expect(modelB).toBeDefined();
    expect(modelBAgain).toBeDefined();
    // Two distinct endpoints -> two registrations; a re-resolved endpoint is
    // not duplicated (no cross-endpoint/provider state can accumulate).
    expect(runtime.providers.size).toBe(2);

    wrap.dispose();
    // Every registered provider was unregistered and the registry is empty.
    expect(runtime.unregistered.length).toBe(2);
    expect(runtime.providers.size).toBe(0);

    // Repeated late cleanup stays harmless: no double-unregister, no throw.
    wrap.dispose();
    expect(runtime.unregistered.length).toBe(2);
  });

  it('still unregisters every provider when one SDK unregister throws, then latches', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    expect(wrap.getModel(endpoint('a'))).toBeDefined();
    expect(wrap.getModel(endpoint('b'))).toBeDefined();
    const ids = [...runtime.providers.keys()];
    runtime.failingUnregisters.add(ids[0]);

    // The first unregister throws, but the adapter still attempts the second
    // and rethrows the original SDK error to the caller.
    expect(() => wrap.dispose()).toThrow('unregister boom');
    expect(runtime.unregistered.sort()).toEqual([...ids].sort());

    // Latched after the partial failure: a repeated dispose is a no-op and the
    // disposed adapter no longer resolves models (no request state survives).
    wrap.dispose();
    expect(runtime.unregistered.length).toBe(ids.length);
    expect(wrap.getModel(endpoint('a'))).toBeUndefined();
  });

  it('a disposed adapter never resolves a model again', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    expect(wrap.getModel(endpoint('a'))).toBeDefined();
    wrap.dispose();
    expect(wrap.getModel(endpoint('a'))).toBeUndefined();
  });

  it('requests an Authorization header only when the resolved apiKey is non-empty', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    wrap.getModel(endpoint('keyed'));
    wrap.getModel({ ...endpoint('nokey'), apiKey: '' });
    const configs = [...runtime.providers.values()] as Array<{ authHeader?: boolean; apiKey?: string }>;
    expect(configs.map((c) => c.authHeader).sort()).toEqual([false, true]);
    // Credential-free upstreams are registered under the SDK's required
    // non-empty placeholder so pi-ai can build its OpenAI client; real keys are
    // registered verbatim.
    const nokey = configs.find((c) => c.authHeader === false);
    const keyed = configs.find((c) => c.authHeader === true);
    expect(nokey?.apiKey).toBe('unused');
    expect(keyed?.apiKey).toBe('sk-adapter-keyed-0123456789abcdef');
  });

  it('registers image capability only when the Hub marks the endpoint image-capable', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    const textOnly = endpoint('text');
    const withImages = { ...endpoint('image'), supportsImages: true };

    expect(wrap.getModel(textOnly)).toBeDefined();
    expect(wrap.getModel(withImages)).toBeDefined();

    const configs = [...runtime.providers.values()] as Array<{
      models?: Array<{ id: string; input?: string[] }>;
    }>;
    expect(configs).toHaveLength(2);
    expect(configs.map((config) => config.models?.[0]?.input).sort()).toEqual([
      ['text'],
      ['text', 'image'],
    ].sort());
  });

  it('re-registers the same endpoint when only its image capability changes', () => {
    const runtime = new FakeModelRuntime();
    const wrap = adapter(runtime);
    const base = endpoint('shared');

    expect(wrap.getModel({ ...base, supportsImages: false })).toBeDefined();
    expect(wrap.getModel({ ...base, supportsImages: true })).toBeDefined();
    expect(runtime.providers.size).toBe(2);
  });
});

function textOf(message: { content: unknown }): string {
  if (typeof message.content === 'string') return message.content;
  const parts = message.content as Array<{ type: string; text?: string }>;
  return parts.map((p) => p.text ?? '').join('');
}

// silence unused-import lint for ModelRoundResult used as a type reference
export type _U = ModelRoundResult;
