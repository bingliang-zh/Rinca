import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import {
  beginImageHistoryReconciliation,
  deleteEntry,
  listHistory,
  loadImageUrl,
  loadThumbnailUrl,
  normalizeHistoryEntries,
  purgeLocalBlobs,
  replaceLocalImageCache,
} from './imageHistory';

function entry(id: string, imageCount = 1) {
  return {
    id,
    prompt: id,
    params: { size: 'auto', quality: 'auto', output_format: 'png', n: 1 },
    imageCount,
    format: 'png',
    createdAt: 1,
  };
}

class FakeURL extends URL {
  static createObjectURL(): string { return 'blob:fake'; }
  static revokeObjectURL(): void { /* no-op */ }
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('URL', FakeURL);
  vi.stubGlobal('Image', class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 1;
    naturalHeight = 1;
    set src(_value: string) { queueMicrotask(() => this.onload?.()); }
  });
  vi.stubGlobal('window', {
    location: { href: 'http://localhost/' },
    history: { replaceState: () => undefined },
  });
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('image cache fallback', () => {
  it('caches thumbnails separately and reuses them without fetching originals', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      status: 200,
      headers: { get: () => 'image/webp' },
      blob: async () => new Blob(['thumbnail'], { type: 'image/webp' }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await loadThumbnailUrl('thumb-cache-entry', 0)).toBe('blob:fake');
    expect(await loadThumbnailUrl('thumb-cache-entry', 0)).toBe('blob:fake');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/thumbnail');
  });

  it('repairs an undecodable cached thumbnail from the server', async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('ai-proxy-hub', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('image-blobs');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('image-blobs', 'readwrite');
      tx.objectStore('image-blobs').put(new Blob(['corrupt'], { type: 'image/webp' }), 'trusted-lan:bad-thumb:0:thumbnail');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    let decoded = false;
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 1;
      naturalHeight = 1;
      set src(_value: string) {
        queueMicrotask(() => decoded ? this.onload?.() : (decoded = true, this.onerror?.()));
      }
    });
    const fetchMock = vi.fn(async () => ({
      status: 200, headers: { get: () => 'image/webp' },
      blob: async () => new Blob(['repaired'], { type: 'image/webp' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await loadThumbnailUrl('bad-thumb', 0)).toBe('blob:fake');
    expect(await loadThumbnailUrl('bad-thumb', 0)).toBe('blob:fake');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('evicts both thumbnail and original on entry delete and orphan purge', async () => {
    replaceLocalImageCache([entry('deleted-sizes'), entry('orphaned-sizes')]);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'DELETE'
      ? { status: 200, headers: { get: (): string => 'application/json' }, json: async () => ({ deleted: true }) }
      : {
          status: 200, headers: { get: (): string => 'image/webp' },
          blob: async () => new Blob(['image'], { type: 'image/webp' }),
        });
    vi.stubGlobal('fetch', fetchMock);
    for (const id of ['deleted-sizes', 'orphaned-sizes']) {
      await loadThumbnailUrl(id, 0);
      await loadImageUrl(id, 0);
    }
    await deleteEntry('deleted-sizes');
    await purgeLocalBlobs([entry('orphaned-sizes')]);
    for (const id of ['deleted-sizes', 'orphaned-sizes']) {
      await loadThumbnailUrl(id, 0);
      await loadImageUrl(id, 0);
    }
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/images/'))).toHaveLength(8);
  });

  it('does not backfill a late thumbnail after orphan purge', async () => {
    let finish!: (response: {
      status: number; headers: { get: () => string }; blob: () => Promise<Blob>;
    }) => void;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockImplementation(async () => ({
        status: 200, headers: { get: () => 'image/webp' },
        blob: async () => new Blob(['fresh'], { type: 'image/webp' }),
      }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = loadThumbnailUrl('late-thumb', 0);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await purgeLocalBlobs([entry('late-thumb')]);
    finish({
      status: 200, headers: { get: () => 'image/webp' },
      blob: async () => new Blob(['stale'], { type: 'image/webp' }),
    });
    expect(await pending).toBeNull();
    expect(await loadThumbnailUrl('late-thumb', 0)).toBe('blob:fake');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('evicts thumbnail and original cache entries after a successful entry delete', async () => {
    replaceLocalImageCache([entry('clear-thumbnail-entry')]);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'DELETE'
      ? { status: 200, headers: { get: (): string => 'application/json' }, json: async () => ({ cleared: true }) }
      : {
          status: 200, headers: { get: (): string => 'image/webp' },
          blob: async () => new Blob(['thumbnail'], { type: 'image/webp' }),
        });
    vi.stubGlobal('fetch', fetchMock);
    await loadThumbnailUrl('clear-thumbnail-entry', 0);
    await loadImageUrl('clear-thumbnail-entry', 0);
    await deleteEntry('clear-thumbnail-entry');
    await loadThumbnailUrl('clear-thumbnail-entry', 0);
    await loadImageUrl('clear-thumbnail-entry', 0);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/images/'))).toHaveLength(4);
  });

  it('reads an image from the hub on a cache miss and returns an object URL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      headers: { get: () => 'image/png' },
      blob: async () => new Blob(['server-bytes'], { type: 'image/png' }),
    })));
    expect(await loadImageUrl('server-entry', 0)).toBe('blob:fake');
  });

  it('reports determinate download progress when the response length is known', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      headers: {
        get: (name: string) => name === 'content-type' ? 'image/png' : '6',
      },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.enqueue(new Uint8Array([4, 5, 6]));
          controller.close();
        },
      }),
    })));
    const progress: number[] = [];

    expect(await loadImageUrl('progress-entry', 0, (loaded, total) => {
      progress.push(Math.round((loaded / total) * 100));
    })).toBe('blob:fake');
    expect(progress).toEqual([50, 100]);
  });

  it('returns null when the hub has no cached image', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 404,
      headers: { get: () => 'application/json' },
      json: async () => ({}),
    })));
    expect(await loadImageUrl('missing', 0)).toBeNull();
  });

  it('rejects an undecodable cloud blob instead of returning it', async () => {
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) { queueMicrotask(() => this.onerror?.()); }
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      status: 200,
      headers: { get: () => 'image/png' },
      blob: async () => new Blob(['truncated'], { type: 'image/png' }),
    })));
    expect(await loadImageUrl('bad-cloud-entry', 0)).toBeNull();
  });

  it('replaces an undecodable IndexedDB blob with the valid hub copy', async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('ai-proxy-hub', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('image-blobs');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('image-blobs', 'readwrite');
      tx.objectStore('image-blobs').put(new Blob(['corrupt'], { type: 'image/png' }), 'trusted-lan:stale-entry:0');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    let failedOnce = false;
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 64;
      naturalHeight = 64;
      set src(_value: string) {
        if (!failedOnce) {
          failedOnce = true;
          queueMicrotask(() => this.onerror?.());
        } else {
          queueMicrotask(() => this.onload?.());
        }
      }
    });
    const fetchMock = vi.fn(async () => ({
      status: 200,
      headers: { get: () => 'image/png' },
      blob: async () => new Blob(['valid'], { type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await loadImageUrl('stale-entry', 0)).toBe('blob:fake');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(failedOnce).toBe(true);
  });

  it('keeps image reads started during history reconciliation', async () => {
    beginImageHistoryReconciliation();
    let resolveFetch!: (response: {
      status: number;
      headers: { get: () => string };
      blob: () => Promise<Blob>;
    }) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; })));

    const imageLoad = loadImageUrl('reconciliation-entry', 0);
    await vi.waitFor(() => expect(resolveFetch).toBeTypeOf('function'));
    replaceLocalImageCache([entry('reconciliation-entry')]);
    resolveFetch({
      status: 200,
      headers: { get: () => 'image/png' },
      blob: async () => new Blob(['image'], { type: 'image/png' }),
    });

    expect(await imageLoad).toBe('blob:fake');
  });
});

