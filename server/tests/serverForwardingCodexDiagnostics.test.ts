import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  setCodexCredentials,
  startApp,
  state,
} from './serverForwardingHarness';

  it('preserves Codex compatibility headers and diagnoses a 200 SSE failure', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    state.mockStreamFailureResponse = true;
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    const key = await createApiKey();
    await startApp();

    try {
      const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          Originator: 'codex_cli_rs',
          'User-Agent': 'codex_cli_rs/0.147.0',
          'session-id': 'session-123',
          'thread-id': 'thread-123',
          'x-client-request-id': 'thread-123',
          'x-codex-turn-state': 'previous-turn-state',
        },
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: true }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('x-codex-turn-state')).toBe('turn-state-from-upstream');
      await expect(res.text()).resolves.toContain('response.failed');
      expect(state.lastUpstreamCodexHeaders).toEqual({
        originator: 'codex_cli_rs',
        userAgent: 'codex_cli_rs/0.147.0',
        sessionId: 'session-123',
        threadId: 'thread-123',
        clientRequestId: 'thread-123',
        turnState: 'previous-turn-state',
      });
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'request.upstream.stream_error',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          status: 200,
          errorCode: 'model_at_capacity',
          details: expect.objectContaining({
            eventType: 'response.failed',
            errorMessage: 'Selected model is at capacity. Please try a different model.',
            errorType: 'server_overloaded',
            errorCode: 'model_at_capacity',
            firstByteDurationMs: expect.any(Number),
            firstEventDurationMs: expect.any(Number),
          }),
        }),
        expect.objectContaining({
          event: 'request.upstream.response_received',
          status: 200,
          details: expect.objectContaining({
            firstByteDurationMs: expect.any(Number),
            firstEventDurationMs: expect.any(Number),
            streamEventCount: 2,
            streamError: expect.objectContaining({ errorCode: 'model_at_capacity' }),
          }),
        }),
        expect.objectContaining({
          event: 'request.forward.failed',
          status: 200,
          errorCode: 'model_at_capacity',
        }),
      ]));
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('measures first-byte latency before the rest of a streaming response completes', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    state.mockDelayedStreamResponse = true;
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    const key = await createApiKey();
    await startApp();

    try {
      const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: true }),
      });
      expect(res.status).toBe(200);
      expect(res.body).not.toBeNull();

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let forwardedText = '';
      let next = await reader.read();
      while (!next.done && !forwardedText.includes('response.created')) {
        forwardedText += decoder.decode(next.value, { stream: true });
        next = await reader.read();
      }
      expect(forwardedText).toContain('response.created');
      while (!next.done) next = await reader.read();

      const responseEvent = events.find((event) => event.event === 'request.upstream.response_received');
      expect(responseEvent).toEqual(expect.objectContaining({
        provider: 'openai-codex',
        status: 200,
        details: expect.objectContaining({
          firstByteDurationMs: expect.any(Number),
          firstEventDurationMs: expect.any(Number),
          streamEventCount: 2,
        }),
      }));
      expect(responseEvent.details.firstByteDurationMs).toBeLessThan(responseEvent.durationMs);
      expect(responseEvent.details.firstEventDurationMs).toBeLessThan(responseEvent.durationMs);
      expect(responseEvent.details.firstByteDurationMs).toBeGreaterThanOrEqual(10);
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('preserves an upstream error status for a streaming Codex request', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4-error', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: { message: 'invalid Codex request' } });
  });

  it('surfaces a terminal Codex SSE failure in-band after the JSON keepalive starts', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    state.mockNonStreamingFailureResponse = true;
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });

    // The JSON keepalive commits a 200 before the upstream SSE reaches its
    // terminal failure, so preserve the error in the response body.
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      error: {
        message: 'Selected model is at capacity.',
        code: 'model_at_capacity',
      },
    });
  });

  it('uses an OpenAI error envelope when a non-streaming Codex SSE transport ends after an error event', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    state.mockOrphanCodexErrorResponse = true;
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: false }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      error: {
        message: expect.stringContaining('Codex transport failed.'),
        type: 'upstream_error',
      },
    });
  });

  it('logs the upstream source and capacity diagnostics for a Codex 429', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    state.mockCapacityResponse = true;
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    const key = await createApiKey();
    await startApp();

    try {
      const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/responses`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4', input: 'hi', stream: false }),
      });

      expect(res.status).toBe(429);
      expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
      await expect(res.json()).resolves.toMatchObject({
        error: { code: 'model_at_capacity' },
      });
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'request.upstream.request_dispatched',
          provider: 'openai-codex',
          model: 'gpt-5.4',
        }),
        expect.objectContaining({
          event: 'request.upstream.response_received',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          status: 429,
          details: expect.objectContaining({
            retryAfter: '7',
            upstreamRequestId: 'upstream-capacity-test',
            rateLimits: { 'x-ratelimit-remaining-requests': '0' },
            error: {
              errorMessage: 'Selected model is at capacity. Please try a different model.',
              errorType: 'rate_limit_error',
              errorCode: 'model_at_capacity',
            },
          }),
        }),
      ]));
      const dispatched = events.find((event) => event.event === 'request.upstream.request_dispatched');
      expect(dispatched.details.requestSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(events)).not.toContain('codex-access-token');
      expect(JSON.stringify(events)).not.toContain('"input":"hi"');
    } finally {
      setLogSinkForTests(null);
    }
  });

  it('forwards future Chat Completions parameters to the upstream bridge', async () => {
    delete process.env.SELF_HOST_BASE_URL;
    process.env.OPENAI_CODEX_BASE_URL = `${state.upstreamBaseUrl}/v1`;
    setCodexCredentials({ Authorization: 'Bearer codex-access-token' });
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/openai-codex/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-5.4',
        messages: [{ role: 'user', content: 'hi' }],
        stop: ['END'],
        future_parameter: { mode: 'v2' },
      }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamBody).toMatchObject({
      stop: ['END'],
      future_parameter: { mode: 'v2' },
    });
  });

  it('removes ingress proxy metadata from OpenAI Codex Responses requests', async () => {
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
        Originator: 'codex_exec',
        'x-future-client-option': 'retained',
        'cf-connecting-ip': '198.51.100.10',
        'cf-visitor': '{"scheme":"https"}',
      },
      body: JSON.stringify({
        model: 'gpt-5.4',
        input: 'hi',
        stream: false,
        future_parameter: { mode: 'v2' },
      }),
    });

    expect(res.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/v1/responses');
    expect(state.lastUpstreamAuthorization).toBe('Bearer codex-access-token');
    expect(state.lastUpstreamHeaders.originator).toBe('codex_exec');
    expect(state.lastUpstreamHeaders['x-future-client-option']).toBe('retained');
    expect(state.lastUpstreamHeaders['cf-connecting-ip']).toBeUndefined();
    expect(state.lastUpstreamHeaders['cf-visitor']).toBeUndefined();
    expect(state.lastUpstreamBody).toMatchObject({
      model: 'gpt-5.4',
      stream: true,
      future_parameter: { mode: 'v2' },
    });
  });

