import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
let apiKeyA = '';
let apiKeyB = '';
let disabledKey = '';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

async function call(
  method: string,
  path: string,
  opts: { token?: string | null; body?: unknown; rawBody?: Buffer; contentType?: string } = {},
): Promise<{ status: number; json?: any; buffer?: Buffer; headers: Record<string, string> }> {
  const headers: Record<string, string> = {};
  if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? apiKeyA}`;
  let payload: string | Buffer | undefined;
  if (opts.rawBody) {
    payload = opts.rawBody;
    headers['Content-Type'] = opts.contentType ?? 'image/png';
  } else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
  const body = Buffer.from(await resp.arrayBuffer());
  const isJson = (resp.headers.get('content-type') ?? '').includes('application/json');
  let parsed: any;
  if (isJson && body.length > 0) {
    try { parsed = JSON.parse(body.toString('utf8')); } catch { parsed = undefined; }
  }
  return {
    status: resp.status,
    json: parsed,
    buffer: body,
    headers: Object.fromEntries(resp.headers.entries()),
  };
}

function chatEntry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `Session ${id}`,
    model: 'gpt-5.6-luna',
    mode: 'custom',
    reasoningEffort: 'off',
    turns: [
      { role: 'user', content: `hello ${id}` },
      { role: 'assistant', content: `hi from ${id}`, sources: [{ id: 's1', title: 'Ref', url: 'https://example.com/a' }] },
    ],
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function imageEntry(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    prompt: `draw ${id}`,
    params: { size: '1024x1024', quality: 'auto', output_format: 'png', n: 2 },
    imageCount: 2,
    format: 'png',
    createdAt: Date.now(),
    ...overrides,
  };
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-history-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  await startApp();
  const { createKey, updateKey } = await import('../../src/auth');
  apiKeyA = createKey('key-a').key;
  apiKeyB = createKey('key-b').key;
  disabledKey = createKey('key-disabled').key;
  const { listKeys } = await import('../../src/auth');
  updateKey(listKeys().find((k) => k.keyPrefix === disabledKey.slice(0, 8))!.id, { enabled: false });
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const db = await import('../../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('client history routes (spec 47)', () => {
  it('round-trips failed search history and image-only submissions through authenticated PUT and GET', async () => {
    const entry = chatEntry('failed-search', {
      turns: [], retryAttemptId: 'attempt-a', failedAttempts: [{
        id: 'attempt-a', afterTurn: 0, createdAt: 3,
        failure: { code: 'agent_search_failed', message: 'Search failed', retryable: true },
        turns: [{ role: 'user', content: '', attachments: [
          { id: 'image-a', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
        ] }, { role: 'assistant', content: 'Partial answer' }],
      }],
    });
    expect((await call('PUT', '/api/chat/history', { body: { entries: [entry] } })).status).toBe(200);
    expect((await call('GET', '/api/chat/history')).json.entries).toEqual([entry]);
    expect((await call('GET', '/api/chat/history', { token: apiKeyB })).json.entries).toEqual([]);
  });

  it('requires the API key', async () => {
    expect((await call('GET', '/api/chat/history', { token: null })).status).toBe(401);
    expect((await call('GET', '/api/image/history', { token: null })).status).toBe(401);
    expect((await call('GET', '/api/tts/history', { token: null })).status).toBe(401);
    expect((await call('PUT', '/api/chat/history', { token: null, body: { entries: [] } })).status).toBe(401);
  });

  it('does not retain legacy history routes or imagegen redirects', async () => {
    for (const url of ['/api/history/chat', '/api/history/image', '/api/history/tts', '/imagegen', '/imagegen/legacy']) {
      expect((await call('GET', url)).status).toBe(404);
    }
  });

  it('rejects disabled keys with 403', async () => {
    expect((await call('GET', '/api/chat/history', { token: disabledKey })).status).toBe(403);
  });

  it('chat: empty store returns an empty array envelope', async () => {
    const resp = await call('GET', '/api/chat/history');
    expect(resp.status).toBe(200);
    expect(resp.json).toEqual({ entries: [], updatedAt: null });
  });

  it('chat: PUT validates the envelope', async () => {
    expect((await call('PUT', '/api/chat/history', { body: { nope: 1 } })).status).toBe(400);
    expect((await call('PUT', '/api/chat/history', { body: { entries: 'x' } })).status).toBe(400);
  });

  it('chat: PUT normalizes and stores, GET returns it', async () => {
    const raw = chatEntry('a1', {
      title: 'x'.repeat(500), // truncated to 200
      reasoningEffort: 'ultra'.repeat(20), // truncated to 32
      mode: 'bogus', // falls back to custom
      turns: [
        { role: 'user', content: 'real user turn' },
        { role: 'system', content: 'dropped role' }, // not user/assistant
        { role: 'assistant', content: 'real assistant', sources: [
          { id: '', title: 'bad', url: 'javascript:alert(1)' }, // non-http(s) dropped
          { id: 'ok', title: 'ok', url: 'https://example.com/ok' },
          { id: 'dup', title: 'dup', url: 'https://example.com/ok' }, // dupe dropped
        ] },
      ],
      checkpoint: { version: 2 }, // invalid version dropped
    });
    const put = await call('PUT', '/api/chat/history', { body: { entries: [raw] } });
    expect(put.status).toBe(200);
    expect(put.json.count).toBe(1);
    const get = await call('GET', '/api/chat/history');
    expect(get.status).toBe(200);
    expect(get.json.entries).toHaveLength(1);
    const e = get.json.entries[0];
    expect(e.title).toHaveLength(200);
    expect(e.mode).toBe('custom');
    expect(e.reasoningEffort).toHaveLength(32);
    expect(e.checkpoint).toBeUndefined();
    expect(e.turns).toEqual([
      { role: 'user', content: 'real user turn' },
      { role: 'assistant', content: 'real assistant', sources: [{ id: 'ok', title: 'ok', url: 'https://example.com/ok' }] },
    ]);
  });

  it('chat: a fully malformed payload is rejected without wiping existing data', async () => {
    await call('PUT', '/api/chat/history', { body: { entries: [chatEntry('keep')] } });
    const bad = await call('PUT', '/api/chat/history', { body: { entries: [{ nope: true }, 42, null] } });
    expect(bad.status).toBe(400);
    const get = await call('GET', '/api/chat/history');
    expect(get.json.entries.map((e: any) => e.id)).toEqual(['keep']);
  });

  it('chat: drops invalid entries, keeps valid ones; empty array clears', async () => {
    const put = await call('PUT', '/api/chat/history', { body: { entries: [chatEntry('a1'), { noId: true }, chatEntry('b2')] } });
    expect(put.json.count).toBe(2);
    expect((await call('PUT', '/api/chat/history', { body: { entries: [] } })).status).toBe(200);
    expect((await call('GET', '/api/chat/history')).json.entries).toEqual([]);
  });

  it('chat: last-write-wins replace and per-key isolation', async () => {
    await call('PUT', '/api/chat/history', { body: { entries: [chatEntry('a1'), chatEntry('a2')] } });
    const putB = await call('PUT', '/api/chat/history', { token: apiKeyB, body: { entries: [chatEntry('b1')] } });
    expect(putB.status).toBe(200);
    expect((await call('GET', '/api/chat/history')).json.entries.map((e: any) => e.id)).toEqual(['a1', 'a2']);
    expect((await call('GET', '/api/chat/history', { token: apiKeyB })).json.entries.map((e: any) => e.id)).toEqual(['b1']);
    const replace = await call('PUT', '/api/chat/history', { body: { entries: [chatEntry('a-again')] } });
    expect(replace.json.count).toBe(1);
    expect((await call('GET', '/api/chat/history')).json.entries.map((e: any) => e.id)).toEqual(['a-again']);
  });

  it('image: POST upserts metadata, newest first; re-POST re-prepends', async () => {
    expect((await call('POST', '/api/image/history', { body: { prompt: 'no id' } })).status).toBe(400);
    expect((await call('POST', '/api/image/history', { body: imageEntry('img-a') })).status).toBe(200);
    expect((await call('POST', '/api/image/history', { body: imageEntry('img-b') })).status).toBe(200);
    let get = await call('GET', '/api/image/history');
    expect(get.json.entries.map((e: any) => e.id)).toEqual(['img-b', 'img-a']);
    expect((await call('POST', '/api/image/history', { body: imageEntry('img-a') })).status).toBe(200);
    get = await call('GET', '/api/image/history');
    expect(get.json.entries.map((e: any) => e.id)).toEqual(['img-a', 'img-b']);
    expect(get.json.entries[0].params.n).toBe(2);
  });

  it('image: blob PUT/GET round-trip with content type', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-a') });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const put = await call('PUT', '/api/image/history/img-a/images/1', { rawBody: bytes });
    expect(put.status).toBe(200);
    expect(put.json.bytes).toBe(bytes.length);
    const get = await call('GET', '/api/image/history/img-a/images/1');
    expect(get.status).toBe(200);
    expect(get.headers['content-type']).toBe('image/png');
    expect(Buffer.from(get.buffer!).equals(bytes)).toBe(true);
    expect((await call('GET', '/api/image/history/img-a/images/0')).status).toBe(404);
    expect((await call('PUT', '/api/image/history/img-a/images/abc', { rawBody: bytes })).status).toBe(400);
    expect((await call('PUT', '/api/image/history/img-a/images/9999', { rawBody: bytes })).status).toBe(400);
    expect((await call('PUT', '/api/image/history/img-a/images/0', { rawBody: Buffer.alloc(0) })).status).toBe(400);
  });

  it('image: thumbnail is a server-generated bounded WebP and leaves the original intact', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-thumb', { imageCount: 1 }) });
    const original = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: { r: 30, g: 90, b: 180 },
      },
    }).png().toBuffer();
    expect((await call('PUT', '/api/image/history/img-thumb/images/0', { rawBody: original })).status).toBe(200);

    const thumbnail = await call('GET', '/api/image/history/img-thumb/images/0/thumbnail');
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers['content-type']).toBe('image/webp');
    expect(thumbnail.headers['cache-control']).toBe('no-store');
    expect(thumbnail.headers['content-length']).toBe(String(thumbnail.buffer!.length));
    const thumbnailMetadata = await sharp(thumbnail.buffer).metadata();
    expect(thumbnailMetadata).toMatchObject({ format: 'webp', width: 256, height: 128 });

    const fullImage = await call('GET', '/api/image/history/img-thumb/images/0');
    expect(fullImage.status).toBe(200);
    expect(fullImage.headers['content-type']).toBe('image/png');
    expect(fullImage.buffer).toEqual(original);
  });

  it('image: thumbnail does not upscale small originals', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-small', { imageCount: 1 }) });
    const original = await sharp({
      create: {
        width: 80,
        height: 40,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    }).png().toBuffer();
    await call('PUT', '/api/image/history/img-small/images/0', { rawBody: original });

    const thumbnail = await call('GET', '/api/image/history/img-small/images/0/thumbnail');
    expect(thumbnail.status).toBe(200);
    expect(await sharp(thumbnail.buffer).metadata()).toMatchObject({
      format: 'webp',
      width: 80,
      height: 40,
    });
  });

  it('image: missing and invalid thumbnails return the existing missing-image response', async () => {
    expect((await call('GET', '/api/image/history/no-entry/images/0/thumbnail')).status).toBe(404);

    await call('POST', '/api/image/history', { body: imageEntry('img-invalid', { imageCount: 1 }) });
    await call('PUT', '/api/image/history/img-invalid/images/0', { rawBody: Buffer.from('not an image') });
    const invalid = await call('GET', '/api/image/history/img-invalid/images/0/thumbnail');
    expect(invalid.status).toBe(404);
    expect(invalid.json).toEqual({ error: 'Image not found.' });
  });

  it('image: thumbnail reads are authenticated and scoped to the caller key', async () => {
    expect((await call('GET', '/api/image/history/img-shared/images/0/thumbnail', { token: null })).status).toBe(401);

    const original = await sharp({
      create: {
        width: 320,
        height: 200,
        channels: 3,
        background: { r: 200, g: 20, b: 40 },
      },
    }).png().toBuffer();
    await call('POST', '/api/image/history', { body: imageEntry('img-shared', { imageCount: 1 }) });
    await call('PUT', '/api/image/history/img-shared/images/0', { rawBody: original });
    // A colliding entry id under another key must not grant access to key A's blob.
    await call('POST', '/api/image/history', {
      token: apiKeyB,
      body: imageEntry('img-shared', { imageCount: 1 }),
    });
    const otherKey = await call('GET', '/api/image/history/img-shared/images/0/thumbnail', { token: apiKeyB });
    expect(otherKey.status).toBe(404);

    const owner = await call('GET', '/api/image/history/img-shared/images/0/thumbnail');
    expect(owner.status).toBe(200);
  });

  it('image: oversized blob is rejected with 413', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-a') });
    const big = Buffer.alloc(16 * 1024 * 1024 + 1);
    big.fill(1);
    expect((await call('PUT', '/api/image/history/img-a/images/0', { rawBody: big })).status).toBe(413);
  });

  it('image: DELETE removes only the selected entry; collection DELETE is unavailable', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-a') });
    await call('POST', '/api/image/history', { body: imageEntry('img-b') });
    const bytes = Buffer.from([1, 2, 3]);
    await call('PUT', '/api/image/history/img-a/images/0', { rawBody: bytes });
    await call('PUT', '/api/image/history/img-b/images/0', { rawBody: bytes });

    expect((await call('DELETE', '/api/image/history/missing')).json.removed).toBe(false);
    expect((await call('DELETE', '/api/image/history/img-a')).json.removed).toBe(true);
    let get = await call('GET', '/api/image/history');
    expect(get.json.entries.map((e: any) => e.id)).toEqual(['img-b']);
    expect((await call('GET', '/api/image/history/img-a/images/0')).status).toBe(404);
    expect((await call('GET', '/api/image/history/img-b/images/0')).status).toBe(200);

    expect((await call('DELETE', '/api/image/history')).status).toBe(404);
    get = await call('GET', '/api/image/history');
    expect(get.json.entries.map((e: any) => e.id)).toEqual(['img-b']);
    expect((await call('GET', '/api/image/history/img-b/images/0')).status).toBe(200);
  });

  it('CORS preflight advertises every method the history API uses', async () => {
    const preflight = async (method: string, path: string) => {
      const resp = await fetch(`${baseUrl}${path}`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://app.example.com',
          'Access-Control-Request-Method': method,
          'Access-Control-Request-Headers': 'authorization, content-type',
        },
      });
      return { status: resp.status, headers: Object.fromEntries(resp.headers.entries()) };
    };
    // The history API actually uses PUT and DELETE; the browser preflights
    // them, so they must be advertised alongside GET/POST.
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const pre = await preflight(method, '/api/chat/history');
      expect(pre.status).toBe(204);
      expect(pre.headers['access-control-allow-origin']).toBe('*');
      const advertised = (pre.headers['access-control-allow-methods'] ?? '').split(',').map((m) => m.trim());
      expect(advertised).toEqual(expect.arrayContaining(['GET', 'POST', 'PUT', 'DELETE']));
      expect(pre.headers['access-control-allow-headers'] ?? '').toContain('Authorization');
    }
    // The blob PUT route (raw body) must preflight the same way.
    const preBlob = await preflight('PUT', '/api/image/history/x/images/0');
    expect(preBlob.status).toBe(204);
    expect((preBlob.headers['access-control-allow-methods'] ?? '')).toContain('PUT');
  });

  it('deleting a key removes its client history rows', async () => {
    await call('PUT', '/api/chat/history', { body: { entries: [chatEntry('a1')] } });
    await call('POST', '/api/image/history', { body: imageEntry('img-a') });
    await call('PUT', '/api/image/history/img-a/images/0', { rawBody: Buffer.from([9]) });
    const { listKeys, deleteKey } = await import('../../src/auth');
    const id = listKeys().find((k) => k.keyPrefix === apiKeyA.slice(0, 8))!.id;
    deleteKey(id);
    const { getDb } = await import('../../src/db');
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM client_history WHERE api_key_id = ?').get(id) as { n: number };
    expect(rows.n).toBe(0);
    const blobs = getDb().prepare('SELECT COUNT(*) AS n FROM client_history_image WHERE api_key_id = ?').get(id) as { n: number };
    expect(blobs.n).toBe(0);
  });
  it('chat: a corrupt stored row degrades to empty history without 500 or content leak', async () => {
    const marker = 'TOP-SECRET-MARKER-CONTENT-9f3k';
    const put = await call('PUT', '/api/chat/history', {
      body: { entries: [chatEntry('a1', { turns: [{ role: 'assistant', content: marker }] })] },
    });
    expect(put.status).toBe(200);
    const { listKeys } = await import('../../src/auth');
    const id = listKeys().find((k) => k.keyPrefix === apiKeyA.slice(0, 8))!.id;
    const { getDb } = await import('../../src/db');
    getDb().prepare("UPDATE client_history SET data = '{corrupt' WHERE api_key_id = ? AND kind = 'chat'").run(id);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const get = await call('GET', '/api/chat/history');
      expect(get.status).toBe(200);
      expect(get.json).toEqual({ entries: [], updatedAt: null });
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('corrupt');
      expect(String(warned)).toContain(id.slice(0, 8));
      // The diagnostic must not leak stored message content.
      expect(warned).not.toContain(marker);
    } finally {
      warn.mockRestore();
    }
  });

  it('image: blob PUT without metadata is rejected and creates no orphan blob', async () => {
    const resp = await call('PUT', '/api/image/history/ghost/images/0', { rawBody: Buffer.from([1, 2, 3]) });
    expect(resp.status).toBe(400);
    expect(resp.json.code).toBe('image_history_invalid');
    const { getDb } = await import('../../src/db');
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM client_history_image').get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it('image: blob PUT beyond the declared imageCount is rejected without partial state', async () => {
    await call('POST', '/api/image/history', { body: imageEntry('img-a') }); // imageCount 2
    const bytes = Buffer.from([9, 9]);
    const bad = await call('PUT', '/api/image/history/img-a/images/5', { rawBody: bytes });
    expect(bad.status).toBe(400);
    expect(bad.json.code).toBe('image_history_invalid');
    const { getDb } = await import('../../src/db');
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM client_history_image').get() as { n: number };
    expect(rows.n).toBe(0);
    // Metadata untouched; a declared slot still works.
    expect((await call('GET', '/api/image/history')).json.entries.map((e: any) => e.id)).toEqual(['img-a']);
    expect((await call('PUT', '/api/image/history/img-a/images/1', { rawBody: bytes })).status).toBe(200);
  });

  it('image: ignores legacy quota environment values', async () => {
    process.env.HISTORY_IMAGE_MAX_TOTAL_BYTES = '1';
    process.env.HISTORY_IMAGE_MAX_BLOBS = '1';
    try {
      await call('POST', '/api/image/history', { body: imageEntry('img-a') });
      expect((await call('PUT', '/api/image/history/img-a/images/0', { rawBody: Buffer.alloc(2) })).status).toBe(200);
      expect((await call('PUT', '/api/image/history/img-a/images/1', { rawBody: Buffer.alloc(2) })).status).toBe(200);
    } finally {
      delete process.env.HISTORY_IMAGE_MAX_TOTAL_BYTES;
      delete process.env.HISTORY_IMAGE_MAX_BLOBS;
    }
  });
});