describe('authoritative image cache operations', () => {
  it('does not push a browser-only cache entry during normalization', () => {
    replaceLocalImageCache([entry('local')]);
    expect(listHistory().map((item) => item.id)).toEqual(['local']);
    expect(normalizeHistoryEntries([entry('local')])).toHaveLength(1);
  });

  it('keeps the cache when a server delete fails', async () => {
    replaceLocalImageCache([entry('keep')]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 503, headers: { get: () => 'application/json' }, json: async () => ({}) })));
    await expect(deleteEntry('keep')).rejects.toThrow('Unable to delete image history entry');
    expect(listHistory().map((item) => item.id)).toEqual(['keep']);
  });

  it('deletes only the selected entry after server success', async () => {
    replaceLocalImageCache([entry('clear')]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, headers: { get: () => 'application/json' }, json: async () => ({ cleared: true }) })));
    await deleteEntry('clear');
    expect(listHistory()).toEqual([]);
  });

  it('keeps the cache when a server entry delete fails', async () => {
    replaceLocalImageCache([entry('keep-clear')]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 503, headers: { get: () => 'application/json' }, json: async () => ({}) })));
    await expect(deleteEntry('keep-clear')).rejects.toThrow('Unable to delete image history entry');
    expect(listHistory().map((item) => item.id)).toEqual(['keep-clear']);
  });
});
