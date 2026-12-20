import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/azureSpeechSdk', () => ({
  synthesizeAzureSpeechWithBoundaries: vi.fn(async () => ({
    audio: Buffer.from([7, 6, 5]),
    boundaries: [{
      text: 'Hello',
      textOffset: 0,
      wordLength: 5,
      audioOffsetTicks: 1_000_000,
      durationTicks: 3_000_000,
    }],
  })),
}));

let dataDir = '';
let appServer: Server | null = null;
let upstreamServer: Server | null = null;
let baseUrl = '';
let upstreamUrl = '';
let upstreamStatus = 200;
let upstreamBody = Buffer.from([0, 1, 2, 255]);
let upstreamContentType = 'audio/mpeg';
let upstreamRequest: { url: string; authorization: string | undefined; body: Buffer } | null = null;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function createApiKey(): Promise<string> {
  const { createKey } = await import('../src/auth');
  return createKey('tts-test').key;
}

async function call(path: string, init: RequestInit = {}, key?: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(init.headers ?? {}),
    },
  });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-tts-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  upstreamStatus = 200;
  upstreamBody = Buffer.from([0, 1, 2, 255]);
  upstreamContentType = 'audio/mpeg';
  upstreamRequest = null;

  upstreamServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      upstreamRequest = {
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks),
      };
      res.statusCode = upstreamStatus;
      res.setHeader('content-type', upstreamContentType);
      res.end(upstreamBody);
    });
  });
  upstreamUrl = await listen(upstreamServer);
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({
    foundryImageEndpoint: `${upstreamUrl}/openai/v1`,
    foundryImageKey: 'foundry-test-key',
    ttsModels: 'gpt-4o-mini-tts,tts-1,tts-1-hd,gpt-tts-preview',
    ttsModelFamilies: { 'gpt-tts-preview': 'gpt-4o-mini-tts' },
  });

  const { createApp } = await import('../src/server');
  appServer = createServer(createApp());
  baseUrl = await listen(appServer);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const server of [appServer, upstreamServer]) {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  appServer = null;
  upstreamServer = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  const { closeDbForTests } = await import('../src/db');
  closeDbForTests();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('Foundry TTS route', () => {
  it.each(['A warm narrator.', ' '])('rejects unsupported deployment instructions %j before upstream access', async (instructions) => {
    const key = await createApiKey();
    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tts-1', input: 'Hello.', instructions }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'tts_instructions_unsupported' });
    expect(upstreamRequest).toBeNull();
  });
  it('requires API-key authentication for TTS history metadata and audio routes', async () => {
    expect((await call('/api/tts/history')).status).toBe(401);
    expect((await call('/api/tts/history/00000000-0000-4000-8000-000000000000')).status).toBe(401);
    expect((await call('/api/tts/history/00000000-0000-4000-8000-000000000000/audio')).status).toBe(401);
    expect((await call('/api/tts/history', { method: 'DELETE' })).status).toBe(401);
  });

  it('requires Bearer API-key authentication', async () => {
    await createApiKey();
    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hello' }),
    });
    expect(response.status).toBe(401);
  });

  it('forwards the selected model and adjustable parameters and returns raw audio', async () => {
    const key = await createApiKey();
    upstreamContentType = 'audio/wav';
    const requestBody = {
      model: 'gpt-tts-preview',
      input: 'Hello from the Hub.',
      voice: 'marin',
      instructions: 'Speak warmly.',
      speed: 1.25,
      response_format: 'wav',
    };
    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requestBody),
    }, key);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(upstreamBody);
    const historyId = response.headers.get('x-tts-history-id');
    expect(historyId).toBeTruthy();
    expect(historyId as string).toMatch(/^[0-9a-f-]{36}$/i);
    expect(response.headers.get('access-control-expose-headers')).toContain('X-TTS-History-Id');
    expect(upstreamRequest).toEqual({
      url: '/openai/v1/audio/speech',
      authorization: 'Bearer foundry-test-key',
      body: Buffer.from(JSON.stringify(requestBody)),
    });
    const { getDb } = await import('../src/db');
    const row = getDb().prepare('SELECT public_path, upstream_path, model, metadata FROM requests').get() as {
      public_path: string; upstream_path: string; model: string; metadata: string;
    };
    expect(row).toMatchObject({
      public_path: '/api/tts/foundry',
      upstream_path: '/audio/speech',
      model: 'gpt-tts-preview',
    });
    expect(row.metadata).toContain('"voice":"marin"');
    expect(row.metadata).not.toContain('Hello from the Hub.');

    const list = await call('/api/tts/history', {}, key);
    expect(list.status).toBe(200);
    const history = await list.json() as { entries: Array<Record<string, unknown>> };
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({
      id: historyId,
      engine: 'foundry',
      model: 'gpt-tts-preview',
      input: requestBody.input,
      voice: 'marin',
      outputFormat: 'wav',
      contentType: 'audio/wav',
      audioBytes: 4,
      parameters: { speed: 1.25, instructions: 'Speak warmly.' },
    });
    expect(history.entries[0]).not.toHaveProperty('audio');
    const detail = await call(`/api/tts/history/${historyId}`, {}, key);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual(history.entries[0]);
    const audio = await call(`/api/tts/history/${historyId}/audio`, {}, key);
    expect(audio.status).toBe(200);
    expect(audio.headers.get('content-type')).toBe('audio/wav');
    expect(audio.headers.get('cache-control')).toBe('no-store');
    expect(audio.headers.get('x-content-type-options')).toBe('nosniff');
    expect(audio.headers.get('content-length')).toBe('4');
    expect(Buffer.from(await audio.arrayBuffer())).toEqual(upstreamBody);

    const otherKey = await createApiKey();
    expect((await (await call('/api/tts/history', {}, otherKey)).json()).entries).toEqual([]);
    expect((await call(`/api/tts/history/${historyId}`, {}, otherKey)).status).toBe(404);
    expect((await call(`/api/tts/history/${historyId}/audio`, {}, otherKey)).status).toBe(404);

    const removed = await call(`/api/tts/history/${historyId}`, { method: 'DELETE' }, key);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ removed: true });
    expect((await call(`/api/tts/history/${historyId}/audio`, {}, key)).status).toBe(404);
  });

  it('routes Azure OpenAI tts-1 deployments through the same native speech surface', async () => {
    const key = await createApiKey();
    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'tts-1-hd', input: 'Hello from Azure.', voice: 'alloy' }),
    }, key);

    expect(response.status).toBe(200);
    expect(upstreamRequest?.url).toBe('/openai/v1/audio/speech');
    expect(JSON.parse(upstreamRequest!.body.toString())).toMatchObject({
      model: 'tts-1-hd',
      input: 'Hello from Azure.',
      voice: 'alloy',
    });
  });

  it('rejects an unconfigured model and invalid parameter values before calling Foundry', async () => {
    const key = await createApiKey();
    const unlisted = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'not-configured', input: 'hello' }),
    }, key);
    expect(unlisted.status).toBe(400);
    expect((await unlisted.json()).error).toBe('tts_model_not_configured');
    expect(upstreamRequest).toBeNull();

    const badSpeed = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hello', speed: 4.1 }),
    }, key);
    expect(badSpeed.status).toBe(400);
    expect((await badSpeed.json()).error).toBe('tts_invalid_request');
    expect(upstreamRequest).toBeNull();
  });

  it('returns a useful JSON error for a Foundry failure without exposing the key', async () => {
    upstreamStatus = 422;
    upstreamBody = Buffer.from(JSON.stringify({ error: { message: 'unsupported voice' } }));
    upstreamContentType = 'application/json';
    const key = await createApiKey();
    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'hello' }),
    }, key);

    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toMatchObject({
      error: 'Azure OpenAI / Foundry speech request failed',
      message: 'unsupported voice',
    });
    expect(JSON.stringify(body)).not.toContain('foundry-test-key');
    const { getDb } = await import('../src/db');
    const row = getDb().prepare('SELECT error FROM requests').get() as { error: string | null };
    expect(row.error).toContain('upstream status 422');
    expect(row.error).not.toContain('unsupported voice');
    expect(row.error).not.toContain('hello');
    expect((await (await call('/api/tts/history', {}, key)).json()).entries).toEqual([]);
  });

  it('persists Azure AI Speech output and returns the same stable id header', async () => {
    const key = await createApiKey();
    const nativeFetch = globalThis.fetch;
    let azureStatus = 200;
    let azureBody = Buffer.from([5, 4, 3, 2]);
    let azureDeclaredLength: number | null = null;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === 'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1') {
        expect(new Headers(init?.headers).get('Ocp-Apim-Subscription-Key')).toBe('speech-test-key');
        return new Response(azureBody, {
          status: azureStatus,
          headers: {
            'content-type': azureStatus === 200 ? 'audio/wav' : 'application/json',
            ...(azureDeclaredLength === null ? {} : { 'content-length': String(azureDeclaredLength) }),
          },
        });
      }
      return nativeFetch(input, init);
    });
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-test-key' });

    const response = await call('/api/tts/azure-speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: '你好，历史记录。',
        voice: 'zh-CN-XiaoxiaoNeural',
        locale: 'zh-CN',
        style: 'cheerful',
        speed: 1.1,
        pitch: 2,
        volume: -3,
        output_format: 'wav',
      }),
    }, key);

    expect(response.status).toBe(200);
    const id = response.headers.get('x-tts-history-id');
    expect(id).toBeTruthy();
    expect(id as string).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from([5, 4, 3, 2]));
    const history = await (await call('/api/tts/history', {}, key)).json() as { entries: Array<Record<string, unknown>> };
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({
      id,
      engine: 'azure-speech',
      model: 'azure-speech/zh-CN-XiaoxiaoNeural',
      input: '你好，历史记录。',
      voice: 'zh-CN-XiaoxiaoNeural',
      outputFormat: 'wav',
      contentType: 'audio/wav',
      audioBytes: 4,
      parameters: { locale: 'zh-CN', style: 'cheerful', speed: 1.1, pitch: 2, volume: -3 },
    });
    const storedAudio = await call(`/api/tts/history/${id}/audio`, {}, key);
    expect(storedAudio.status).toBe(200);
    expect(Buffer.from(await storedAudio.arrayBuffer())).toEqual(Buffer.from([5, 4, 3, 2]));

    azureStatus = 429;
    azureBody = Buffer.from(JSON.stringify({ message: 'speech request failed' }));
    const failed = await call('/api/tts/azure-speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: 'this failure must not create a second row',
        voice: 'zh-CN-XiaoxiaoNeural',
        locale: 'zh-CN',
        output_format: 'wav',
      }),
    }, key);
    expect(failed.status).toBe(429);
    expect(failed.headers.get('x-tts-history-id')).toBeNull();
    expect((await (await call('/api/tts/history', {}, key)).json()).entries).toHaveLength(1);

    azureStatus = 200;
    azureBody = Buffer.alloc(0);
    azureDeclaredLength = 64 * 1024 * 1024 + 1;
    const oversized = await call('/api/tts/azure-speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: 'oversized Azure output',
        voice: 'zh-CN-XiaoxiaoNeural',
        locale: 'zh-CN',
        output_format: 'wav',
      }),
    }, key);
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: 'tts_history_audio_too_large' });
    expect(oversized.headers.get('x-tts-history-id')).toBeNull();
    expect((await (await call('/api/tts/history', {}, key)).json()).entries).toHaveLength(1);
  });

  it('does not report synthesis success or leave history when its atomic history write fails', async () => {
    const key = await createApiKey();
    const { getDb } = await import('../src/db');
    getDb().exec(`
      CREATE TRIGGER fail_tts_history_insert
      BEFORE INSERT ON tts_history
      BEGIN SELECT RAISE(FAIL, 'forced storage failure'); END;
    `);

    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'Do not return unpersisted audio.' }),
    }, key);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'tts_history_persistence_failed' });
    expect(response.headers.get('x-tts-history-id')).toBeNull();
    expect((await (await call('/api/tts/history', {}, key)).json()).entries).toEqual([]);
  });

  it('rejects oversized Foundry audio before reporting synthesis success', async () => {
    const key = await createApiKey();
    const nativeFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === `${upstreamUrl}/openai/v1/audio/speech`) {
        return new Response(Buffer.alloc(0), {
          status: 200,
          headers: {
            'content-type': 'audio/mpeg',
            'content-length': String(64 * 1024 * 1024 + 1),
          },
        });
      }
      return nativeFetch(input, init);
    });

    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'oversized output' }),
    }, key);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: 'tts_history_audio_too_large' });
    expect(response.headers.get('x-tts-history-id')).toBeNull();
    expect((await (await call('/api/tts/history', {}, key)).json()).entries).toEqual([]);
  });

  it('does not expose collection deletion for TTS history', async () => {
    const keyA = await createApiKey();
    const keyB = await createApiKey();
    const synthesize = (key: string, input: string) => call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input }),
    }, key);
    expect((await synthesize(keyA, 'one')).status).toBe(200);
    expect((await synthesize(keyA, 'two')).status).toBe(200);
    expect((await synthesize(keyB, 'other key')).status).toBe(200);

    const clear = await call('/api/tts/history', { method: 'DELETE' }, keyA);
    expect(clear.status).toBe(404);
    expect((await (await call('/api/tts/history', {}, keyA)).json()).entries).toHaveLength(2);
    expect((await (await call('/api/tts/history', {}, keyB)).json()).entries).toHaveLength(1);
  });

  it('fails synthesis rather than evicting entries when the per-key count limit is reached', async () => {
    const key = await createApiKey();
    const { getDb } = await import('../src/db');
    const db = getDb();
    const owner = db.prepare('SELECT id FROM api_keys WHERE key_prefix = ?').get(key.slice(0, 8)) as { id: string };
    const insert = db.prepare(`
      INSERT INTO tts_history (
        api_key_id, entry_id, created_at, engine, model, input_text, voice,
        output_format, content_type, parameters, audio
      ) VALUES (?, ?, ?, 'foundry', 'test-model', 'old entry', 'alloy',
        'mp3', 'audio/mpeg', '{}', ?)
    `);
    for (let index = 0; index < 500; index += 1) {
      insert.run(owner.id, `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`, index, Buffer.from([1]));
    }

    const response = await call('/api/tts/foundry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', input: 'quota reached' }),
    }, key);
    expect(response.status).toBe(507);
    expect(await response.json()).toMatchObject({ error: 'tts_history_quota_exceeded' });
    expect(response.headers.get('x-tts-history-id')).toBeNull();
    const entries = (await (await call('/api/tts/history', {}, key)).json()).entries;
    expect(entries).toHaveLength(500);
    expect(entries.some((entry: { input: string }) => entry.input === 'quota reached')).toBe(false);
  });
});

