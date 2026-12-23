import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
let server: Server | null = null;
let comfyuiServer: Server | null = null;
let baseUrl = '';
let comfyuiBaseUrl = '';
let comfyuiPromptCounter = 0;
let comfyuiHistoryFailure: 'wrapped' | 'top-level' | null = null;
let comfyuiCompleted = true;
let comfyuiInterrupts = 0;
let comfyuiRunningPrompt: string | null = null;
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

async function startComfyUI(): Promise<void> {
  comfyuiServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/users') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ users: {} }));
      return;
    }
    if (req.method === 'POST' && req.url === '/users') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify('hub-user'));
      return;
    }
    if (req.method === 'POST' && req.url === '/prompt') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.setHeader('content-type', 'application/json');
        comfyuiPromptCounter += 1;
        res.end(JSON.stringify({ prompt_id: body.client_id ? `prompt-${comfyuiPromptCounter}` : 'prompt-123' }));
      });
      return;
    }
    if (req.method === 'GET' && req.url === '/queue') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        queue_running: comfyuiRunningPrompt ? [[0, comfyuiRunningPrompt, {}, {}, []]] : [],
        queue_pending: [],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/interrupt') {
      comfyuiInterrupts += 1;
      res.setHeader('content-type', 'application/json');
      res.end('{}');
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/history/')) {
      const promptId = decodeURIComponent(req.url.slice('/history/'.length));
      res.setHeader('content-type', 'application/json');
      if (comfyuiHistoryFailure === 'top-level') {
        res.end(JSON.stringify({
          error: 'comfyui_upstream_error',
          message: 'getaddrinfo ENOTFOUND backend.example.invalid',
        }));
        return;
      }
      if (comfyuiHistoryFailure === 'wrapped') {
        res.end(JSON.stringify({
          [promptId]: {
            status: { completed: true },
            error: 'comfyui_upstream_error',
            message: 'getaddrinfo ENOTFOUND backend.example.invalid',
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        [promptId]: {
          status: { completed: comfyuiCompleted },
          outputs: {
            '14': { videos: [{ filename: `${promptId}.mp4`, subfolder: 'video', type: 'output' }] },
          },
        },
      }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/view?')) {
      res.setHeader('content-type', 'video/mp4');
      res.end(Buffer.from('fake-mp4'));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  comfyuiBaseUrl = await listen(comfyuiServer);
}

async function createApiKey(): Promise<string> {
  const { createKey } = await import('../src/auth');
  return createKey('demo').key;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-extra-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  comfyuiHistoryFailure = null;
  comfyuiCompleted = true;
  comfyuiPromptCounter = 0;
  comfyuiInterrupts = 0;
  comfyuiRunningPrompt = null;
  vi.resetModules();
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ imageModels: 'gpt-image-2.5-flare,gpt-image-1.5', ttsModels: 'gpt-4o-mini-tts' });
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  if (comfyuiServer) await new Promise<void>((resolve) => comfyuiServer!.close(() => resolve()));
  server = null;
  comfyuiServer = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const comfyuiJobs = await import('../src/comfyuiJobs');
    comfyuiJobs.stopComfyUIJobMonitorForTests();
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.unstubAllGlobals();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('catalog configuration routes', () => {
  it('requires Bearer auth and rejects x-api-key-only requests', async () => {
    const key = await createApiKey();
    await startApp();

    for (const catalog of ['image', 'tts', 'comfyui']) expect((await realFetch(`${baseUrl}/api/${catalog}/config`)).status).toBe(401);
    expect((await realFetch(`${baseUrl}/api/extra`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(404);
    expect((await realFetch(`${baseUrl}/api/image/config`, { headers: { 'x-api-key': key } })).status).toBe(401);
    expect((await realFetch(`${baseUrl}/api/tts/azure-speech/voices`)).status).toBe(404);
    for (const path of ['/api/tts/audio/speech', '/api/tts/azure-speech/speech', '/api/tts/breeze/audio/speech']) {
      expect((await realFetch(`${baseUrl}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } })).status).toBe(404);
    }
    expect((await realFetch(`${baseUrl}/api/tts/azure-speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'hello', voice: 'en-US-JennyNeural', locale: 'en-US' }),
    })).status).toBe(401);
  });

  it('returns no-store non-LLM media config only', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${baseUrl}/api/image/config`, {
      headers: { Authorization: `Bearer ${key}` },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const ttsRes = await realFetch(`${baseUrl}/api/tts/config`, { headers: { Authorization: `Bearer ${key}` } });
    expect(ttsRes.headers.get('cache-control')).toContain('no-store');
    const body = { ...await res.json(), ...await ttsRes.json() };
    expect(body).toEqual({
      image: {
        models: ['gpt-image-2.5-flare', 'gpt-image-1.5'],
        defaultModel: 'gpt-image-2.5-flare',
      },
      tts: {
        models: ['gpt-4o-mini-tts'],
        defaultModel: 'gpt-4o-mini-tts',
        capabilities: expect.objectContaining({ 'gpt-4o-mini-tts': expect.objectContaining({ instructions: true }) }),
      },
      breezeTts: { enabled: false, model: 'BreezeBlue/Breeze-TTS-2', speechPath: '/api/tts/breeze' },
      azureSpeech: {
        enabled: false,
        speechPath: '/api/tts/azure-speech',
      },
    });
    expect(body.chat).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('should-not-leak');
  });

  it('advertises ComfyUI natively and retires the programmatic media routes', async () => {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    const key = await createApiKey();
    await startApp();

    const config = await realFetch(`${baseUrl}/api/comfyui/config`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const comfyuiConfig = (await config.json()).comfyui;
    expect(comfyuiConfig).toEqual(expect.objectContaining({
      enabled: true,
      protocol: 'comfyui-native',
      capabilities: { pluginsManage: false, modelsManage: true },
    }));
    expect(comfyuiConfig.submitPath).toBeUndefined();
    expect(comfyuiConfig.jobsPath).toBeUndefined();

    const { verifyKey, updateKey } = await import('../src/auth');
    updateKey(verifyKey(key)!.id, { capabilities: { 'comfyui.plugins.manage': true } });
    const delegatedConfig = await realFetch(`${baseUrl}/api/comfyui/config`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect((await delegatedConfig.json()).comfyui.capabilities).toEqual({ pluginsManage: true, modelsManage: true });

    // The retired durable-media surface is no longer registered: every
    // former route now falls through to the generic 404 handler.
    for (const retired of [
      ['POST', '/api/comfyui/prompt'],
      ['GET', '/api/comfyui/jobs'],
      ['GET', '/api/comfyui/jobs/comfyui_x'],
      ['GET', '/api/comfyui/jobs/comfyui_x/outputs/0'],
      ['GET', '/api/comfyui/history/prompt-123'],
      ['GET', '/api/comfyui/view?filename=video.mp4&type=output'],
    ] as const) {
      const response = await realFetch(`${baseUrl}${retired[1]}`, {
        method: retired[0],
        headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        ...(retired[0] === 'POST' ? { body: JSON.stringify({ prompt: {} }) } : {}),
      });
      expect(response.status).toBe(404);
    }

    // The launcher session route remains the programmatic gateway.
    const session = await realFetch(`${baseUrl}/api/comfyui/native/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({ path: '/comfyui/' });
  });

  it('keeps native Azure AI Speech on its own regional key and SSML routes', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-secret' });
    const key = await createApiKey();
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      expect(new Headers(init?.headers).get('Ocp-Apim-Subscription-Key')).toBe('speech-secret');
      expect(new Headers(init?.headers).get('Authorization')).toBeNull();
      expect(target).toBe('https://eastus.tts.speech.microsoft.com/cognitiveservices/v1');
      expect(String(init?.body)).toContain('<voice name="zh-CN-XiaoxiaoNeural">');
      expect(String(init?.body)).toContain('你好');
      return new Response(Buffer.from('azure-audio'), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    await startApp();

    const config = await realFetch(`${baseUrl}/api/tts/config`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect((await config.json()).azureSpeech).toEqual({
      enabled: true,
      speechPath: '/api/tts/azure-speech',
    });

    const voices = await realFetch(`${baseUrl}/api/tts/azure-speech/voices`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    expect(voices.status).toBe(404);

    const response = await realFetch(`${baseUrl}/api/tts/azure-speech`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        input: '你好',
        voice: 'zh-CN-XiaoxiaoNeural',
        locale: 'zh-CN',
        speed: 1,
        pitch: 0,
        volume: 0,
        output_format: 'mp3',
      }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/mpeg');
    expect(Buffer.from(await response.arrayBuffer()).toString()).toBe('azure-audio');
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('keeps a retired durable job resolvable through the native ownership engine', async () => {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    const firstKey = await createApiKey();
    const secondKey = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const { getDb } = await import('../src/db');
    const now = Date.now();
    getDb().prepare(`
      INSERT INTO comfyui_jobs (
        id, api_key_id, prompt_id, status, source, payload, outputs,
        created_at, updated_at, submitted_at, started_at, completed_at
      ) VALUES ('retired-durable', ?, 'prompt-1', 'completed', 'durable', '{}', ?, ?, ?, ?, ?, ?)
    `).run(
      verifyKey(firstKey)!.id,
      JSON.stringify([{ filename: 'prompt-1.mp4', subfolder: 'video', type: 'output' }]),
      now, now, now, now, now,
    );

    const { getComfyUIJob, getComfyUIJobOutput, getComfyUINativeQueue, getComfyUINativeHistory } = await import('../src/comfyuiJobs');
    const firstId = verifyKey(firstKey)!.id;
    const secondId = verifyKey(secondKey)!.id;

    const job = getComfyUIJob(firstId, 'retired-durable');
    expect(job).toMatchObject({ status: 'completed', outputs: [{ filename: 'prompt-1.mp4', subfolder: 'video', type: 'output' }] });
    expect(getComfyUIJob(secondId, 'retired-durable')).toBeNull();
    expect(getComfyUIJobOutput(firstId, 'retired-durable', 0)).toMatchObject({ filename: 'prompt-1.mp4' });
    expect(getComfyUIJobOutput(secondId, 'retired-durable', 0)).toBeNull();
    expect(getComfyUINativeQueue(secondId)).toEqual({ queue_running: [], queue_pending: [] });
    const history = await getComfyUINativeHistory(firstId, 'prompt-1');
    expect(history['prompt-1']).toMatchObject({ status: { completed: true } });
    expect(await getComfyUINativeHistory(secondId, 'prompt-1')).not.toHaveProperty('prompt-1');
  });

  it('queues through the engine and completes jobs with output metadata', async () => {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    const firstKey = await createApiKey();
    const secondKey = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const firstId = verifyKey(firstKey)!.id;
    const secondId = verifyKey(secondKey)!.id;

    const queued = await jobs.submitComfyUIJob(firstId, { prompt: { '1': { class_type: 'LoadImage', inputs: {} } } }, 'durable');
    expect(queued).toMatchObject({ prompt_id: 'prompt-1', status: 'queued' });

    // The server monitor owns progress. This explicit cycle stands in for its
    // timer; no browser-pulled history polling is involved.
    await jobs.refreshComfyUIJobsOnce();
    const { getDb } = await import('../src/db');
    const rawRows = getDb().prepare(
      `SELECT id, prompt_id, status, outputs FROM comfyui_jobs WHERE api_key_id = ?`,
    ).all(firstId) as Array<{ id: string; prompt_id: string; status: string; outputs: string }>;
    expect(rawRows).toEqual([expect.objectContaining({
      id: queued.job_id,
      prompt_id: queued.prompt_id,
      status: 'completed',
    })]);
    expect(JSON.parse(rawRows[0].outputs)).toEqual([{ filename: 'prompt-1.mp4', subfolder: 'video', type: 'output' }]);
    expect(jobs.getComfyUIJob(secondId, queued.job_id)).toBeNull();
    expect(jobs.getComfyUIJobOutput(firstId, queued.job_id, 0)).toMatchObject({ filename: 'prompt-1.mp4' });
    expect(getDb().prepare(
      `SELECT id FROM comfyui_jobs WHERE api_key_id = ?`,
    ).all(secondId)).toEqual([]);
  });

  it('keeps the backlog in Hub and fills a two-job upstream window', async () => {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    comfyuiCompleted = false;
    const firstKey = await createApiKey();
    const secondKey = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const firstId = verifyKey(firstKey)!.id;
    const secondId = verifyKey(secondKey)!.id;

    const first = await jobs.submitComfyUIJob(firstId, { prompt: { '1': { class_type: 'LoadImage', inputs: { marker: 'first-a' } } } }, 'durable');
    const second = await jobs.submitComfyUIJob(firstId, { prompt: { '1': { class_type: 'LoadImage', inputs: { marker: 'second-a' } } } }, 'durable');
    const other = await jobs.submitComfyUIJob(secondId, { prompt: { '1': { class_type: 'LoadImage', inputs: { marker: 'first-b' } } } }, 'durable');

    expect(first.prompt_id).toBe('prompt-1');
    expect(second.prompt_id).toBe('prompt-2');
    expect(other.prompt_id).toBeNull();
    expect(comfyuiPromptCounter).toBe(2);

    comfyuiCompleted = true;
    await jobs.refreshComfyUIJobsOnce();
    expect(comfyuiPromptCounter).toBe(3);

    const { getDb } = await import('../src/db');
    const rows = (apiKeyId: string) => getDb().prepare(
      `SELECT id, prompt_id, status FROM comfyui_jobs WHERE api_key_id = ? ORDER BY created_at`,
    ).all(apiKeyId);
    const firstJobs = rows(firstId);
    const secondJobs = rows(secondId);
    expect(firstJobs.filter((row: { status: string }) => row.status === 'queued')).toHaveLength(0);
    expect(secondJobs[0].prompt_id).toBe('prompt-3');
  });


  it('times out an overlong active workflow and releases the shared worker', async () => {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    const key = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const { getDb } = await import('../src/db');
    const ownerId = verifyKey(key)!.id;

    const job = await jobs.submitComfyUIJob(ownerId, { prompt: { '1': { class_type: 'LoadImage', inputs: {} } } }, 'durable');
    getDb().prepare(`
      UPDATE comfyui_jobs
      SET status = 'running', started_at = ?, updated_at = ?
      WHERE id = ?
    `).run(Date.now() - 3 * 60 * 60 * 1000, Date.now(), job.job_id);
    comfyuiRunningPrompt = 'prompt-1';

    await jobs.refreshComfyUIJobsOnce();
    expect(comfyuiInterrupts).toBe(1);
    expect(jobs.getComfyUIJob(ownerId, job.job_id)).toMatchObject({
      status: 'timed_out',
      error: expect.stringContaining('execution timeout'),
    });
  });

  it('marks queued jobs failed when a completed history entry contains an upstream error', async () => {
    await testHistoryFailure('wrapped');
  });

  it('marks queued jobs failed when the history endpoint returns an upstream error object', async () => {
    await testHistoryFailure('top-level');
  });

  async function testHistoryFailure(mode: 'wrapped' | 'top-level') {
    await startComfyUI();
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl });
    const key = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const ownerId = verifyKey(key)!.id;

    const queued = await jobs.submitComfyUIJob(ownerId, { prompt: { '1': { class_type: 'LoadImage', inputs: {} } } }, 'durable');
    comfyuiHistoryFailure = mode;

    await jobs.refreshComfyUIJobsOnce();
    expect(jobs.getComfyUIJob(ownerId, queued.job_id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('getaddrinfo ENOTFOUND backend.example.invalid'),
    });
  }

  it('persists the ComfyUI connection classification on the durable job instead of a fetch failure', async () => {
    (await import('../src/serviceConfig')).saveServiceConfig({ comfyuiBaseUrl: 'http://comfyui.test.invalid' });
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).endsWith('/queue')) return Response.json({queue_running: [],queue_pending: []});
      throw Object.assign(new TypeError('fetch failed'), {cause});
    }));
    const key = await createApiKey();
    await startApp();
    const { verifyKey } = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const ownerId = verifyKey(key)!.id;

    const failed = await jobs.submitComfyUIJob(ownerId, { prompt: { '1': { class_type: 'LoadImage', inputs: {} } } }, 'durable')
      .then(
        () => null,
        (error: unknown) => error instanceof Error ? error.message : String(error),
      );
    expect(failed).toBe('ComfyUI upstream connection failed (ECONNREFUSED)');
    const { getDb } = await import('../src/db');
    const rows = getDb().prepare(
      `SELECT status, error FROM comfyui_jobs WHERE api_key_id = ?`,
    ).all(ownerId) as Array<{ status: string; error: string | null }>;
    expect(rows).toEqual([expect.objectContaining({
      status: 'failed',
      error: 'ComfyUI upstream connection failed (ECONNREFUSED)',
    })]);
  });

});

