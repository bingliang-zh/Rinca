/**
 * Unit tests for the client-history store (spec 47): transactional
 * integrity + quota enforcement for image blob writes, without the HTTP
 * layer. Fresh data dir per test; module reset + imports inside the test
 * so the db singleton follows AI_PROXY_HUB_DATA_DIR.
 */
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type HistoryStore = typeof import('../src/historyStore');
interface QuotaUsage { totalBytes: number; maxBlobs: number; }
interface QuotaLimits { totalBytes: number; maxBlobs: number; }
interface QuotaErrorLike { used: QuotaUsage; limits: QuotaLimits; }

let dataDir = '';

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-history-store-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.HISTORY_IMAGE_MAX_TOTAL_BYTES;
  delete process.env.HISTORY_IMAGE_MAX_BLOBS;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

async function store(): Promise<HistoryStore> {
  await import('../src/db');
  return import('../src/historyStore');
}

async function blobCount(): Promise<number> {
  const { getDb } = await import('../src/db');
  return (getDb().prepare('SELECT COUNT(*) AS n FROM client_history_image').get() as { n: number }).n;
}

describe('complete Chat display history', () => {
  it('stores and loads a failure-only session including images without crossing API-key ownership', async () => {
    const s = await store();
    const failedAttempts = [{
      id: 'attempt-a', afterTurn: 0, createdAt: 3,
      failure: { code: 'agent_search_failed', message: 'Search failed', retryable: true },
      turns: [
        { role: 'user', content: 'Search this', attachments: [
          { id: 'image-a', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
        ] },
        { role: 'assistant', content: 'Partial answer' },
      ],
    }];
    const entry = s.normalizeChatEntry({ id: 'failure-only', turns: [], failedAttempts, retryAttemptId: 'attempt-a' })!;
    s.putChatHistory('key-a', [entry]);
    expect(s.getChatHistory('key-a').entries[0]).toMatchObject({ turns: [], failedAttempts, retryAttemptId: 'attempt-a' });
    expect(s.getChatHistory('key-b').entries).toEqual([]);
  });
});

describe('putImageBlob integrity (spec 47)', () => {
  it('rejects a blob for an entry not declared in the metadata index, leaving no row', async () => {
    const s = await store();
    let threw: unknown = null;
    try {
      s.putImageBlob('key-a', 'ghost', 0, 'image/png', Buffer.from([1]));
    } catch (err) { threw = err; }
    expect(threw).toBeInstanceOf(s.ImageHistoryIntegrityError);
    expect(String(threw)).toContain('ghost');
    expect(await blobCount()).toBe(0);
  });

  it('rejects an image index outside the declared imageCount, leaving no row', async () => {
    const s = await store();
    s.upsertImageEntry('key-a', s.normalizeImageEntry({ id: 'a', imageCount: 2 })!);
    const reject = (index: number): unknown => {
      try { s.putImageBlob('key-a', 'a', index, 'image/png', Buffer.from([1])); return null; }
      catch (err) { return err; }
    };
    expect(reject(2)).toBeInstanceOf(s.ImageHistoryIntegrityError);   // == imageCount
    expect(reject(5)).toBeInstanceOf(s.ImageHistoryIntegrityError);   // beyond
    expect(reject(-1)).toBeInstanceOf(s.ImageHistoryIntegrityError);  // negative
    expect(reject(1.5)).toBeInstanceOf(s.ImageHistoryIntegrityError); // non-integer
    expect(reject(0)).toBeNull(); // valid slots still work
    expect(await blobCount()).toBe(1);
  });

  it('removes blobs from slots dropped by a metadata replacement', async () => {
    const s = await store();
    const first = s.normalizeImageEntry({ id: 'a', imageCount: 3 })!;
    s.upsertImageEntry('key-a', first);
    s.putImageBlob('key-a', 'a', 0, 'image/png', Buffer.from([0]));
    s.putImageBlob('key-a', 'a', 1, 'image/png', Buffer.from([1, 1]));
    s.putImageBlob('key-a', 'a', 2, 'image/png', Buffer.from([2, 2, 2]));
    expect(s.imageQuotaUsage('key-a')).toEqual({ totalBytes: 6, maxBlobs: 3 });

    s.upsertImageEntry('key-a', s.normalizeImageEntry({ id: 'a', imageCount: 1 })!);

    expect(s.imageQuotaUsage('key-a')).toEqual({ totalBytes: 1, maxBlobs: 1 });
    expect([...((s.getImageBlob('key-a', 'a', 0)?.data) ?? [])]).toEqual([0]);
    expect(s.getImageBlob('key-a', 'a', 1)).toBeNull();
    expect(s.getImageBlob('key-a', 'a', 2)).toBeNull();
  });

  it('does not serve an undeclared blob left by a corrupt metadata row', async () => {
    const s = await store();
    const { getDb } = await import('../src/db');
    getDb().prepare(
      `INSERT INTO client_history (api_key_id, kind, data, updated_at)
       VALUES (?, 'image', ?, ?)`,
    ).run('key-a', '{corrupt', Date.now());
    getDb().prepare(
      `INSERT INTO client_history_image (api_key_id, entry_id, image_index, mime, data)
       VALUES (?, ?, ?, ?, ?)`,
    ).run('key-a', 'a', 0, 'image/png', Buffer.from([1]));

    s.upsertImageEntry('key-a', s.normalizeImageEntry({ id: 'a', imageCount: 1 })!);
    expect(await blobCount()).toBe(0);
    expect(s.getImageBlob('key-a', 'a', 0)).toBeNull();
  });
});

describe('fixed image history limits', () => {
  it('ignores legacy quota environment values', async () => {
    const s = await store();
    process.env.HISTORY_IMAGE_MAX_TOTAL_BYTES = '2';
    process.env.HISTORY_IMAGE_MAX_BLOBS = '1';
    expect(s.imageHistoryLimits()).toEqual({ totalBytes: 512 * 1024 * 1024, maxBlobs: 1000 });
    s.upsertImageEntry('key-a', s.normalizeImageEntry({ id: 'a', imageCount: 2 })!);
    s.putImageBlob('key-a', 'a', 0, 'image/png', Buffer.alloc(3));
    s.putImageBlob('key-a', 'a', 1, 'image/png', Buffer.alloc(3));
    expect(s.imageQuotaUsage('key-a')).toEqual({ totalBytes: 6, maxBlobs: 2 });
  });
});
