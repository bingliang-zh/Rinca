import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir = '';
let appServer: Server | null = null;
let upstreamServer: Server | null = null;
let assetServer: Server | null = null;
let baseUrl = '';
let upstreamUrl = '';
let assetUrl = '';
let responseBody: unknown = { data: [{ b64_json: 'AQID' }] };
let upstreamRequests: Array<{ url: string; body: Buffer }> = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function call(path: string, init: RequestInit = {}, key: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
  });
}

async function createKey(): Promise<string> {
  const { createKey } = await import('../src/auth');
  return createKey('image-history-test').key;
}

async function history(key: string): Promise<any> {
  return (await call('/api/image/history', {}, key)).json();
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-image-persistence-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.FOUNDRY_IMAGE_KEY = 'test-foundry-key';
  process.env.IMAGE_MODELS = 'test-image-model';
  responseBody = { data: [{ b64_json: 'AQID' }] };
  upstreamRequests = [];

  assetServer = createServer((_req, res) => {
    res.setHeader('content-type', 'image/jpeg');
    res.end(Buffer.from([9, 8, 7, 6]));
  });
  assetUrl = await listen(assetServer);
  upstreamServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      upstreamRequests.push({ url: req.url ?? '', body: Buffer.concat(chunks) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(responseBody));
    });
  });
  upstreamUrl = await listen(upstreamServer);
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ foundryImageEndpoint: `${upstreamUrl}/openai/v1`, foundryImageKey: 'test-foundry-key', imageModels: ['test-image-model'] });

  const { createApp } = await import('../src/server');
  appServer = createServer(createApp());
  baseUrl = await listen(appServer);
});