describe('Azure Speech word-boundary route', () => {
  it('returns an opt-in JSON envelope while persisting only raw audio in history', async () => {
    const key = await createApiKey();
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ azureSpeechRegion: 'eastus', azureSpeechKey: 'speech-test-key' });

    const response = await call('/api/tts/azure-speech', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        input: 'Hello',
        voice: 'en-US-JennyNeural',
        locale: 'en-US',
        output_format: 'wav',
        include_word_boundaries: true,
      }),
    }, key);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('x-tts-history-id')).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await response.json()).toEqual({
      audio: {
        content_type: 'audio/wav',
        output_format: 'wav',
        base64: Buffer.from([7, 6, 5]).toString('base64'),
      },
      word_boundaries: [{
        text: 'Hello',
        text_offset: 0,
        word_length: 5,
        audio_offset_ms: 100,
        duration_ms: 300,
      }],
    });
    expect(upstreamRequest).toBeNull();

    const history = await (await call('/api/tts/history', {}, key)).json() as { entries: Array<Record<string, unknown>> };
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({ contentType: 'audio/wav', audioBytes: 3 });
    const stored = await call(`/api/tts/history/${history.entries[0].id}/audio`, {}, key);
    expect(Buffer.from(await stored.arrayBuffer())).toEqual(Buffer.from([7, 6, 5]));
  });
});


