import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  startApp,
  waitFor,
  state,
} from './serverForwardingHarness';

  it('transparently forwards unknown headers and body fields for native Claude Messages', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'anthropic-version': '2024-01-01',
        'x-future-client-option': 'v2',
        'x-api-key': 'must-not-forward',
        Cookie: 'must-not-forward=1',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        messages: [{ role: 'user', content: 'hi' }],
        future_parameter: { mode: 'v2' },
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ type: 'message', content: [{ type: 'text', text: 'ok' }] });
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(state.lastUpstreamPath).toBe('/v1/messages');
    expect(state.lastUpstreamHeaders['anthropic-version']).toBe('2024-01-01');
    expect(state.lastUpstreamHeaders['x-future-client-option']).toBe('v2');
    expect(state.lastUpstreamHeaders.authorization).toBeUndefined();
    expect(state.lastUpstreamHeaders['x-api-key']).toBeUndefined();
    expect(state.lastUpstreamHeaders.cookie).toBeUndefined();
    expect(state.lastUpstreamBody.future_parameter).toEqual({ mode: 'v2' });
  });

  it('flattens Claude Code `document` attachment blocks before forwarding to self-host', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'summarize this file' },
              { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'E2E-DOC-BODY' } },
            ],
          },
        ],
      }),
    });

    expect(res.status).toBe(200);
    await res.json();
    expect(state.lastUpstreamBody.messages[0].content).toEqual([
      { type: 'text', text: 'summarize this file' },
      { type: 'text', text: 'E2E-DOC-BODY' },
    ]);
  });

  it('removes ingress and browser-origin metadata before forwarding to any provider', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'x-future-client-option': 'retained',
        origin: 'https://ai.matrix.example.invalid',
        referer: 'https://ai.matrix.example.invalid/app/chat',
        'sec-fetch-site': 'same-origin',
        originator: 'native-client',
        'cf-connecting-ip': '198.51.100.10',
        'cf-ipcountry': 'US',
        'cf-ray': 'ingress-ray-EWR',
        'cf-visitor': '{"scheme":"https"}',
        'cdn-loop': 'cloudflare; loops=1',
        'x-forwarded-for': '198.51.100.10',
        'x-real-ip': '198.51.100.10',
        'true-client-ip': '198.51.100.10',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    await res.json();
    expect(state.lastUpstreamHeaders['x-future-client-option']).toBe('retained');
    expect(state.lastUpstreamHeaders.origin).toBeUndefined();
    expect(state.lastUpstreamHeaders.referer).toBeUndefined();
    expect(state.lastUpstreamHeaders['sec-fetch-site']).toBeUndefined();
    expect(state.lastUpstreamHeaders.originator).toBe('native-client');
    expect(state.lastUpstreamHeaders['cf-connecting-ip']).toBeUndefined();
    expect(state.lastUpstreamHeaders['cf-ipcountry']).toBeUndefined();
    expect(state.lastUpstreamHeaders['cf-ray']).toBeUndefined();
    expect(state.lastUpstreamHeaders['cf-visitor']).toBeUndefined();
    expect(state.lastUpstreamHeaders['cdn-loop']).toBeUndefined();
    expect(state.lastUpstreamHeaders['x-forwarded-for']).toBeUndefined();
    expect(state.lastUpstreamHeaders['x-real-ip']).toBeUndefined();
    expect(state.lastUpstreamHeaders['true-client-ip']).toBeUndefined();
  });

  it('forwards provider-scoped self-host chat without request JSON mapping', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 7,
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3' });
    expect(state.lastUpstreamPath).toBe('/v1/chat/completions');
    expect(state.lastUpstreamBody).toEqual({
      model: 'gemma-3',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 7,
      stream: false,
    });
    expect(state.lastUpstreamBody.max_completion_tokens).toBeUndefined();
  });

  it('forwards provider-scoped self-host messages when the native route is discovered', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        max_tokens: 16,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'gemma-3', type: 'message' });
    expect(state.lastUpstreamPath).toBe('/v1/messages');
    expect(state.lastUpstreamBody).toEqual({
      model: 'gemma-3',
      max_tokens: 16,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
  });

  it('returns a valid Anthropic error object when an aggregated Messages SSE stream fails', async () => {
    state.mockAnthropicStreamFailureResponse = true;
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gemma-3',
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      type: 'error',
      error: {
        type: 'api_error',
        message: 'Anthropic transport failed.',
      },
    });
    expect(state.lastUpstreamBody).toMatchObject({ stream: true });
  });

  it('records a non-streaming Messages client disconnect during aggregation as 499', async () => {
    const key = await createApiKey();
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    state.mockDelayedAnthropicStreamResponse = true;
    await startApp();

    const controller = new AbortController();
    try {
      const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/messages`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemma-3',
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
      });

      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect(reader).toBeDefined();
      await reader!.read();
      await waitFor(() => {
        expect(state.lastUpstreamBody).toMatchObject({ stream: true });
      });
      controller.abort();

      await waitFor(() => {
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            event: 'request.stream.aborted',
            provider: 'self-host',
            model: 'gemma-3',
            publicPath: '/api/self-host/v1/messages',
            upstreamPath: '/messages',
            status: 499,
            errorCode: 'client_aborted',
          }),
        ]));
      });

      const { getDb } = await import('../src/db');
      await waitFor(() => {
        const row = getDb().prepare(`
          SELECT status, error, stream
          FROM requests
          ORDER BY timestamp DESC
          LIMIT 1
        `).get() as any;
        expect(row).toEqual({ status: 499, error: 'client_aborted', stream: 0 });
      });
    } finally {
      controller.abort();
      setLogSinkForTests(null);
    }
  });

