import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  setCodexCredentials,
  setCodexNonStreamingPrefillBarrier,
  startApp,
  state,
} from './serverForwardingHarness';

  it('bridges Codex Chat Completions requests to the native Responses upstream', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({
      Authorization: 'Bearer codex-access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 7,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      object: 'chat.completion',
      model: 'gpt-5.4',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamAuthorization).toBe('Bearer codex-access-token');
    expect(state.lastUpstreamBody).toEqual({
      model: 'gpt-5.4',
      input: [{ role: 'user', content: 'hi' }],
      stream: true,
      store: false,
      instructions: '',
      include: ['reasoning.encrypted_content'],
      max_output_tokens: 7,
    });
  });

  it('bridges a non-streaming Codex Responses caller over the upstream SSE transport', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({
      Authorization: 'Bearer codex-access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        input: [{ role: 'user', content: 'hi' }],
        stream: false,
        store: true,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      id: 'resp_stream',
      model: 'gpt-5.4',
      output: expect.any(Array),
      usage: { input_tokens: 4, output_tokens: 3 },
    });
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody).toMatchObject({
      model: 'gpt-5.4',
      input: [{ role: 'user', content: 'hi' }],
      stream: true,
      store: false,
      instructions: '',
      include: ['reasoning.encrypted_content'],
    });
  });

  it('keeps a non-streaming Codex Responses caller alive during upstream prefill', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({
      Authorization: 'Bearer codex-access-token',
    });
    state.mockDelayedCodexNonStreamingResponse = true;
    let notifyUpstreamHeadersSent!: () => void;
    const upstreamHeadersSent = new Promise<void>((resolve) => {
      notifyUpstreamHeadersSent = resolve;
    });
    let releaseBody!: () => void;
    const waitForBodyRelease = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    setCodexNonStreamingPrefillBarrier({
      notifyUpstreamHeadersSent,
      waitForBodyRelease,
      releaseBody,
    });
    const key = await createApiKey();
    await startApp();

    const responsePromise = realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        input: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      // Wait until the upstream has committed its headers, then hold its body
      // open. This proves the downstream JSON keepalive arrives before the
      // first SSE event without relying on a wall-clock threshold.
      await upstreamHeadersSent;
      const res = await responsePromise;
      if (!res.body) throw new Error('Expected a streaming response body.');
      reader = res.body.getReader();
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toMatch(/application\/json/);
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toContain('\n');
    } finally {
      // Let the upstream finish before cancelling the downstream reader so
      // the test does not depend on the transport's cancellation timing.
      releaseBody();
      if (reader) await reader.cancel().catch(() => undefined);
      setCodexNonStreamingPrefillBarrier(null);
    }
    expect(state.lastUpstreamBody).toMatchObject({ stream: true });
  });

  it('applies Responses-Lite only when the Codex model manifest declares it', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({
      Authorization: 'Bearer codex-access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4-lite',
        instructions: 'Use the weather tool.',
        input: 'hi',
        tools: [{ type: 'function', name: 'weather' }],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamHeaders['x-openai-internal-codex-responses-lite']).toBe('true');
    expect(state.lastUpstreamBody).toMatchObject({
      model: 'gpt-5.4-lite',
      stream: true,
      instructions: '',
      reasoning: { effort: 'high', context: 'all_turns' },
      text: { verbosity: 'low' },
      parallel_tool_calls: false,
    });
    expect(state.lastUpstreamBody.tools).toBeUndefined();
    expect(state.lastUpstreamBody.input).toEqual([
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{ type: 'function', name: 'weather' }],
      },
      {
        role: 'developer',
        content: [{ type: 'input_text', text: 'Use the weather tool.' }],
      },
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'hi' }],
      },
    ]);
  });

  it('does not let a caller enable Responses-Lite for an ordinary Codex model', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'x-openai-internal-codex-responses-lite': 'true',
      },
      body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: false }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamHeaders['x-openai-internal-codex-responses-lite']).toBeUndefined();
  });

  it('bridges Codex Responses streaming events to Chat Completions chunks', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({
      Authorization: 'Bearer codex-access-token',
      'ChatGPT-Account-Id': 'acct_plus',
    });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody).toMatchObject({ model: 'gpt-5.4', input: [{ role: 'user', content: 'hi' }], stream: true });
    expect(state.lastUpstreamBody).not.toHaveProperty('stream_options');
    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).toContain('"content":"ok"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('"prompt_tokens":4');
    expect(text).toContain('data: [DONE]');
  });

