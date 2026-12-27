import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let dataDir: string;
let server: Server | null = null;
let selfHostServer: Server | null = null;
let baseUrl = '';
let selfHostBaseUrl = '';
let selfHostModelId = 'gemma-dev';
let selfHostModelsRequestCount = 0;
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

async function startSelfHost(): Promise<void> {
  selfHostServer = createServer((req, res) => {
    if (req.url === '/health') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ok', sample_rate: 24000 }));
      return;
    }
    if (req.url === '/v1/models') {
      selfHostModelsRequestCount += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        object: 'list',
        data: [
          {
            id: selfHostModelId,
            object: 'model',
            max_model_len: 2048,
            base_instructions: 'You are Codex, a coding agent.',
          },
        ],
      }));
      return;
    }
    if (req.url === '/v1/chat/completions' && req.method === 'POST') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  selfHostBaseUrl = `${await listen(selfHostServer)}/v1`;
}

function writeCredentials(): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: '',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: 'admin',
    adminPasswordHash: hashPassword('pw'),
    sessionEpoch: 1,
  }));
}

function cookieFrom(res: Response): string {
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function login(): Promise<string> {
  const loginPage = await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual' });
  const firstCookie = cookieFrom(loginPage);
  const html = await loginPage.text();
  const csrf = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  if (!csrf) throw new Error('missing csrf token');

  const res = await realFetch(`${baseUrl}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      cookie: firstCookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ username: 'admin', password: 'pw', csrfToken: csrf }),
  });
  return cookieFrom(res) || firstCookie;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-admin-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  writeCredentials();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (selfHostServer) await new Promise<void>((resolve) => selfHostServer!.close(() => resolve()));
  server = null;
  selfHostServer = null;
  selfHostBaseUrl = '';
  selfHostModelId = 'gemma-dev';
  selfHostModelsRequestCount = 0;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  delete process.env.PROVIDER_MODELS_CACHE_MS;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GET /admin/api/providers', () => {
  it('requires admin session auth', async () => {
    await startApp();
    const res = await realFetch(`${baseUrl}/admin/api/providers`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login');
  });

  it('does not accept user API-key auth in place of admin session auth', async () => {
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    await startApp();

    const res = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { Authorization: `Bearer ${key.key}` },
      redirect: 'manual',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login');
  });

  it('exposes subscription login status to admins and protects disconnect with CSRF', async () => {
    await startApp();
    const cookie = await login();

    const status = await realFetch(`${baseUrl}/admin/api/providers/openai-codex/login`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({
      configured: false,
      status: 'disconnected',
    });

    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, {
      headers: { cookie },
    });
    const { csrfToken } = await csrfResponse.json();

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/providers/openai-codex/login`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(missingCsrf.status).toBe(403);

    const disconnected = await realFetch(`${baseUrl}/admin/api/providers/openai-codex/login`, {
      method: 'DELETE',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(disconnected.status).toBe(200);
    await expect(disconnected.json()).resolves.toEqual({ ok: true });
  });

  it('exposes Copilot login status to admins and protects disconnect with CSRF', async () => {
    await startApp();
    const cookie = await login();

    const status = await realFetch(`${baseUrl}/admin/api/providers/copilot/login`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({
      configured: false,
      status: 'disconnected',
    });

    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, {
      headers: { cookie },
    });
    const { csrfToken } = await csrfResponse.json();

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/providers/copilot/login`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(missingCsrf.status).toBe(403);

    const disconnected = await realFetch(`${baseUrl}/admin/api/providers/copilot/login`, {
      method: 'DELETE',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(disconnected.status).toBe(200);
    await expect(disconnected.json()).resolves.toEqual({ ok: true });
  });

  it('shows disconnected Copilot diagnostics while keeping OAuth connection available', async () => {
      await startApp();
    const cookie = await login();

    const providers = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(providers.status).toBe(200);
    expect(await providers.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'copilot', configured: false, available: false }), expect.objectContaining({ id: 'azure', configured: false, available: false })]));

    const loginRoute = await realFetch(`${baseUrl}/admin/api/providers/copilot/login`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(loginRoute.status).toBe(200);
  });

  it('returns sanitized provider diagnostics for admins', async () => {
    (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: 'http://user:secret@127.0.0.1:1/v1' });
    await startApp();
    const cookie = await login();

    const res = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'self-host',
        name: 'Self-Host',
        configured: true,
        available: false,
        baseUrl: 'http://127.0.0.1:1/v1',
      }),
      expect.objectContaining({
        id: 'openai-codex',
        name: 'OpenAI Codex',
        configured: false,
        available: false,
        baseUrl: 'https://chatgpt.com/backend-api/codex',
      }),
    ]));
    expect(body).toHaveLength(6);
    expect(body).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'deepseek', name: 'DeepSeek', configured: false, available: false })]));
    expect(body).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'gemini', name: 'Gemini', configured: false, available: false })]));
    expect(JSON.stringify(body)).not.toContain('secret');
  });

  it('maps every provider ID to its explicit display name', async () => {
    const { PROVIDER_NAMES } = await import('../src/admin');
    const { PROVIDERS } = await import('../src/providers');
    expect(Object.keys(PROVIDER_NAMES).sort()).toEqual([...PROVIDERS].sort());
    expect(PROVIDER_NAMES).toEqual({
      'self-host': 'Self-Host',
      'openai-codex': 'OpenAI Codex',
      azure: 'Azure',
      deepseek: 'DeepSeek',
      gemini: 'Gemini',
      copilot: 'Copilot',
    });
  });

  it('keeps missing Copilot credentials configured false after catalog refresh', async () => {
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    await startApp();

    const catalogRes = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(catalogRes.status).toBe(200);

    const cookie = await login();
    const res = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'copilot', configured: false, available: false })]));
  });

  it('returns safe model summaries in provider diagnostics after catalog refresh', async () => {
    await startSelfHost();
    (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ name: 'Self-host endpoint', baseUrl: selfHostBaseUrl });
    const { createKey } = await import('../src/auth');
    const key = createKey('demo');
    await startApp();

    const catalogRes = await realFetch(`${baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key.key}` },
    });
    expect(catalogRes.status).toBe(200);

    const cookie = await login();
    const res = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const selfHost = body.find((entry: any) => entry.id === 'self-host');
    expect(selfHost).toEqual(expect.objectContaining({
      catalogModelCount: 1,
      models: [
        {
          id: 'gemma-dev',
          supportedEndpoints: ['/chat/completions'],
          details: expect.objectContaining({
            id: 'gemma-dev',
            provider: 'self-host',
            supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }],
          }),
          upstreamModel: {
            id: 'gemma-dev',
            object: 'model',
            max_model_len: 2048,
            base_instructions: 'You are Codex, a coding agent.',
          },
        },
      ],
    }));
    expect(JSON.stringify(selfHost)).toContain('max_model_len');
    expect(JSON.stringify(selfHost)).toContain('base_instructions');
  });

  it('reports provider diagnostics through the shared catalog cache', async () => {
    await startSelfHost();
    (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ name: 'Self-host endpoint', baseUrl: selfHostBaseUrl });
    await startApp();

    const cookie = await login();
    const res = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    const selfHost = body.find((entry: any) => entry.id === 'self-host');
    expect(selfHost).toEqual(expect.objectContaining({
      configured: true,
      available: true,
      catalogModelCount: 1,
      models: [
        {
          id: 'gemma-dev',
          supportedEndpoints: ['/chat/completions'],
          details: expect.objectContaining({ id: 'gemma-dev', provider: 'self-host' }),
          upstreamModel: {
            id: 'gemma-dev',
            object: 'model',
            max_model_len: 2048,
            base_instructions: 'You are Codex, a coding agent.',
          },
        },
      ],
    }));
  });

  it('keeps GET read-only and bypasses the shared cache through the CSRF-protected Detect action', async () => {
    await startSelfHost();
    (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ name: 'Self-host endpoint', baseUrl: selfHostBaseUrl });
    process.env.PROVIDER_MODELS_CACHE_MS = '300000';
    await startApp();

    const cookie = await login();
    const first = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(first.status).toBe(200);

    selfHostModelId = 'gemma-detected';

    const cached = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(cached.status).toBe(200);
    let body = await cached.json();
    let selfHost = body.find((entry: any) => entry.id === 'self-host');
    expect(selfHost.models.map((model: any) => model.id)).toEqual(['gemma-dev']);

    const queryAttempt = await realFetch(`${baseUrl}/admin/api/providers?detect=1`, {
      headers: { cookie },
      redirect: 'manual',
    });
    expect(queryAttempt.status).toBe(200);
    body = await queryAttempt.json();
    selfHost = body.find((entry: any) => entry.id === 'self-host');
    expect(selfHost.models.map((model: any) => model.id)).toEqual(['gemma-dev']);

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/providers/detect`, {
      method: 'POST',
      headers: { cookie },
      redirect: 'manual',
    });
    expect(missingCsrf.status).toBe(403);

    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();
    const detected = await realFetch(`${baseUrl}/admin/api/providers/detect`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: '{}',
      redirect: 'manual',
    });
    expect(detected.status).toBe(200);
    body = await detected.json();
    selfHost = body.find((entry: any) => entry.id === 'self-host');
    expect(selfHost.models.map((model: any) => model.id)).toEqual(['gemma-detected']);
    expect(selfHostModelsRequestCount).toBe(2);
  });

  it('manages self-host endpoints and non-LLM service config with CSRF protection', async () => {
    await startSelfHost();
    await startApp();
    const cookie = await login();
    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();

    const created = await realFetch(`${baseUrl}/admin/api/providers/self-host/endpoints`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Qwen local', baseUrl: selfHostBaseUrl, apiKey: 'endpoint-secret' }),
    });
    expect(created.status).toBe(200);
    const endpoint = await created.json();
    expect(endpoint).toMatchObject({ name: 'Qwen local', hasApiKey: true, apiKey: 'endpoint-secret' });

    const detected = await realFetch(`${baseUrl}/admin/api/providers/self-host/endpoints/detect`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl }),
    });
    expect(detected.status).toBe(200);
    await expect(detected.json()).resolves.toMatchObject({ ok: true, models: [{ id: 'gemma-dev' }] });

    const committedDetect = await realFetch(`${baseUrl}/admin/api/providers/self-host/endpoints/${endpoint.id}/detect`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(committedDetect.status).toBe(200);
    await expect(committedDetect.json()).resolves.toMatchObject({ ok: true, models: [{ id: 'gemma-dev' }] });

    const providersAfterDetect = await realFetch(`${baseUrl}/admin/api/providers`, {
      headers: { cookie },
      redirect: 'manual',
    });
    const selfHostAfterDetect = (await providersAfterDetect.json()).find((entry: any) => entry.id === 'self-host');
    expect(selfHostAfterDetect).toMatchObject({
      available: true,
      catalogModelCount: 1,
      models: [{ id: 'gemma-dev' }],
      endpoints: [expect.objectContaining({ id: endpoint.id, discoveryState: 'ready' })],
    });

    const services = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        foundryImageEndpoint: 'https://azure.example.test/image',
        foundryImageKey: 'azure-secret',
        imageModels: ['image-a'],
        ttsModels: ['tts-a', 'tts-b'],
        azureSpeechRegion: 'eastus',
        azureSpeechKey: 'speech-secret',
        comfyuiBaseUrl: 'http://127.0.0.1:8188',
        comfyuiOpsBaseUrl: 'http://127.0.0.1:18191',
        comfyuiOpsToken: 'ops-route-secret',
      }),
    });
    expect(services.status).toBe(200);
    const serviceBody = await services.json();
    expect(serviceBody).toMatchObject({
      azure: { configured: true, hasKey: true, imageModels: ['image-a'], ttsModels: ['tts-a', 'tts-b'] },
      azureSpeech: { configured: true, hasKey: true, region: 'eastus' },
      comfyui: { configured: true, baseUrl: 'http://127.0.0.1:8188' },
      comfyuiOps: { configured: true, hasToken: true, baseUrl: 'http://127.0.0.1:18191' },
    });
    expect(JSON.stringify(serviceBody)).toContain('azure-secret');
    expect(JSON.stringify(serviceBody)).toContain('speech-secret');
    expect(JSON.stringify(serviceBody)).toContain('ops-route-secret');
    const readServices = await realFetch(`${baseUrl}/admin/api/services`, { headers: { cookie } });
    expect(readServices.status).toBe(200);
    expect(JSON.stringify(await readServices.json())).toContain('ops-route-secret');
    const withoutCsrf = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ comfyuiOpsToken: null }),
    });
    expect(withoutCsrf.status).toBe(403);
    const preserved = await realFetch(`${baseUrl}/admin/api/services`, { headers: { cookie } });
    await expect(preserved.json()).resolves.toMatchObject({ comfyuiOps: { configured: true, hasToken: true } });

    // The default LLM model is a free-form string (the Admin combobox allows
    // ids outside the current catalog); saving any non-reserved value works.
    const savedDefault = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ defaultLlmModel: 'model-not-in-any-catalog' }),
    });
    expect(savedDefault.status).toBe(200);
    await expect(savedDefault.json()).resolves.toMatchObject({ defaultLlmModel: 'model-not-in-any-catalog' });

    const reservedDefault = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ defaultLlmModel: 'default' }),
    });
    expect(reservedDefault.status).toBe(400);
    await expect((await realFetch(`${baseUrl}/admin/api/services`, { headers: { cookie } })).json())
      .resolves.toMatchObject({ defaultLlmModel: 'model-not-in-any-catalog' });

    const clearedDefault = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ defaultLlmModel: '' }),
    });
    expect(clearedDefault.status).toBe(200);
    await expect(clearedDefault.json()).resolves.toMatchObject({ defaultLlmModel: '' });
  });
});

