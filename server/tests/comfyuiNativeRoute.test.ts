import { mkdtempSync, rmSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { createHash } from 'node:crypto';
import { connect as connectSocket, type Socket } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let dataDir: string;
let appServer: Server | null = null;
let comfyServer: Server | null = null;
let opsServer: Server | null = null;
let baseUrl = '';
let comfyBaseUrl = '';
let createdUsers: string[] = [];
let forwarded: Array<{ path: string; user: string | undefined; authorization: string | undefined; cookie: string | undefined; body: string }> = [];
let forwardedWsUser: string | undefined;
let comfyUpgradeSockets: Socket[] = [];
let opsActions: unknown[] = [];
let uploadBodies: string[] = [];
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function configureComfyUi(): Promise<void> {
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ comfyuiBaseUrl: comfyBaseUrl });
}

async function createApiKey(): Promise<string> {
  const { createKey } = await import('../src/auth');
  return createKey(`native-${createdUsers.length}`).key;
}

async function startApp(): Promise<void> {
  const { createRuntimeServer } = await import('../src/server');
  appServer = createRuntimeServer();
  baseUrl = await listen(appServer);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startComfy({ multiUser = true, objectInfoDelayMs = 0 } = {}): Promise<void> {
  comfyServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === 'GET' && req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><html><head><script type="module" src="./assets/main.js"></script></head><body>ComfyUI</body></html>');
      return;
    }
    if (req.method === 'GET' && req.url === '/system_stats') {
      res.setHeader('content-type','application/json'); res.end(JSON.stringify({system:{argv:['main.py']}})); return;
    }
    if (req.method === 'GET' && req.url === '/users') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(multiUser
        ? { storage: 'server', users: { default: 'default', ...Object.fromEntries(createdUsers.map((id) => [id, id])) } }
        : { storage: 'server', migrated: false }));
      return;
    }
    if (req.method === 'POST' && req.url === '/users') {
      const body = JSON.parse(await readBody(req));
      const userId = `${String(body.username)}_${createdUsers.length + 1}`;
      createdUsers.push(userId);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(userId));
      return;
    }
    if (req.method === 'GET' && req.url === '/queue') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      return;
    }
    if (req.method === 'GET' && req.url === '/object_info') {
      if (objectInfoDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, objectInfoDelayMs));
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: {} } } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/history/native-prompt-1') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        'native-prompt-1': {
          status: { completed: true },
          outputs: { '1': { videos: [{ filename: 'preview.mp4', type: 'output' }] } },
        },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/upload/image') {
      const body = await readBody(req);
      uploadBodies.push(body);
      const subfolder = body.match(/name="subfolder"\r\n\r\n([^\r]+)/)?.[1] ?? '';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'input.png', subfolder, type: 'input' }));
      return;
    }

    const body = await readBody(req);
    forwarded.push({
      path: req.url ?? '',
      user: typeof req.headers['comfy-user'] === 'string' ? req.headers['comfy-user'] : undefined,
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      body,
    });
    if (req.method === 'POST' && req.url === '/prompt') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ prompt_id: 'native-prompt-1' }));
      return;
    }
    if (req.url?.startsWith('/view?filename=preview.mp4')) {
      res.setHeader('content-type', 'video/mp4');
      res.end(Buffer.from('native-video'));
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  comfyServer.on('upgrade', (req, socket) => {
    if (!req.url?.startsWith('/ws')) {
      socket.destroy();
      return;
    }
    forwardedWsUser = typeof req.headers['comfy-user'] === 'string' ? req.headers['comfy-user'] : undefined;
    comfyUpgradeSockets.push(socket);
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'));
    socket.write(Buffer.from([0x81, 0x05, ...Buffer.from('hello')]));
  });
  comfyBaseUrl = await listen(comfyServer);
}

async function startOps(): Promise<void> {
  opsServer = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer native-ops-token') {
      res.statusCode = 401;
      res.end('{}');
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/plugins/actions') {
      opsActions.push(JSON.parse(await readBody(req)));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, restartRequired: true }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  process.env.COMFYUI_OPS_BASE_URL = await listen(opsServer);
  process.env.COMFYUI_OPS_TOKEN = 'native-ops-token';
}

