import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCopilotModelCatalog } from '../src/copilotModels';

vi.mock('../src/copilotModels', () => ({
  getCopilotModelCatalog: vi.fn(),
}));

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

function writeCopilotCredentials(): void {
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: 'gh_test',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: '',
    adminPasswordHash: '',
  }));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-server-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.SELF_HOST_BASE_URL = 'http://127.0.0.1:8000/v1';
  writeCopilotCredentials();
  vi.resetModules();
  vi.mocked(getCopilotModelCatalog).mockResolvedValue({
      object: 'list',
      data: [
        { id: 'claude-sonnet-4.6', object: 'model', supported_endpoints: ['/v1/messages'] },
        {
          id: 'gpt-5.5',
          object: 'model',
          supported_endpoints: ['/responses'],
          max_model_len: 1000000,
          input_modalities: ['text', 'image'],
        },
        {
          id: 'gpt-5.4',
          object: 'model',
          supported_endpoints: ['/responses'],
          max_model_len: 400000,
          capabilities: { supports: { input_images: true } },
        },
      ],
    });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === 'http://127.0.0.1:8000/v1/models') {
      return jsonResponse({
        object: 'list',
        data: [{ id: 'gemma-3', object: 'model', max_model_len: 8192 }],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }));
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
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

describe('GET /api/v1/models', () => {
  it('requires Bearer API key auth', async () => {
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`);
    expect(res.status).toBe(401);
  });

  it('returns 403 key_disabled for globally disabled keys', async () => {
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('disabled');
    updateKey(key.id, { enabled: false });
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({ code: 'key_disabled' });
  });

  it('returns the authenticated aggregate catalog filtered by provider switches', async () => {
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('demo');
    updateKey(key.id, { providers: { 'self-host': false } });
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toMatchObject({
      object: 'list',
      data: [
        expect.objectContaining({
          id: 'claude-sonnet-4.6',
          provider: 'copilot',
          supported_endpoints: [{ path: '/messages', protocol: 'anthropic-messages' }],
        }),
        expect.objectContaining({
          id: 'gpt-5.5',
          provider: 'copilot',
          supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
        }),
        expect.objectContaining({
          id: 'gpt-5.4',
          provider: 'copilot',
          supported_endpoints: [{ path: '/responses', protocol: 'openai-responses' }],
        }),
      ],
      models: expect.any(Array),
    });
  });

  it('advertises the default selector row and default_model after an admin default is saved', async () => {
    const { createKey } = await import('../src/auth');
    const { saveServiceConfig } = await import('../src/serviceConfig');
    const key = createKey('default-demo');
    saveServiceConfig({ defaultLlmModel: 'gemma-3' });
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.default_model).toBe('gemma-3');
    expect(body.data).toContainEqual(expect.objectContaining({
      id: 'default', owned_by: 'ai-proxy-hub',
      supported_endpoints: [
        { path: '/messages', protocol: 'anthropic-messages' },
        { path: '/chat/completions', protocol: 'openai-chat-completions' },
        { path: '/responses', protocol: 'openai-responses' },
      ],
    }));
    // The reserved selector is a routing alias, never a Codex catalog row.
    expect(body.models.map((row: { slug: string }) => row.slug)).not.toContain('default');
  });

  it('includes a Codex model catalog projection filtered by the same provider permissions', async () => {
    const { createKey, updateKey } = await import('../src/auth');
    const key = createKey('codex');
    updateKey(key.id, { providers: { 'self-host': false } });
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models?client_version=0.153.4`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.every((model: { created: unknown; owned_by: unknown; provider: string }) =>
      model.created === 0 && model.owned_by === model.provider)).toBe(true);

    expect(body.data).toEqual([
      expect.objectContaining({
        id: 'claude-sonnet-4.6',
        provider: 'copilot',
      }),
      expect.objectContaining({
        id: 'gpt-5.5',
        provider: 'copilot',
      }),
      expect.objectContaining({
        id: 'gpt-5.4',
        provider: 'copilot',
      }),
    ]);
    expect(body.models).toEqual([
      expect.objectContaining({
        slug: 'gpt-5.5',
        display_name: 'gpt-5.5',
        shell_type: 'shell_command',
        visibility: 'list',
        priority: 0,
        supported_in_api: true,
        base_instructions: expect.any(String),
        // Runtime limits come from this row, not installer recommendations.
        context_window: 1000000,
        max_context_window: 1000000,
      }),
      expect.objectContaining({
        slug: 'gpt-5.4',
        display_name: 'gpt-5.4',
        visibility: 'list',
        priority: 1,
        supported_in_api: true,
        // Only the upstream-declared hard limit is known.
        context_window: 400000,
        max_context_window: 400000,
      }),
    ]);
    // The wire adapter preserves explicit upstream modalities and invents no efforts.
    expect(body.models[0]).not.toHaveProperty('supports_reasoning_summaries');
    expect(body.models[0]).not.toHaveProperty('supports_parallel_tool_calls');
    expect(body.models[0]).not.toHaveProperty('effective_context_window_percent');
    expect(body.models[0].input_modalities).toEqual(['text', 'image']);
    expect(body.models[1].input_modalities).toEqual(['text', 'image']);
    expect(body.models[0].supported_reasoning_levels).toEqual([]);
  });

  it('omits Copilot models and never calls its catalog when disconnected', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: '' }));
    const { createKey } = await import('../src/auth');
    const key = createKey('disabled-copilot');
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.every((model: { provider: string }) => model.provider !== 'copilot')).toBe(true);
    expect(getCopilotModelCatalog).not.toHaveBeenCalled();
  });
});

  it('never leaks an enrolled device hostname or name into the public catalog (spec 63)', async () => {
    const { createKey } = await import('../src/auth');
    const { saveSelfHostEndpoint } = await import('../src/selfHostEndpoints');
    const key = createKey('demo');
    // A finalize-style paired endpoint: the device reported this hostname and
    // the Hub stored it as the endpoint name and address.
    // This device enrolls through the paired endpoint; the legacy env
    // endpoint is not part of this scenario.
    delete process.env.SELF_HOST_BASE_URL;
    saveSelfHostEndpoint({ name: 'spark-worker-04c', baseUrl: 'http://spark-worker-04c.us-east-1.ts.net:8192/v1', apiKey: 'data-plane-token' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'http://spark-worker-04c.us-east-1.ts.net:8192/v1/models') {
        return jsonResponse({ object: 'list', data: [{ id: 'gemma-3', object: 'model', max_model_len: 8192 }] });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    await startTestServer();

    const res = await realFetch(`${baseUrl}/api/v1/models`, { headers: { Authorization: `Bearer ${key.key}` } });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('gemma-3'); // the self-host leg is in the catalog…
    expect(body).not.toMatch(/spark-worker-04c/i); // …without the device name or hostname
    const listed = JSON.parse(body) as { data: Array<Record<string, unknown>> };
    for (const row of listed.data.filter(model => model.provider === 'self-host')) {
      expect(Object.keys(row)).not.toContain('endpoint');
      expect(JSON.stringify(row)).not.toMatch(/spark-worker-04c|us-east-1/i);
    }
  });