describe('admin session boundary', () => {
  it('protects Breeze settings and draft health checks with admin auth and CSRF', async () => {
    await startSelfHost();
    await startApp();
    const origin = selfHostBaseUrl.replace(/\/v1$/, '');
    const payload = { breezeTtsBaseUrl: origin };
    const anonymous = await realFetch(`${baseUrl}/admin/api/services/ping`, {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service: 'breeze', ...payload }),
    });
    expect(anonymous.status).toBe(302);
    const cookie = await login();
    const { csrfToken } = await (await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } })).json();
    for (const [path, method] of [['/services', 'PATCH'], ['/services/ping', 'POST']]) {
      const denied = await realFetch(`${baseUrl}/admin/api${path}`, {
        method, headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ service: 'breeze', ...payload }),
      });
      expect(denied.status).toBe(403);
    }
    const headers = { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' };
    const ping = await realFetch(`${baseUrl}/admin/api/services/ping`, {
      method: 'POST', headers, body: JSON.stringify({ service: 'breeze', ...payload }),
    });
    expect(ping.status).toBe(200);
    await expect(ping.json()).resolves.toMatchObject({ service: 'breeze', ok: true, path: '/health' });
    const saved = await realFetch(`${baseUrl}/admin/api/services`, {
      method: 'PATCH', headers, body: JSON.stringify(payload),
    });
    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toMatchObject({ breezeTts: { configured: true, baseUrl: origin } });
  });

  it('updates extra provider access through the authenticated admin API atomically', async () => {
    await startApp();
    const created = (await import('../src/auth')).createKey('provider-access');
    const cookie = await login();
    const { csrfToken } = await (await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } })).json();
    const headers = { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' };
    const patch = (body: unknown) => realFetch(`${baseUrl}/admin/api/keys/${created.id}`, {
      method: 'PATCH', headers, body: JSON.stringify(body),
    });
    expect((await patch({ extraProviders: { 'azure-foundry': false, comfyui: false } })).status).toBe(200);
    const list = await (await realFetch(`${baseUrl}/admin/api/keys`, { headers: { cookie } })).json();
    expect(list.find((key: { id: string }) => key.id === created.id).extraProviders).toMatchObject({
      'azure-foundry': false, 'azure-speech': true, 'breeze-tts': true, comfyui: false,
    });
    expect((await patch({ name: 'must-not-change', extraProviders: { comfyui: true, unexpected: false } })).status).toBe(400);
    const persisted = (await import('../src/auth')).getApiKeyById(created.id);
    expect(persisted).toMatchObject({ name: 'provider-access', extraProviders: { comfyui: false } });
    const denied = await realFetch(`${baseUrl}/api/comfyui/models`, { headers: { authorization: `Bearer ${created.key}` } });
    expect(denied.status).toBe(403);
  });

  it('allows authenticated administrators to mint one Engine token outside both download URLs', async () => {
    await startApp();
    const url = `${baseUrl}/admin/api/engine/enrollments`;
    const post = (headers: Record<string, string>) => realFetch(url, { method: 'POST', redirect: 'manual', headers });
    expect((await post({})).status).toBe(302);
    const cookie = await login();
    expect((await post({ cookie })).status).toBe(403);
    const { csrfToken } = await (await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } })).json();
    const result = await post({ cookie, 'x-csrf-token': csrfToken });
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
    const { command, windowsCommand } = await result.json();
    const token = command.match(/ TOKEN=([A-Za-z0-9_-]{22}) bash$/)?.[1];
    expect(token).toBeDefined();
    expect(command).toBe(`curl -fsSL ${baseUrl}/engine/enroll.sh | TOKEN=${token} bash`);
    expect(windowsCommand).toBe(`$env:TOKEN='${token}'; irm ${baseUrl}/engine/enroll.ps1 | iex`);
    for (const path of ['/enroll.sh', '/enroll.ps1']) {
      const script = await realFetch(`${baseUrl}/engine${path}`);
      const legacy = await realFetch(baseUrl + path);
      expect(script.status).toBe(200);
      expect(legacy.status).toBe(200);
      const body = await script.text();
      expect(body).not.toContain(token);
      expect(body).toBe(await legacy.text());
    }
  });

  it('requires an admin session before CSRF on /admin/logout', async () => {
    await startApp();

    const res = await realFetch(`${baseUrl}/admin/logout`, {
      method: 'POST',
      redirect: 'manual',
    });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/admin/login');
  });
});