afterEach(async () => {
  for (const server of [appServer, upstreamServer, assetServer]) {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  appServer = null;
  upstreamServer = null;
  assetServer = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.FOUNDRY_IMAGE_ENDPOINT;
  delete process.env.FOUNDRY_IMAGE_KEY;
  delete process.env.IMAGE_MODELS;
  const { closeDbForTests } = await import('../src/db');
  closeDbForTests();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

function imageForm(fields: Record<string, string | number>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
  return form;
}

describe('image request history persistence', () => {
  it('materializes a data URL into server bytes', async () => {
    const { materializeImageResults } = await import('../src/images');
    const blobs = await materializeImageResults([
      { url: 'data:image/webp;base64,CAk=' },
    ], 'png');
    expect(blobs).toEqual([{ mime: 'image/webp', data: Buffer.from([8, 9]) }]);
  });

  it('stores every b64_json and URL result before returning success', async () => {
    responseBody = { data: [{ b64_json: 'AQID' }, { url: `${assetUrl}/temporary.jpg` }] };
    const key = await createKey();
    const response = await call('/api/image/gen', {
      method: 'POST',
      body: imageForm({ prompt: 'two outputs', model: 'test-image-model', n: 2, output_format: 'png' }),
    }, key);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(responseBody);
    expect(upstreamRequests[0].url).toBe('/openai/v1/images/generations');
    const snapshot = await history(key);
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({
      prompt: 'two outputs',
      imageCount: 2,
      params: { model: 'test-image-model', n: 2, output_format: 'png' },
    });
    const id = snapshot.entries[0].id;
    const first = await call(`/api/image/history/${id}/images/0`, {}, key);
    const second = await call(`/api/image/history/${id}/images/1`, {}, key);
    expect(Buffer.from(await first.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
    expect(first.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await second.arrayBuffer())).toEqual(Buffer.from([9, 8, 7, 6]));
    expect(second.headers.get('content-type')).toBe('image/jpeg');
  });

  it('stores only numeric GPT Images token details and keeps outputTokens as image count', async () => {
    const rawResponseSecret = 'raw-response-must-not-be-logged';
    responseBody = {
      data: [{ b64_json: 'AQID' }, { b64_json: 'BAUG' }],
      usage: {
        input_tokens: 999,
        input_tokens_details: { text_tokens: 11, image_tokens: 22, cached_tokens: 1234 },
        output_tokens: 888,
        output_tokens_details: { text_tokens: 33, image_tokens: 44 },
        total_tokens: 1887,
      },
      diagnostic: rawResponseSecret,
    };
    const prompt = 'private-prompt-must-not-be-logged';
    const key = await createKey();
    const response = await call('/api/image/gen', {
      method: 'POST',
      body: imageForm({ prompt, model: 'gpt-image-1.5', n: 2, output_format: 'png' }),
    }, key);

    expect(response.status).toBe(200);
    const { getDb } = await import('../src/db');
    const row = getDb().prepare(`
      SELECT output_tokens AS outputTokens, metadata
      FROM requests
      ORDER BY rowid DESC
      LIMIT 1
    `).get() as { outputTokens: number; metadata: string };
    const metadata = JSON.parse(row.metadata);
    expect(row.outputTokens).toBe(2);
    expect(metadata).toEqual({
      op: 'generations',
      n: 2,
      output_format: 'png',
      model: 'gpt-image-1.5',
      image_pricing_mode: 'azure_token_usage',
      usage: {
        input_tokens_details: { text_tokens: 11, image_tokens: 22 },
        output_tokens_details: { text_tokens: 33, image_tokens: 44 },
      },
    });
    expect(JSON.stringify(metadata)).not.toContain(prompt);
    expect(JSON.stringify(metadata)).not.toContain(rawResponseSecret);
    expect(JSON.stringify(metadata)).not.toContain('cached_tokens');
    expect(JSON.stringify(metadata)).not.toContain('AQID');
    expect(JSON.stringify(metadata)).not.toContain('test-foundry-key');
  });

  it('marks new image requests for token pricing when usage is missing', async () => {
    responseBody = { data: [{ b64_json: 'AQID' }] };
    const key = await createKey();
    const response = await call('/api/image/gen', {
      method: 'POST',
      body: imageForm({ prompt: 'not logged', model: 'gpt-image-1.5' }),
    }, key);

    expect(response.status).toBe(200);
    const { getDb } = await import('../src/db');
    const { calcCost } = await import('../src/auth');
    const row = getDb().prepare(`
      SELECT model, input_tokens AS inputTokens, output_tokens AS outputTokens,
             cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
             metadata
      FROM requests
      ORDER BY rowid DESC
      LIMIT 1
    `).get() as {
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      metadata: string;
    };
    const metadata = JSON.parse(row.metadata);
    expect(metadata.image_pricing_mode).toBe('azure_token_usage');
    expect(metadata.usage).toBeUndefined();
    expect(calcCost(
      row.model,
      row.inputTokens,
      row.outputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      metadata,
    )).toBe(0);
  });

  it('extracts edit prompt and options from multipart fields', async () => {
    const key = await createKey();
    const form = new FormData();
    form.set('prompt', 'edit prompt');
    form.set('model', 'test-image-model');
    form.set('size', '1024x1536');
    form.set('quality', 'high');
    form.set('n', '1');
    form.set('output_format', 'webp');
    form.append('image', new Blob(['reference'], { type: 'image/png' }), 'reference.png');
    form.append('image', new Blob(['reference2'], { type: 'image/png' }), 'reference2.png');
    const response = await call('/api/image/gen', { method: 'POST', body: form }, key);

    expect(response.status).toBe(200);
    const snapshot = await history(key);
    expect(snapshot.entries[0]).toMatchObject({
      prompt: 'edit prompt',
      params: { model: 'test-image-model', size: '1024x1536', quality: 'high', n: 1, output_format: 'webp' },
    });
    expect(upstreamRequests[0].url).toBe('/openai/v1/images/edits');
  });

  it('fails the image request when URL materialization fails and leaves no history', async () => {
    responseBody = { data: [{ url: 'http://127.0.0.1:1/no-such-image' }] };
    const key = await createKey();
    const response = await call('/api/image/gen', {
      method: 'POST',
      body: imageForm({ prompt: 'must be complete' }),
    }, key);

    expect(response.status).toBe(502);
    expect((await response.json()).code).toBe('image_history_persistence_failed');
    expect((await history(key)).entries).toEqual([]);
  });

  it('persists the complete result despite a legacy quota environment value', async () => {
    process.env.HISTORY_IMAGE_MAX_TOTAL_BYTES = '2';
    responseBody = { data: [{ b64_json: 'AQID' }] };
    const key = await createKey();
    const response = await call('/api/image/gen', {
      method: 'POST',
      body: imageForm({ prompt: 'over quota' }),
    }, key);

    expect(response.status).toBe(200);
    expect((await history(key)).entries).toHaveLength(1);
    const { getDb } = await import('../src/db');
    const row = getDb().prepare('SELECT COUNT(*) AS n FROM client_history_image').get() as { n: number };
    expect(row.n).toBe(1);
  });
});