function sessionCookie(response: Response): string {
  const value = response.headers.get('set-cookie');
  if (!value) throw new Error('missing native session cookie');
  return value.split(';', 1)[0];
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-comfyui-native-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  delete process.env.GUEST_MODE;
  delete process.env.DEV_PROXY;
  delete process.env.COMFYUI_OPS_BASE_URL;
  delete process.env.COMFYUI_OPS_TOKEN;
  createdUsers = [];
  forwarded = [];
  forwardedWsUser = undefined;
  comfyUpgradeSockets = [];
  opsActions = [];
  uploadBodies = [];
});

afterEach(async () => {
  for (const socket of comfyUpgradeSockets) socket.destroy();
  if (appServer) await new Promise<void>((resolve) => appServer!.close(() => resolve()));
  if (comfyServer) await new Promise<void>((resolve) => comfyServer!.close(() => resolve()));
  if (opsServer) await new Promise<void>((resolve) => opsServer!.close(() => resolve()));
  appServer = null;
  comfyServer = null;
  opsServer = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.COMFYUI_OPS_BASE_URL;
  delete process.env.COMFYUI_OPS_TOKEN;
  const db = await import('../src/db');
  db.closeDbForTests();
  const native = await import('../src/comfyuiNative');
  native.clearComfyUINativeSessionsForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('native ComfyUI workspace', () => {
  it('requires a Hub-issued session and does not expose the upstream', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();

    expect((await realFetch(`${baseUrl}/comfyui/`)).status).toBe(401);

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(launch.status).toBe(200);
    expect(await launch.json()).toEqual({
      path: '/comfyui/',
    });
    const cookie = sessionCookie(launch);
    expect(cookie).not.toContain(key);
    expect(cookie).not.toContain(comfyBaseUrl);
  });

  it('launches the native workspace without selecting a Hub-owned workflow', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(launch.status).toBe(200);
    const payload = await launch.json() as { path?: string };
    expect(payload.path).toBe('/comfyui/');
    expect(payload.path).toBe('/comfyui/');
  });

  it('allows slow object metadata from a private upstream', async () => {
    await startComfy({ objectInfoDelayMs: 15_500 });
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    const objectInfo = await realFetch(`${baseUrl}/comfyui/object_info`, {
      headers: { Cookie: cookie },
    });
    expect(objectInfo.status).toBe(200);
    await expect(objectInfo.json()).resolves.toHaveProperty('CheckpointLoaderSimple');
  }, 20_000);

  it('creates stable isolated ComfyUI users and strips spoofed identity headers', async () => {
    await startComfy();
    await configureComfyUi();
    const firstKey = await createApiKey();
    const secondKey = await createApiKey();
    await startApp();

    const firstLaunch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstKey}` },
    });
    const secondLaunch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secondKey}` },
    });
    const firstCookie = sessionCookie(firstLaunch);
    const secondCookie = sessionCookie(secondLaunch);

    const first = await realFetch(`${baseUrl}/comfyui/features`, {
      headers: { Cookie: firstCookie, 'comfy-user': 'default', Authorization: 'Bearer spoofed' },
    });
    const second = await realFetch(`${baseUrl}/comfyui/features`, {
      headers: { Cookie: secondCookie },
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(forwarded).toHaveLength(2);
    expect(forwarded[0]).toMatchObject({ user: expect.stringContaining('hub-'), authorization: undefined, cookie: undefined });
    expect(forwarded[1].user).toBeTruthy();
    expect(forwarded[0].user).not.toBe(forwarded[1].user);

    const repeatLaunch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstKey}` },
    });
    const repeatCookie = sessionCookie(repeatLaunch);
    await realFetch(`${baseUrl}/comfyui/features`, { headers: { Cookie: repeatCookie } });
    expect(forwarded[2].user).toBe(forwarded[0].user);
  });

  it('auto-selects the bound user and blocks native account selection or creation', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    expect(createdUsers).toHaveLength(1);

    const secretManagerRead = await realFetch(`${baseUrl}/comfyui/v2/manager/get_openart_auth`, {
      headers: { Cookie: cookie },
    });
    expect(secretManagerRead.status).toBe(403);
    await expect(secretManagerRead.json()).resolves.toMatchObject({ error: 'comfyui_manager_operation_not_modeled' });

    const safeManagerRead = await realFetch(`${baseUrl}/comfyui/v2/customnode/installed`, {
      headers: { Cookie: cookie },
    });
    expect(safeManagerRead.status).toBe(200);
    expect(forwarded.at(-1)?.path).toBe('/v2/customnode/installed');

    const index = await realFetch(`${baseUrl}/comfyui/`, { headers: { Cookie: cookie } });
    expect(index.status).toBe(200);
    const html = await index.text();
    expect(html).toContain('<script src="/comfyui/_hub/session-bootstrap.js"></script>');
    expect(html.indexOf('session-bootstrap.js')).toBeLessThan(html.indexOf('type="module"'));

    const bootstrap = await realFetch(`${baseUrl}/comfyui/_hub/session-bootstrap.js`, { headers: { Cookie: cookie } });
    expect(bootstrap.status).toBe(200);
    const bootstrapJs = await bootstrap.text();
    expect(bootstrapJs).toContain('Comfy.userId');
    expect(bootstrapJs).toContain(createdUsers[0]);

    const users = await realFetch(`${baseUrl}/comfyui/users`, { headers: { Cookie: cookie } });
    expect(users.status).toBe(200);
    const payload = await users.json() as { storage: string; users: Record<string, string> };
    expect(payload.storage).toBe('server');
    expect(Object.keys(payload.users)).toEqual([createdUsers[0]]);

    const create = await realFetch(`${baseUrl}/comfyui/users`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'another-user' }),
    });
    expect(create.status).toBe(403);
    await expect(create.json()).resolves.toMatchObject({ error: 'comfyui_user_management_forbidden' });
    expect(createdUsers).toHaveLength(1);

    const managerMutation = await realFetch(`${baseUrl}/comfyui/v2/manager/queue/task`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'install',
        ui_id: 'task-1',
        client_id: 'client-1',
        params: { id: 'approved-package', selected_version: 'latest' },
      }),
    });
    expect(managerMutation.status).toBe(403);
    await expect(managerMutation.json()).resolves.toMatchObject({ error: 'comfyui_plugin_management_forbidden' });
  });

  it('maps an authorized Manager task to the modeled Ops action instead of the worker', async () => {
    await startComfy();
    await startOps();
    await configureComfyUi();
    const key = await createApiKey();
    const auth = await import('../src/auth');
    const owner = auth.verifyKey(key)!;
    auth.updateKey(owner.id, { capabilities: { 'comfyui.plugins.manage': true } });
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    const before = forwarded.length;
    const task = await realFetch(`${baseUrl}/comfyui/v2/manager/queue/task`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'install',
        ui_id: 'task-1',
        client_id: 'browser-client',
        params: { id: 'approved-package', selected_version: 'latest' },
      }),
    });
    expect(task.status).toBe(500);
    expect(opsActions).toEqual([]);
    expect(forwarded).toHaveLength(before);
    expect((await realFetch(`${baseUrl}/comfyui/v2/manager/queue/start`, {
      method: 'POST',
      headers: { Cookie: cookie },
    })).status).toBe(200);
  });

  it('revokes an existing native workspace session when its API key is disabled', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    const { verifyKey, updateKey } = await import('../src/auth');
    const owner = verifyKey(key)!;
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    updateKey(owner.id, { enabled: false });

    const request = await realFetch(`${baseUrl}/comfyui/features`, { headers: { Cookie: cookie } });
    expect(request.status).toBe(401);
    await expect(request.json()).resolves.toMatchObject({ error: 'comfyui_native_session_required' });
  });

  it('revokes an existing native session and WebSocket when ComfyUI access is disabled', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    const { verifyKey, updateKey } = await import('../src/auth');
    const owner = verifyKey(key)!;
    await startApp();
    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    const { default: WebSocket } = await import('ws');
    const ws = new WebSocket(baseUrl.replace('http:', 'ws:') + '/comfyui/ws?clientId=revoke', { headers: { Cookie: cookie } });
    try {
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
      updateKey(owner.id, { extraProviders: { comfyui: false } });
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('revoked socket remained open')), 1000)),
      ]);
      const request = await realFetch(`${baseUrl}/comfyui/features`, { headers: { Cookie: cookie } });
      expect(request.status).toBe(401);
      await expect(request.json()).resolves.toMatchObject({ error: 'comfyui_native_session_required' });
    } finally { ws.terminate(); }
  });

  it('namespaces native uploads and prevents another owner from previewing or referencing them', async () => {
    await startComfy();
    await configureComfyUi();
    const firstKey = await createApiKey();
    const secondKey = await createApiKey();
    await startApp();

    const firstLaunch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstKey}` },
    });
    const secondLaunch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secondKey}` },
    });
    const firstCookie = sessionCookie(firstLaunch);
    const secondCookie = sessionCookie(secondLaunch);
    const form = new FormData();
    form.append('image', new Blob(['fake-png'], { type: 'image/png' }), 'input.png');
    form.append('subfolder', 'spoofed/shared/path');

    const upload = await realFetch(`${baseUrl}/comfyui/upload/image`, {
      method: 'POST',
      headers: { Cookie: firstCookie },
      body: form,
    });
    expect(upload.status).toBe(200);
    const uploaded = await upload.json() as { name: string; subfolder: string; type: string };
    expect(uploaded).toMatchObject({ name: 'input.png', type: 'input' });
    expect(uploaded.subfolder).toMatch(/^hub\/[a-f0-9]{24}$/);
    expect(uploadBodies[0]).toContain(`\r\n\r\n${uploaded.subfolder}\r\n`);
    expect(uploadBodies[0]).not.toContain('spoofed/shared/path');

    expect((await realFetch(`${baseUrl}/comfyui/view?filename=input.png&subfolder=${encodeURIComponent(uploaded.subfolder)}&type=input`, {
      headers: { Cookie: firstCookie },
    })).status).toBe(200);
    expect((await realFetch(`${baseUrl}/comfyui/view?filename=input.png&subfolder=${encodeURIComponent(uploaded.subfolder)}&type=input`, {
      headers: { Cookie: secondCookie },
    })).status).toBe(404);

    const crossOwnerPrompt = await realFetch(`${baseUrl}/comfyui/prompt`, {
      method: 'POST',
      headers: { Cookie: secondCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: { '1': { class_type: 'LoadImage', inputs: { image: `${uploaded.subfolder}/input.png` } } },
      }),
    });
    expect(crossOwnerPrompt.status).toBe(403);
    await expect(crossOwnerPrompt.json()).resolves.toMatchObject({ error: 'comfyui_input_not_owned' });
  });

  it('forwards native request bodies and binary responses without translation', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();
    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    const body = JSON.stringify({ prompt: { '1': { class_type: 'SaveVideo', inputs: { seed: 42 } } } });
    const prompt = await realFetch(`${baseUrl}/comfyui/prompt`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body,
    });
    expect(prompt.status).toBe(200);
    expect(await prompt.json()).toEqual({ prompt_id: 'native-prompt-1' });
    expect(forwarded.at(-1)).toMatchObject({ path: '/prompt' });
    expect(JSON.parse(forwarded.at(-1)!.body)).toMatchObject(JSON.parse(body));
    const { getDb } = await import('../src/db');
    expect(getDb().prepare(`SELECT source FROM comfyui_jobs`).get()).toEqual({ source: 'native' });

    const { refreshComfyUIJobsOnce } = await import('../src/comfyuiJobs');
    await refreshComfyUIJobsOnce();

    const view = await realFetch(`${baseUrl}/comfyui/view?filename=preview.mp4&type=output` , { headers: { Cookie: cookie } });
    expect(view.status).toBe(200);
    expect(view.headers.get('content-type')).toContain('video/mp4');
    expect(Buffer.from(await view.arrayBuffer()).toString()).toBe('native-video');
  });

  it('rejects native sessions when ComfyUI multi-user mode is unavailable', async () => {
    await startComfy({ multiUser: false });
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();

    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(launch.status).toBe(503);
    await expect(launch.json()).resolves.toMatchObject({ error: 'comfyui_multi_user_required' });
  });

  it('forwards authenticated native WebSocket upgrades and frames', async () => {
    await startComfy();
    await configureComfyUi();
    const key = await createApiKey();
    await startApp();
    const launch = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    const cookie = sessionCookie(launch);
    const hubPort = Number(new URL(baseUrl).port);

    const received = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const client = connectSocket(hubPort, '127.0.0.1', () => {
        client.write([
          'GET /comfyui/ws?clientId=native-test HTTP/1.1',
          'Host: 127.0.0.1',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          `Cookie: ${cookie}`,
          '\r\n',
        ].join('\r\n'));
      });
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error('timed out waiting for native WebSocket response'));
      }, 2_000);
      client.on('data', (chunk) => {
        chunks.push(Buffer.from(chunk));
        const combined = Buffer.concat(chunks);
        if (combined.includes(Buffer.from('\r\n\r\n')) && combined.includes(Buffer.from('hello'))) {
          clearTimeout(timer);
          client.destroy();
          resolve(combined);
        }
      });
      client.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });

    expect(received.toString('utf8')).toContain('101 Switching Protocols');
    expect(received.includes(Buffer.from('hello'))).toBe(true);
    expect(forwardedWsUser).toContain('hub-');
  });
});