describe('legacy config and image route removal', () => {
  it('does not register /api/config', async () => {
    await startApp();
    expect((await realFetch(`${baseUrl}/api/config`)).status).toBe(404);
  });

  it('moves image actions from /api/v1/images to /api/image', async () => {
    const key = await createApiKey();
    await startApp();

    expect((await realFetch(`${baseUrl}/api/v1/images/generations`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'hi' }),
    })).status).toBe(404);

    expect((await realFetch(`${baseUrl}/api/image/gen`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    })).status).toBe(415);
    expect((await realFetch(`${baseUrl}/api/image/generate`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } })).status).toBe(404);

    // Auth passes on the new path; missing Foundry config then fails inside the
    // image proxy, proving the route is registered under /api/image.
    expect((await realFetch(`${baseUrl}/api/image/gen`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
      },
      body: (() => { const form = new FormData(); form.set('prompt', 'hi'); return form; })(),
    })).status).toBe(502);
  });

  it('requires Bearer auth on image actions and rejects x-api-key-only requests', async () => {
    const key = await createApiKey();
    await startApp();

    const res = await realFetch(`${baseUrl}/api/image/gen`, {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ prompt: 'hi' }),
    });

    expect(res.status).toBe(401);
  });

  it('updates lastUsedAt after image auth even when Foundry forwarding fails', async () => {
    const { createKey, listKeys } = await import('../src/auth');
    const created = createKey('image-demo');
    await startApp();

    const res = await realFetch(`${baseUrl}/api/image/gen`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${created.key}`,
      },
      body: (() => { const form = new FormData(); form.set('prompt', 'hi'); return form; })(),
    });

    expect(res.status).toBe(502);
    expect(listKeys().find((key) => key.id === created.id)?.lastUsedAt).toEqual(expect.any(Number));
  });
});