describe('Breeze native TTS route', () => {
  it('advertises the separate engine and persists isolated native history without leaking instruction into logs', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', upstreamUrl);
    upstreamContentType = 'audio/pcm';
    const key = await createApiKey();
    const path = '/api/tts/breeze';
    expect((await call(path, { method: 'POST' })).status).toBe(401);
    const extra = await (await call('/api/tts/config', {}, key)).json() as any;
    expect(extra.breezeTts).toEqual({ enabled: true, model: 'BreezeBlue/Breeze-TTS-2', speechPath: path });
    expect(extra.tts.models).not.toContain('BreezeBlue/Breeze-TTS-2');
    const form = new FormData();
    for (const [name, value] of Object.entries({ text: 'Breeze test text.', instruction: 'Warm private instruction.', cfg_scale: '4', seed: '42' })) form.append(name, value);
    const response = await call(path, { method: 'POST', body: form }, key);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(upstreamBody);
    expect(upstreamRequest?.url).toBe('/v1/audio/speech');
    expect(upstreamRequest?.authorization).toBeUndefined();
    const id = response.headers.get('X-TTS-History-Id');
    const entries = await (await call('/api/tts/history', {}, key)).json() as any;
    expect(entries.entries).toHaveLength(1);
    expect(entries.entries[0]).toMatchObject({ id, engine: 'breeze', input: 'Breeze test text.', voice: 'S0', outputFormat: 'pcm', parameters: { instruction: 'Warm private instruction.', cfg_scale: 4, seed: 42 } });
    const otherKey = await createApiKey();
    expect((await call(`/api/tts/history/${id}/audio`, {}, otherKey)).status).toBe(404);
    const { getDb } = await import('../src/db');
    const logs = getDb().prepare('SELECT metadata FROM requests WHERE public_path = ?').all(path);
    expect(JSON.stringify(logs)).not.toContain('Warm private instruction');
    expect(JSON.stringify(logs)).not.toContain('Breeze test text');
    expect(Buffer.from(await (await call(`/api/tts/history/${id}/audio`, {}, key)).arrayBuffer())).toEqual(upstreamBody);
    expect((await call(`/api/tts/history/${id}`, { method: 'DELETE' }, key)).status).toBe(200);
  });
});
