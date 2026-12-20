import { expect, it, vi } from 'vitest';
import {
  createApiKey,
  realFetch,
  startApp,
  state,
} from './serverForwardingHarness';

  it('negotiates plaintext upstream SSE even when the client accepts gzip', async () => {
    state.mockCompressedResponses = true;
    const key = await createApiKey();
    await startApp();
    const response = await realFetch(`${state.appBaseUrl}/api/self-host/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: JSON.stringify({ model: 'gemma-3', input: 'hi', stream: true }),
    });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(state.lastUpstreamHeaders['accept-encoding']).toBe('identity');
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(text).toContain(': ai-proxy-hub stream open');
    expect(text).toContain('event: response.completed');
    expect(text).toContain('"id":"resp_encoding"');
  });

  it('routes the unscoped Codex Luna selector to Azure and rejects it on scoped calls', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({
      azureLlmEndpoint: state.upstreamBaseUrl,
      azureLlmKey: 'azure-forward-test-key',
      azureLlmModels: ['gpt-6-luna'],
    });
    const key = await createApiKey();
    await startApp();

    const response = await realFetch(`${state.appBaseUrl}/api/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'api-key': 'caller-supplied-key',
      },
      body: JSON.stringify({ model: 'gpt-6-luna-azure', input: 'hello' }),
    });

    expect(response.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/openai/v1/responses');
    expect(state.lastUpstreamHeaders['api-key']).toBe('azure-forward-test-key');
    expect(state.lastUpstreamBody).toMatchObject({ model: 'gpt-6-luna', input: 'hello' });

    const qualifiedResponse = await realFetch(`${state.appBaseUrl}/api/v1/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'azure/gpt-6-luna', input: 'qualified selector' }),
    });
    expect(qualifiedResponse.status).toBe(200);
    expect(state.lastUpstreamPath).toBe('/openai/v1/responses');
    expect(state.lastUpstreamBody).toMatchObject({ model: 'gpt-6-luna', input: 'qualified selector' });

    const scopedAliasResponse = await realFetch(`${state.appBaseUrl}/api/azure/v1/responses`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'gpt-6-luna-azure', input: 'hello' }),
    });
    expect(scopedAliasResponse.status).toBe(400);
  });

  it('routes DeepSeek native protocols, scoped discovery and Codex aliases without leaking caller credentials', async () => {
    const services = await import('../src/serviceConfig');
    vi.spyOn(services, 'getDeepSeekConfig').mockReturnValue({ baseUrl: state.upstreamBaseUrl, apiKey: 'deepseek-upstream-secret' });
    const { createKey, updateKey } = await import('../src/auth');
    const { key, id } = createKey('DeepSeek scope test');
    await startApp();
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const catalog = await realFetch(`${state.appBaseUrl}/api/deepseek/v1/models`, { headers });
    expect(catalog.status).toBe(200);
    expect((await catalog.json()).data.every((model: any) =>
      model.provider === 'deepseek' && model.created === 0 && model.owned_by === 'deepseek')).toBe(true);
    for (const [path, expectedPath, payload] of [
      ['/api/deepseek/v1/chat/completions', '/chat/completions', { model: 'gemma-3', messages: [{ role: 'user', content: 'hello' }], stream: false }],
      ['/api/deepseek/v1/messages', '/anthropic/v1/messages', { model: 'gemma-3', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], stream: false }],
      ['/api/v1/responses', '/responses', { model: 'gemma-3-deepseek', input: 'hello', stream: false }],
    ] as const) {
      const response = await realFetch(`${state.appBaseUrl}${path}`, { method: 'POST', headers: { ...headers, 'x-api-key': key }, body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
      expect(state.lastUpstreamPath).toBe(expectedPath);
      expect(state.lastUpstreamBody.model).toBe('gemma-3');
      if (expectedPath.includes('messages')) {
        expect(state.lastUpstreamHeaders['x-api-key']).toBe('deepseek-upstream-secret');
        expect(state.lastUpstreamHeaders.authorization).toBeUndefined();
      } else {
        expect(state.lastUpstreamHeaders.authorization).toBe('Bearer deepseek-upstream-secret');
        expect(state.lastUpstreamHeaders['x-api-key']).toBeUndefined();
      }
    }
    for (const [path, payload, expectedText] of [
      ['/api/deepseek/v1/chat/completions', { model: 'gemma-3', messages: [{ role: 'user', content: 'hello' }], stream: true }, 'chatcmpl_stream'],
      ['/api/deepseek/v1/messages', { model: 'gemma-3', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }], stream: true }, 'message_stop'],
      ['/api/deepseek/v1/responses', { model: 'gemma-3', input: 'hello', stream: true }, 'response.completed'],
    ] as const) {
      const response = await realFetch(`${state.appBaseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(payload) });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(expectedText);
    }
    updateKey(id, { providers: { deepseek: false } });
    expect((await realFetch(`${state.appBaseUrl}/api/deepseek/v1/models`, { headers })).status).toBe(403);
    expect((await realFetch(`${state.appBaseUrl}/api/v1/responses`, { method: 'POST', headers, body: JSON.stringify({ model: 'gemma-3-deepseek', input: 'hi' }) })).status).toBe(403);
    vi.restoreAllMocks();
  });

