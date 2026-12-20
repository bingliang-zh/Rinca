import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveModelDispatch, sendChat, setModelDispatchEntries } from './dispatch';

afterEach(() => {
  vi.unstubAllGlobals();
  setModelDispatchEntries({});
});

describe('chat dispatch model resolution', () => {
  it.each(['response.failed', 'error'])('rejects native Responses %s events after HTTP 200', async type => {
    setModelDispatchEntries({
      'self-host:test-model': { provider: 'self-host', modelId: 'test-model', endpoints: ['/responses'] },
    });
    const error = { message: 'Upstream rejected the request' };
    const data = type === 'response.failed' ? { type, response: { status: 'failed', error } } : { type, error };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`data: ${JSON.stringify(data)}\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })));
    await expect(sendChat('', [{ role: 'user', content: 'hello' }], {
      model: 'self-host:test-model', endpoint: '/responses',
    }, () => {})).rejects.toThrow(error.message);
  });

  it.each(['/chat/completions', '/responses', '/messages'] as const)(
    'omits authorization for token-free LAN native %s requests',
    async endpoint => {
      setModelDispatchEntries({
        'self-host:lan-model': { provider: 'self-host', modelId: 'lan-model', endpoints: [endpoint] },
      });
      const calls: RequestInit[] = [];
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
        calls.push(init);
        return new Response('data: [DONE]\n\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        });
      }));
      await sendChat('', [{ role: 'user', content: 'hello' }], {
        model: 'self-host:lan-model', endpoint,
      }, () => {});
      expect(calls).toHaveLength(1);
      expect(new Headers(calls[0].headers).has('Authorization')).toBe(false);
    },
  );

  it('uses the explicitly selected API surface instead of the default Responses route', async () => {
    setModelDispatchEntries({
      'self-host:multi-api': {
        provider: 'self-host',
        modelId: 'multi-api',
        endpoints: ['/responses', '/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }));

    await sendChat('token_1', [{ role: 'user', content: 'hi' }], {
      model: 'self-host:multi-api',
      endpoint: '/chat/completions',
    }, () => {});

    expect(resolveModelDispatch('self-host:multi-api', '/chat/completions')).toEqual({
      kind: 'openai-chat',
      modelId: 'multi-api',
      endpoint: '/chat/completions',
      apiPath: '/api/self-host/v1/chat/completions',
    });
    expect(calls[0].url).toBe('/api/self-host/v1/chat/completions');
  });

  it('sends provider-scoped requests with the raw upstream model id', async () => {
    setModelDispatchEntries({
      'self-host:shared-model': {
        provider: 'self-host',
        modelId: 'shared-model',
        endpoints: ['/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'self-host:shared-model' },
      () => {},
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/self-host/v1/chat/completions');
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: 'shared-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
  });

  it('uses standard max_tokens for self-host Chat-Completions requests', async () => {
    setModelDispatchEntries({
      'self-host:chat-model': {
        provider: 'self-host',
        modelId: 'chat-model',
        endpoints: ['/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'self-host:chat-model', maxTokens: 128 },
      () => {},
    );

    const body = JSON.parse(String(calls[0].init.body));
    expect(body.max_tokens).toBe(128);
    expect(body.max_completion_tokens).toBeUndefined();
  });

  it('keeps max_completion_tokens for Copilot Chat-Completions requests', async () => {
    setModelDispatchEntries({
      'copilot:gpt-5.4': {
        provider: 'copilot',
        modelId: 'gpt-5.4',
        endpoints: ['/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'copilot:gpt-5.4', maxTokens: 128 },
      () => {},
    );

    const body = JSON.parse(String(calls[0].init.body));
    expect(calls[0].url).toBe('/api/copilot/v1/chat/completions');
    expect(body.max_completion_tokens).toBe(128);
    expect(body.max_tokens).toBeUndefined();
  });

  it('passes reasoning_effort through Chat-Completions requests', async () => {
    setModelDispatchEntries({
      'self-host:chat-model': {
        provider: 'self-host',
        modelId: 'chat-model',
        endpoints: ['/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'self-host:chat-model', reasoningEffort: 'medium' },
      () => {},
    );

    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: 'chat-model',
      reasoning_effort: 'medium',
    });
  });

  it('passes reasoning through Responses requests', async () => {
    setModelDispatchEntries({
      'copilot:gpt-5.5': {
        provider: 'copilot',
        modelId: 'gpt-5.5',
        endpoints: ['/responses'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'copilot:gpt-5.5', reasoningEffort: 'high' },
      () => {},
    );

    expect(calls[0].url).toBe('/api/copilot/v1/responses');
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: 'gpt-5.5',
      reasoning: { effort: 'high' },
    });
  });

  it('encodes an image for OpenAI Chat-Completions', async () => {
    setModelDispatchEntries({
      'self-host:vision': {
        provider: 'self-host',
        modelId: 'vision',
        endpoints: ['/chat/completions'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat('token_1', [{
      role: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image', dataUrl: 'data:image/png;base64,AAAA', mediaType: 'image/png', name: 'test.png' },
      ],
    }], { model: 'self-host:vision', endpoint: '/chat/completions' }, () => {});

    expect(JSON.parse(String(calls[0].init.body)).messages[0].content).toEqual([
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });

  it('encodes an image for Responses', async () => {
    setModelDispatchEntries({
      'self-host:vision': {
        provider: 'self-host',
        modelId: 'vision',
        endpoints: ['/responses'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat('token_1', [{
      role: 'user',
      content: [{ type: 'image', dataUrl: 'data:image/jpeg;base64,BBBB', mediaType: 'image/jpeg' }],
    }], { model: 'self-host:vision', endpoint: '/responses' }, () => {});

    expect(JSON.parse(String(calls[0].init.body)).input[0].content).toEqual([
      { type: 'input_image', image_url: 'data:image/jpeg;base64,BBBB' },
    ]);
  });

  it('returns stream timing and usage metadata from a Chat-Completions stream', async () => {
    setModelDispatchEntries({
      'self-host:metrics': {
        provider: 'self-host',
        modelId: 'metrics',
        endpoints: ['/chat/completions'],
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response([
      'data: {"choices":[{"delta":{"content":"hello"}}]}',
      'data: {"choices":[],"usage":{"completion_tokens":3}}',
      'data: [DONE]',
      '',
    ].join('\n'), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })));

    const metadata = await sendChat('token_1', [{ role: 'user', content: 'hi' }], {
      model: 'self-host:metrics',
    }, () => {});

    expect(metadata.ttftMs).not.toBeNull();
    expect(metadata.durationMs).toBeGreaterThanOrEqual(0);
    expect(metadata.outputTokens).toBe(3);
    expect(metadata.outputChars).toBe(5);
    expect(metadata.decodeTokensPerSecond).not.toBeNull();
  });

  it('passes adaptive thinking effort through Anthropic Messages requests', async () => {
    setModelDispatchEntries({
      'copilot:claude-opus-4.6': {
        provider: 'copilot',
        modelId: 'claude-opus-4.6',
        endpoints: ['/messages'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'copilot:claude-opus-4.6', reasoningEffort: 'low' },
      () => {},
    );

    expect(calls[0].url).toBe('/api/copilot/v1/messages');
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: 'claude-opus-4.6',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low' },
    });
  });

  it('passes max as adaptive thinking effort without synthesizing Anthropic budgets', async () => {
    setModelDispatchEntries({
      'copilot:claude-opus-4.8': {
        provider: 'copilot',
        modelId: 'claude-opus-4.8',
        endpoints: ['/messages'],
        reasoningOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat(
      'token_1',
      [{ role: 'user', content: 'hi' }],
      { model: 'copilot:claude-opus-4.8', reasoningEffort: 'max' },
      () => {},
    );

    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      model: 'claude-opus-4.8',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' },
    });
    expect(JSON.parse(String(calls[0].init.body)).thinking.budget_tokens).toBeUndefined();
  });

  it('encodes an image for Anthropic Messages', async () => {
    setModelDispatchEntries({
      'copilot:claude-vision': {
        provider: 'copilot',
        modelId: 'claude-vision',
        endpoints: ['/messages'],
      },
    });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }));

    await sendChat('token_1', [{
      role: 'user',
      content: [{ type: 'image', dataUrl: 'data:image/png;base64,CCCC', mediaType: 'image/png' }],
    }], { model: 'copilot:claude-vision', endpoint: '/messages' }, () => {});

    expect(JSON.parse(String(calls[0].init.body)).messages[0].content).toEqual([{
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'CCCC' },
    }]);
  });
});

describe('DeepSeek official native reasoning', () => {
  it.each([
    ['/chat/completions', { max_tokens: 128, thinking: { type: 'disabled' } }],
    ['/responses', { max_output_tokens: 128, reasoning: { effort: 'none' } }],
    ['/messages', { max_tokens: 128, thinking: { type: 'disabled' } }],
  ] as const)('disables thinking for %s', async (endpoint, expected) => {
    setModelDispatchEntries({ 'deepseek:deepseek-flash': { provider: 'deepseek', modelId: 'deepseek-flash', endpoints: [endpoint] } });
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetcher);
    await sendChat('token', [{ role: 'user', content: 'hi' }], { model: 'deepseek:deepseek-flash', reasoningEffort: 'off', maxTokens: 128 }, () => {});
    const body = JSON.parse(String(fetcher.mock.calls[0][1]?.body));
    expect(body).toMatchObject(expected);
    expect(body.max_completion_tokens).toBeUndefined();
  });
});

describe('self-host native reasoning off', () => {
  // Per spec 60 "Standard Request Contract": off is the API's standard off
  // field, and an endpoint that declares no tiers receives neither field.
  const send = async (model: string, efforts: string[]) => {
    setModelDispatchEntries({
      [`self-host:${model}`]: {
        provider: 'self-host', modelId: model, endpoints: ['/messages'],
        reasoningOptionsByEndpoint: { '/messages': efforts },
      },
    });
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetcher);
    await sendChat('token', [{ role: 'user', content: 'hi' }], {
      model: `self-host:${model}`, endpoint: '/messages', reasoningEffort: 'off', maxTokens: 128,
    }, () => {});
    return JSON.parse(String(fetcher.mock.calls[0][1]?.body));
  };

  it('sends the Anthropic disabled value where the endpoint declares none', async () => {
    expect(await send('strata-like', ['none', 'low'])).toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('sends no reasoning field where the endpoint declares no tiers', async () => {
    const body = await send('dsv41-like', []);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
  });
});
