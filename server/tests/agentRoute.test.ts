
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

const MODELS = {
  object: 'list',
  data: [
    {
      id: 'Qwen3.8-8B-Instruct',
      object: 'model',
      max_model_len: 32768,
      capabilities: {
        limits: { max_output_tokens: 8192 },
        supports: {
          input_images_by_endpoint: { '/chat/completions': true },
        },
      },
    },
    { id: 'DeepSeek-V4-0.2', object: 'model', max_model_len: 32768 },
    { id: 'gemma-3-12b-it', object: 'model', max_model_len: 8192 },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function healthResponse(ok = true, ready = true): Response {
  return jsonResponse({ ok, service: 'pi-agent', versions: {}, policy_digest: 'x', active_turns: 0, queue_depth: 0, ready });
}

function sseResponse(events: Array<Record<string, unknown>>, status = 200): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= events.length) {
        controller.close();
        return;
      }
      const event = events[index++];
      controller.enqueue(encoder.encode(`event: agent\ndata: ${JSON.stringify(event)}\n\n`));
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

interface StubFetchCall {
  url: string;
  init?: RequestInit;
}

let fetchCalls: StubFetchCall[] = [];
let turnHandler: ((init?: RequestInit) => Response) | null = null;

function installFetchStubs(): void {
  fetchCalls = [];
  turnHandler = null;
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    if (url.endsWith('/health')) return healthResponse();
    if (url.includes('chatgpt.com/backend-api/codex')) {
      return jsonResponse({
        object: 'list',
        data: [{ id: 'gpt-5.6-luna', object: 'model' }],
      });
    }
    if (url.endsWith('/v1/models')) return jsonResponse(MODELS);
    if (url.endsWith('/turn')) {
      if (turnHandler) return turnHandler(init);
      return sseResponse([
        { type: 'turn.started', conversation_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002', request_id: 'req-1', provider: 'self-host', model: 'Qwen3.8-8B-Instruct' },
        { type: 'output_text.delta', text: 'Hello ' },
        { type: 'output_text.delta', text: 'world' },
        { type: 'usage', input_tokens: 120, output_tokens: 40, cache_read_tokens: 5, cache_write_tokens: 2, model_calls: 2, search_calls: 1 },
        { type: 'response.completed', elapsed_ms: 123, stop_reason: 'end_turn' },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
}

function writeCopilotCredentials(): void {
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: 'gh_test',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: '',
    adminPasswordHash: '',
  }));
}

async function startTestServer(): Promise<void> {
  const { createApp } = await import('../src/server');
  const app = createApp();
  server = createServer(app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  baseUrl = `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-agent-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.PI_AGENT_INTERNAL_TOKEN = 'test-internal-token-0123456789abcdef';
  writeCopilotCredentials();
  vi.resetModules();
  const { saveSelfHostEndpoint } = await import('../src/selfHostEndpoints');
  saveSelfHostEndpoint({ name: 'Agent test endpoint', baseUrl: 'http://127.0.0.1:8000/v1' });
  installFetchStubs();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.PI_AGENT_INTERNAL_TOKEN;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /api/agent/models', () => {
  it('requires Bearer API key auth', async () => {
    await startTestServer();
    const res = await realFetch(`${baseUrl}/api/agent/models`);
    expect(res.status).toBe(401);
  }, 20_000);

  it('returns an empty data list when the agent capability is not configured', async () => {
    delete process.env.PI_AGENT_INTERNAL_TOKEN;
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      object: 'list',
      default_mode_enabled: false,
      data: [],
    });
  }, 20_000);

  it('returns every provider model with an available native tool-call route', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      object: 'list',
      default_mode_enabled: true,
      data: [
        expect.objectContaining({ provider: 'self-host', id: 'Qwen3.8-8B-Instruct', web_search: true }),
        expect.objectContaining({ provider: 'self-host', id: 'DeepSeek-V4-0.2', web_search: true }),
        expect.objectContaining({ provider: 'self-host', id: 'gemma-3-12b-it', web_search: true }),
      ],
    });
  }, 20_000);

  it('advertises default Agent mode from the discovered capability', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      object: 'list',
      default_mode_enabled: true,
    });
  }, 20_000);

  it('does not require a hard-coded model family', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    const body = await res.json();
    const ids = body.data.map((row: any) => row.id);
    expect(ids).toContain('gemma-3-12b-it');
  }, 20_000);

  it('returns an empty data list when the bridge health is not ready', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/health')) return healthResponse(false, false);
      if (url.endsWith('/v1/models')) return jsonResponse(MODELS);
      throw new Error(`unexpected fetch ${url}`);
    }));
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      object: 'list',
      default_mode_enabled: false,
      data: [],
    });
  }, 20_000);

  it('honors provider permission by omitting self-host models for unauthorized keys', async () => {
    await startTestServer();
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('denied');
    updateKey(key.id, { providers: { 'self-host': false } });
    const res = await realFetch(`${baseUrl}/api/agent/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      object: 'list',
      default_mode_enabled: false,
      data: [],
    });
  }, 20_000);
});

function agentChatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversation_id: '00000000-0000-4000-8000-000000000001',
    turn_id: '00000000-0000-4000-8000-000000000002',
    provider: 'self-host',
    model: 'Qwen3.8-8B-Instruct',
    history: [],
    input: 'What is the capital of France?',
    ...overrides,
  };
}

describe('POST /api/agent/chat', () => {
  it('requires Bearer API key auth', async () => {
    await startTestServer();
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(401);
  }, 20_000);

  it('rejects an invalid request before contacting the bridge', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ input: '' })),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'agent_invalid_request' } });
  }, 20_000);

  it.each(['/responses', '/messages'] as const)('keeps selected %s and its image capability through the bridge', async apiEndpoint => {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/models')) return jsonResponse({ data: [{
        id: 'native-only', max_model_len: 32768,
        capabilities: { supports: { input_images_by_endpoint: { [apiEndpoint]: true, '/chat/completions': false } } },
      }] });
      if (url.endsWith('/openapi.json')) return jsonResponse({ paths: { [`/v1${apiEndpoint}`]: {} } });
      return originalFetch(input, init);
    }));
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('native-search');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ model: 'native-only', api_endpoint: apiEndpoint,
        reasoning_effort: 'future-upstream-level', input: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      })),
    });
    expect(res.status).toBe(200);
    await res.text();
    const body = JSON.parse(String(fetchCalls.find(call => call.url.endsWith('/turn'))?.init?.body));
    expect(body).toMatchObject({ api_endpoint: apiEndpoint, reasoning_effort: 'future-upstream-level', endpoint: { apiEndpoint, supportsImages: true } });
  }, 20_000);

  it('forwards the browser system prompt and trims it before contacting the bridge', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('web-search-system');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ system: '  Always answer in Chinese.  ' })),
    });
    expect(res.status).toBe(200);
    await res.text();
    const bridgeCall = fetchCalls.find((call) => call.url.endsWith('/turn'));
    expect(bridgeCall).toBeTruthy();
    const bridgeBody = JSON.parse(String(bridgeCall?.init?.body));
    expect(bridgeBody.system).toBe('Always answer in Chinese.');
  }, 20_000);

  it('omits the system field when it is blank and rejects oversized prompts', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('web-search-system-blank');
    const blank = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ system: '   ' })),
    });
    expect(blank.status).toBe(200);
    await blank.text();
    const bridgeCall = fetchCalls.find((call) => call.url.endsWith('/turn'));
    expect(bridgeCall).toBeTruthy();
    const bridgeBody = JSON.parse(String(bridgeCall?.init?.body));
    expect(bridgeBody.system).toBeUndefined();

    const oversized = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ system: 'x'.repeat(64 * 1024 + 1) })),
    });
    expect(oversized.status).toBe(400);
    await expect(oversized.json()).resolves.toMatchObject({ error: { code: 'agent_invalid_request' } });
  }, 20_000);

  it('returns a structured 400 for malformed JSON before contacting the bridge', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('malformed-json');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: '{"input":',
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: {
        code: 'agent_invalid_request',
        message: 'Request body must be valid JSON',
      },
    });
    expect(fetchCalls.some((call) => call.url.endsWith('/turn'))).toBe(false);
  }, 20_000);

  it('authenticates before parsing the Agent-specific JSON body', async () => {
    await startTestServer();
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"input":',
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('connection')).toBe('close');
    await expect(res.json()).resolves.toEqual({ error: 'Missing API key' });
  }, 20_000);

  it('relays an OpenAI Codex model through the Hub provider route', async () => {
    const { saveOpenAiCodexAuthForTests } = await import('../src/openaiCodexAuth');
    await saveOpenAiCodexAuthForTests({
      accessToken: 'codex-access-token',
      refreshToken: 'codex-refresh-token',
      expiresAt: Date.now() + 3600_000,
    });
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('codex-public');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ provider: 'openai-codex', model: 'gpt-5.6-luna' })),
    });
    expect(res.status).toBe(200);
    await res.text();
    const bridgeCall = fetchCalls.find((call) => call.url.endsWith('/turn'));
    expect(bridgeCall).toBeTruthy();
    const bridgeBody = JSON.parse(String(bridgeCall?.init?.body));
    expect(bridgeBody).toMatchObject({ provider: 'openai-codex', model: 'gpt-5.6-luna' });
    expect(bridgeBody.endpoint).toEqual({
      baseUrl: 'http://ai-proxy-hub:4000/api/openai-codex/v1',
      apiEndpoint: '/chat/completions',
      apiKey: key.key,
      supportsImages: false,
      reasoningOffMode: 'omit',
    });
  }, 20_000);

  it('accepts an otherwise unknown model when it has a callable catalog route', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ model: 'gemma-3-12b-it' })),
    });
    expect(res.status).toBe(200);
    await res.text();
  }, 20_000);

  it('rejects a request when the key cannot use the self-host provider', async () => {
    await startTestServer();
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('denied');
    updateKey(key.id, { providers: { 'self-host': false } });
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'provider_disabled' } });
  }, 20_000);

  it('returns 502 agent_runtime_unavailable when the bridge health is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/health')) return healthResponse(false, false);
      if (url.endsWith('/v1/models')) return jsonResponse(MODELS);
      throw new Error(`unexpected fetch ${url}`);
    }));
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toMatchObject({ error: { code: 'agent_runtime_unavailable' } });
  }, 20_000);

  it('forwards bridge pre-stream errors verbatim', async () => {
    turnHandler = () => jsonResponse({ error: { code: 'turn_in_progress', message: 'A turn for this conversation is already running' } }, 409);
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: { code: 'turn_in_progress', message: 'A turn for this conversation is already running' } });
  }, 20_000);

  it('authenticates the bridge request with resolved endpoint and never leaks it into the browser body', async () => {
    let bridgeBody: any = null;
    turnHandler = (init) => {
      bridgeBody = JSON.parse(String(init?.body));
      return sseResponse([
        { type: 'turn.started', conversation_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002', request_id: 'req-1', provider: 'self-host', model: 'Qwen3.8-8B-Instruct' },
        { type: 'response.completed', elapsed_ms: 5, stop_reason: 'end_turn' },
      ]);
    };
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('demo2');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    const forwarded = fetchCalls.find((call) => call.url.endsWith('/turn'));
    expect(forwarded).toBeTruthy();
    expect(forwarded!.init?.headers).toMatchObject({
      Authorization: 'Bearer test-internal-token-0123456789abcdef',
      'x-principal-id': expect.stringMatching(/^[a-f0-9]{24}$/),
      'x-request-id': expect.any(String),
    });
    expect(bridgeBody).toMatchObject({
      provider: 'self-host',
      model: 'Qwen3.8-8B-Instruct',
      input: 'What is the capital of France?',
    });
    expect(bridgeBody.endpoint).toMatchObject({
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: expect.any(String),
      supportsImages: true,
      contextWindow: 32768,
      maxTokens: 8192,
    });
    // The browser must never be able to supply the endpoint.
    expect(bridgeBody.endpoint.apiKey).not.toContain('test');
  }, 20_000);

  it('forwards ordered text/image input and historical images unchanged to the bridge', async () => {
    let bridgeBody: any = null;
    turnHandler = (init) => {
      bridgeBody = JSON.parse(String(init?.body));
      return sseResponse([
        { type: 'turn.started', conversation_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002', request_id: 'req-1', provider: 'self-host', model: 'Qwen3.8-8B-Instruct' },
        { type: 'response.completed', elapsed_ms: 5, stop_reason: 'end_turn' },
      ]);
    };
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('vision-forward');
    const image = { type: 'image', mediaType: 'image/png', data: 'AAAA' };
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({
        history: [
          { role: 'user', content: [image] },
          { role: 'assistant', content: 'Earlier image context' },
        ],
        input: [{ type: 'text', text: 'Describe the new image' }, { ...image, mediaType: 'image/webp' }],
      })),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(bridgeBody.history).toEqual([
      { role: 'user', content: [image] },
      { role: 'assistant', content: 'Earlier image context' },
    ]);
    expect(bridgeBody.input).toEqual([
      { type: 'text', text: 'Describe the new image' },
      { type: 'image', mediaType: 'image/webp', data: 'AAAA' },
    ]);
    expect(bridgeBody.endpoint.supportsImages).toBe(true);
  }, 20_000);

  it('rejects image input for a text-only model before contacting the bridge', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('text-only');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({
        model: 'gemma-3-12b-it',
        input: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      })),
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: { code: 'agent_model_not_supported' },
    });
    expect(fetchCalls.some((call) => call.url.endsWith('/turn'))).toBe(false);
  }, 20_000);

  it('rejects invalid image parts before contacting the bridge', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('invalid-image');
    const invalidImages = [
      { type: 'image', mediaType: 'image/png', data: 'not base64!' },
      { type: 'image', mediaType: 'image/gif', data: 'AAAA' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'a.png' },
      { type: 'image', mediaType: 'image/png', data: 'data:image/png;base64,AAAA' },
    ];

    for (const image of invalidImages) {
      const res = await realFetch(`${baseUrl}/api/agent/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
        body: JSON.stringify(agentChatBody({ input: [image] })),
      });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: { code: 'agent_invalid_request' },
      });
    }
    expect(fetchCalls.some((call) => call.url.endsWith('/turn'))).toBe(false);
  }, 20_000);

  it('parses an Agent image request larger than the general JSON parser limit', async () => {
    let bridgeBody: any = null;
    turnHandler = (init) => {
      bridgeBody = JSON.parse(String(init?.body));
      return sseResponse([
        { type: 'turn.started', conversation_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002', request_id: 'req-1', provider: 'self-host', model: 'Qwen3.8-8B-Instruct' },
        { type: 'response.completed', elapsed_ms: 5, stop_reason: 'end_turn' },
      ]);
    };
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('large-image');
    // Six 3 MiB images expand to 24 MiB of base64. The Agent parser must
    // accept this while every per-image and aggregate image budget holds.
    const data = Buffer.alloc(3 * 1024 * 1024).toString('base64');
    const images = Array.from({ length: 6 }, () => ({
      type: 'image', mediaType: 'image/png', data,
    }));
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody({ input: images })),
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(bridgeBody.input).toEqual(images);
  }, 30_000);

  it('relays the SSE stream and writes one aggregate usage/request record', async () => {
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('usage');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: agent');
    expect(text).toContain('turn.started');
    expect(text).toContain('"text":"Hello "');
    expect(text).toContain('"text":"world"');
    expect(text).toContain('response.completed');

    const db = await import('../src/db');
    const rows = db.getDb().prepare('SELECT * FROM requests').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'self-host',
      model: 'Qwen3.8-8B-Instruct',
      api_key_id: key.id,
      input_tokens: 120,
      output_tokens: 40,
      cache_read_tokens: 5,
      cache_write_tokens: 2,
      stream: 1,
      status: 200,
      error: null,
    });
    expect(rows[0].metadata).toBeTruthy();
    const metadata = JSON.parse(rows[0].metadata);
    expect(metadata).toMatchObject({ agent: true, model_calls: 2, search_calls: 1,
      conversation_id: agentChatBody().conversation_id,
      turn_id: agentChatBody().turn_id,
      api_endpoint: '/chat/completions',
    });
    // Real SSE streaming over HTTP can exceed the default 5s timeout under
    // parallel-workspace load; give this relay test a bounded 20s budget.
  }, 20_000);

  it('records a failed streaming turn as a single usage/request row with the stable error class', async () => {
    turnHandler = () => sseResponse([
      { type: 'turn.started', conversation_id: '00000000-0000-4000-8000-000000000001', turn_id: '00000000-0000-4000-8000-000000000002', request_id: 'req-1', provider: 'self-host', model: 'Qwen3.8-8B-Instruct' },
      { type: 'web_search.started', query_count: 1 },
      { type: 'response.failed', code: 'agent_search_failed', retryable: true, message: 'SearXNG unavailable' },
    ]);
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('failturn');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('response.failed');
    expect(text).toContain('agent_search_failed');

    const db = await import('../src/db');
    const rows = db.getDb().prepare('SELECT * FROM requests').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBe('agent_search_failed');
    expect(rows[0].stream).toBe(1);
    // Same bounded 20s budget as the passing relay test above.
  }, 20_000);

  const TURN_STARTED = {
    type: 'turn.started',
    conversation_id: '00000000-0000-4000-8000-000000000001',
    turn_id: '00000000-0000-4000-8000-000000000002',
    request_id: 'req-1',
    provider: 'self-host',
    model: 'Qwen3.8-8B-Instruct',
  };

  function terminalCount(text: string): number {
    return (text.match(/response\.(?:completed|failed)/g) ?? []).length;
  }

  it('reassembles multi-byte UTF-8 characters split across upstream chunks', async () => {
    const full =
      'event: agent\ndata: {"type":"output_text.delta","text":"中英🎉tail"}\n\n' +
      'event: agent\ndata: {"type":"response.completed"}\n\n';
    const bytes = new TextEncoder().encode(full);
    // Split inside a 3-byte CJK char and inside a 4-byte emoji so a naive
    // per-chick UTF-8 decode would produce replacement characters.
    const split1 = new TextEncoder().encode(full.slice(0, full.indexOf('中'))).length + 1;
    const split2 = new TextEncoder().encode(full.slice(0, full.indexOf('🎉'))).length + 2;
    turnHandler = () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, split1));
          controller.enqueue(bytes.slice(split1, split2));
          controller.enqueue(bytes.slice(split2));
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('utf8split');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('\uFFFD');
    expect(text).toContain('中英🎉tail');
    expect(terminalCount(text)).toBe(1);
  }, 20_000);

  it('synthesizes a terminal failure when the upstream stream ends without one', async () => {
    turnHandler = () => sseResponse([TURN_STARTED, { type: 'output_text.delta', text: 'partial' }]);
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('eofnoterminal');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('response.failed');
    expect(text).toContain('agent_runtime_unavailable');
    expect(text).toContain('Agent stream interrupted');
    expect(terminalCount(text)).toBe(1);

    const db = await import('../src/db');
    const rows = db.getDb().prepare('SELECT * FROM requests').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBe('agent_runtime_unavailable');
  }, 20_000);

  it('synthesizes a terminal failure when the upstream stream errors mid-turn', async () => {
    turnHandler = () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`event: agent\ndata: ${JSON.stringify(TURN_STARTED)}\n\n`));
          controller.error(new Error('upstream blew up'));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    await startTestServer();
    const { createKey } = await import('../src/auth');
    const key = createKey('streamerror');
    const res = await realFetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${key.key}` },
      body: JSON.stringify(agentChatBody()),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('response.failed');
    expect(text).toContain('agent_runtime_unavailable');
    expect(text).toContain('Agent stream interrupted');
    expect(terminalCount(text)).toBe(1);

    const db = await import('../src/db');
    const rows = db.getDb().prepare('SELECT * FROM requests').all() as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBe('agent_runtime_unavailable');
  }, 20_000);
});
