import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  startApp,
  state,
} from './serverForwardingHarness';

  it('leaves explicit streaming self-host Messages responses as native SSE', async () => {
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
        stream: true,
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const body = await res.text();
    expect(body).toContain('event: message_start');
    expect(body).toContain('event: message_stop');
    expect(state.lastUpstreamBody.stream).toBe(true);
  });

  it('records adaptive Messages reasoning effort from output_config', async () => {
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
        output_config: { effort: 'xhigh' },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    expect(res.status).toBe(200);
    await res.json();
    const { getDb } = await import('../src/db');
    const row = getDb().prepare(`
      SELECT reasoning_enabled AS reasoningEnabled,
             reasoning_effort AS reasoningEffort,
             metadata
      FROM requests
      ORDER BY timestamp DESC
      LIMIT 1
    `).get() as any;

    expect(row.reasoningEnabled).toBe(1);
    expect(row.reasoningEffort).toBe('xhigh');
    expect(JSON.parse(row.metadata)).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    });
  });

  it('logs normalized reasoning columns and original reasoning metadata', async () => {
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
        reasoning: { effort: 'high' },
        thinking: { type: 'enabled', budget_tokens: 128 },
      }),
    });

    expect(res.status).toBe(200);
    const { getDb } = await import('../src/db');
    const row = getDb().prepare(`
      SELECT reasoning_enabled AS reasoningEnabled,
             reasoning_effort AS reasoningEffort,
             metadata
      FROM requests
      ORDER BY timestamp DESC
      LIMIT 1
    `).get() as any;

    expect(row.reasoningEnabled).toBe(1);
    expect(row.reasoningEffort).toBe('high');
    expect(JSON.parse(row.metadata)).toEqual({
      reasoning: { effort: 'high' },
      thinking: { type: 'enabled', budget_tokens: 128 },
    });
  });

  it('stores null token buckets when an OpenAI-compatible response omits usage', async () => {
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
        omit_usage: true,
      }),
    });

    expect(res.status).toBe(200);
    const { getDb } = await import('../src/db');
    const row = getDb().prepare(`
      SELECT input_tokens AS inputTokens,
             output_tokens AS outputTokens,
             cache_read_tokens AS cacheReadTokens,
             cache_write_tokens AS cacheWriteTokens
      FROM requests
      ORDER BY timestamp DESC
      LIMIT 1
    `).get() as any;

    expect(row).toEqual({
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
    });
  });

  it('treats unscoped chat as URL sugar over the resolved provider route', async () => {
    const key = await createApiKey();
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    await startApp();

    try {
      const res = await realFetch(`${state.appBaseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemma-3',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });

      expect(res.status).toBe(200);
      expect(state.lastUpstreamPath).toBe('/v1/chat/completions');
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'request.forward.started',
          provider: 'self-host',
          model: 'gemma-3',
          publicPath: '/api/v1/chat/completions',
          upstreamPath: '/chat/completions',
        }),
        expect.objectContaining({
          event: 'request.forward.succeeded',
          provider: 'self-host',
          model: 'gemma-3',
          status: 200,
        }),
      ]));
    } finally {
      setLogSinkForTests(null);
    }
  });

