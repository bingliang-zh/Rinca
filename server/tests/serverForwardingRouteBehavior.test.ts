import { expect, it } from 'vitest';
import {
  createApiKey,
  realFetch,
  startApp,
  waitFor,
  state,
} from './serverForwardingHarness';

  it('emits stream aborted diagnostics when the client disconnects', async () => {
    const key = await createApiKey();
    const events: any[] = [];
    const { setLogSinkForTests } = await import('../src/logger');
    setLogSinkForTests((event) => events.push(event));
    await startApp();

    const controller = new AbortController();
    try {
      const res = await realFetch(`${state.appBaseUrl}/api/v1/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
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
      const reader = res.body?.getReader();
      expect(reader).toBeDefined();
      await reader!.read();
      controller.abort();

      await waitFor(() => {
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({
            event: 'request.stream.aborted',
            provider: 'self-host',
            model: 'gemma-3',
            publicPath: '/api/v1/chat/completions',
            upstreamPath: '/chat/completions',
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
        expect(row).toEqual({ status: 499, error: 'client_aborted', stream: 1 });
      });
    } finally {
      controller.abort();
      setLogSinkForTests(null);
    }
  });

  it('rejects disabled provider-scoped routes without fallback', async () => {
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('demo');
    updateKey(key.id, { providers: { 'self-host': false } });
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key.key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gemma-3', messages: [] }),
    });

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'provider_disabled' } });
    expect(state.lastUpstreamBody).toBeNull();
  });

  it('does not register deferred count_tokens route', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/v1/messages/count_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4.6', messages: [] }),
    });

    expect(res.status).toBe(404);
  });

  it('does not expose provider-native usage routes through provider-scoped URLs', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${state.appBaseUrl}/api/self-host/v1/usage`, {
      headers: { Authorization: `Bearer ${key}` },
    });

    expect(res.status).toBe(404);
    expect(state.lastUpstreamPath).toBe('');
  });
