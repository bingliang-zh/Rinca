/**
 * Image generation history. Unbounded — entries grow indefinitely.
 *
 * - Metadata (id, prompt, params, createdAt, image refs) lives in localStorage
 *   under HISTORY_KEY for fast read at boot.
 * - Image bytes live in IndexedDB (one blob per image) keyed by `${entryId}:${i}`
 *   to keep them out of the small localStorage quota.
 *
 * Practical limits:
 *   - localStorage: ~5MB. Metadata is small (~150 bytes/entry), so >30k entries
 *     before pressure. The UI lazy-loads thumbnails to keep DOM/memory bounded.
 *   - IndexedDB: bound by the browser quota (~60% of disk on Chrome). Writes
 *     fail silently if exceeded; user can Clear all to recover.
 *
 * If IndexedDB is unavailable (private mode, etc.) we degrade gracefully:
 * the entry still lists in history but its images can't be re-downloaded.
 *
 * Since spec 47 the hub DB is the source of truth. This module owns only
 * browser cache reads/writes; successful image requests are persisted by the
 * server before the response is returned.
 */

import {
  imageCloudDelete,
  imageCloudGetBlob,
  imageCloudGetThumbnail,
} from './historyCloud';
import { historyCacheScope } from './historyCacheScope';

const HISTORY_KEY = 'ai-proxy-hub.image.history';
const DB_NAME = 'ai-proxy-hub';
const DB_VERSION = 1;
const STORE = 'image-blobs';
const MAX_IMAGES_PER_ENTRY = 10;
let imageStorageTail: Promise<void> = Promise.resolve();
let imageCacheEpoch = 0;
const imageEntryMutationEpoch = new Map<string, number>();

export interface HistoryParams {
  size: string;
  quality: string;
  output_format: string;
  output_compression?: number;
  background?: string;
  moderation?: string;
  n: number;
  partial_images?: number;
  stream?: boolean;
  model?: string;
}

export interface HistoryEntry {
  id: string;
  prompt: string;
  params: HistoryParams;
  /** Number of images in this entry (blob keys are id:0, id:1, …). */
  imageCount: number;
  /** Format hint for download / preview (png, jpeg, or webp). */
  format: string;
  createdAt: number;
}

function normalizeImageCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value), 0), MAX_IMAGES_PER_ENTRY);
}

function normalizeString(value: unknown, fallback: string, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : fallback;
}

function normalizeImageFormat(value: unknown): string {
  return value === 'jpeg' || value === 'webp' || value === 'png' ? value : 'png';
}

function normalizeDateMs(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 0
    || value > 8_640_000_000_000_000
  ) return 0;
  return value;
}

function normalizeHistoryParams(value: unknown): HistoryParams {
  const params = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const n = typeof params.n === 'number' && Number.isInteger(params.n) && params.n >= 1 && params.n <= MAX_IMAGES_PER_ENTRY
    ? params.n
    : 1;
  const compression = typeof params.output_compression === 'number'
    && Number.isFinite(params.output_compression)
    ? Math.min(Math.max(Math.round(params.output_compression), 1), 100)
    : undefined;
  return {
    size: normalizeString(params.size, 'auto', 32) || 'auto',
    quality: normalizeString(params.quality, 'auto', 16) || 'auto',
    output_format: normalizeString(params.output_format, 'png', 16) || 'png',
    ...(compression !== undefined ? { output_compression: compression } : {}),
    ...(typeof params.background === 'string' && params.background
      ? { background: params.background.slice(0, 16) }
      : {}),
    ...(typeof params.moderation === 'string' && params.moderation
      ? { moderation: params.moderation.slice(0, 16) }
      : {}),
    n,
    ...(typeof params.partial_images === 'number' && Number.isInteger(params.partial_images) && params.partial_images >= 0
      ? { partial_images: params.partial_images }
      : {}),
    ...(typeof params.stream === 'boolean' ? { stream: params.stream } : {}),
    ...(typeof params.model === 'string' && params.model
      ? { model: params.model.slice(0, 200) }
      : {}),
  };
}

function normalizeHistoryEntry(value: unknown): HistoryEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entry = value as Record<string, unknown>;
  const id = normalizeString(entry.id, '', 64).trim();
  if (!id) return null;
  return {
    id,
    prompt: normalizeString(entry.prompt, '', 16_000),
    params: normalizeHistoryParams(entry.params),
    imageCount: normalizeImageCount(entry.imageCount),
    format: normalizeImageFormat(entry.format),
    createdAt: normalizeDateMs(entry.createdAt),
  };
}

export function normalizeHistoryEntries(value: unknown): HistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const entries: HistoryEntry[] = [];
  for (const raw of value) {
    const entry = normalizeHistoryEntry(raw);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

/** Image requests are persisted by the server; there are no browser cloud
 * mutation intents to queue or replay. These compatibility helpers make that
 * invariant explicit for callers that used the old reconciliation API. */
function enqueueImageStorageMutation<T>(mutation: () => Promise<T>): Promise<T> {
  const result = imageStorageTail.then(mutation, mutation);
  imageStorageTail = result.then(() => undefined, () => undefined);
  return result;
}

function bumpImageEntryMutationEpoch(id: string): void {
  imageEntryMutationEpoch.set(id, (imageEntryMutationEpoch.get(id) ?? 0) + 1);
}

function bumpAllImageCacheEpoch(): void {
  imageCacheEpoch += 1;
}

function imageBlobKeys(id: string, imageCount: number, scope = historyCacheScope()): string[] {
  return Array.from({ length: normalizeImageCount(imageCount) }, (_, i) => [
    `${scope}:${id}:${i}`, `${scope}:${id}:${i}:thumbnail`,
  ]).flat();
}

// ─── IndexedDB helpers ──────────────────────────────────────────────
let dbPromise: Promise<IDBDatabase> | null = null;
function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function putBlob(key: string, blob: Blob): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getBlob(key: string): Promise<Blob | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as Blob | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function deleteBlobs(keys: string[]): Promise<void> {
  if (keys.length === 0) return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    for (const k of keys) tx.objectStore(STORE).delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ─── Public API ─────────────────────────────────────────────────────
export function listHistory(scope = historyCacheScope()): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(`${HISTORY_KEY}.${scope}`);
    if (!raw) return [];
    return normalizeHistoryEntries(JSON.parse(raw));
  } catch {
    return [];
  }
}

function saveIndex(entries: HistoryEntry[], scope = historyCacheScope()): void {
  localStorage.setItem(`${HISTORY_KEY}.${scope}`, JSON.stringify(entries));
}

export async function deleteEntry(id: string): Promise<HistoryEntry[]> {
  const scope = historyCacheScope();
  const all = listHistory(scope);
  const target = all.find((e) => e.id === id);
  if (!target) return all;

  // The hub is authoritative. Do not evict the cache when the server did not
  // accept the deletion, so an offline/error result cannot look successful.
  const remote = await imageCloudDelete(id);
  if (remote !== 'ok') throw new Error(`Unable to delete image history entry (${remote}).`);

  bumpImageEntryMutationEpoch(id);
  const next = listHistory(scope).filter((e) => e.id !== id);
  try { saveIndex(next, scope); } catch { /* Cache failures cannot undo the server commit. */ }
  try {
    await enqueueImageStorageMutation(() => deleteBlobs(imageBlobKeys(id, target.imageCount, scope)));
  } catch { /* cache cleanup is best-effort after the server commit */ }
  return next;
}

/**
 * Returns an object URL for the i-th image of an entry, or null if missing.
 * Caller is responsible for revoking via URL.revokeObjectURL when done.
 *
 * Spec 47: local IndexedDB is a cache — on a miss (fresh device, cleared
 * storage) we fall back to the hub copy and backfill the local cache.
 */
async function loadCachedImageUrl(
  entryId: string,
  i: number,
  thumbnail: boolean,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<string | null> {
  const scope = historyCacheScope();
  const key = `${scope}:${entryId}:${i}${thumbnail ? ':thumbnail' : ''}`;
  const cacheEpoch = imageCacheEpoch;
  const entryEpoch = imageEntryMutationEpoch.get(entryId) ?? 0;
  let blob: Blob | null = null;
  let decoded = false;
  try {
    blob = (await getBlob(key)) ?? null;
  } catch { /* IndexedDB unavailable */ }
  // A stale/truncated local blob must not shadow the authoritative hub copy.
  // Verify decodability before returning it; on failure evict just this cache
  // entry and continue through the normal cloud-miss path.
  if (blob) {
    decoded = await canDecodeImage(blob);
  }
  if (blob && !decoded) {
    blob = null;
    try {
      await enqueueImageStorageMutation(async () => {
        if (
          scope === historyCacheScope() && cacheEpoch === imageCacheEpoch
          && entryEpoch === (imageEntryMutationEpoch.get(entryId) ?? 0)
        ) await deleteBlobs([key]);
      });
    } catch { /* cache repair is best-effort */ }
  }
  if (!blob) {
    try {
      const { result, blob: cloudBlob } = await (thumbnail
        ? imageCloudGetThumbnail(entryId, i, onProgress)
        : imageCloudGetBlob(entryId, i, onProgress));
      if (result === 'ok' && cloudBlob && await canDecodeImage(cloudBlob)) {
        blob = cloudBlob;
        decoded = true;
        try {
          const cached = await enqueueImageStorageMutation(async () => {
            // A delete/clear or a boot replacement that started after this
            // read must win over a late cloud response. The metadata check is
            // intentionally optional: callers can hydrate a fresh device
            // before its history index has been written locally.
            if (
              scope !== historyCacheScope() || cacheEpoch !== imageCacheEpoch
              || entryEpoch !== (imageEntryMutationEpoch.get(entryId) ?? 0)
            ) return false;
            await putBlob(key, blob!);
            return true;
          });
          if (!cached) return null;
        } catch { /* cache backfill only */ }
      }
    } catch { /* network down */ }
  }
  // A local read may have started before a concurrent delete, clear, or boot
  // replacement. Do not hand a stale blob to the UI after that newer intent
  // has won.
  if (
    scope !== historyCacheScope() || cacheEpoch !== imageCacheEpoch
    || entryEpoch !== (imageEntryMutationEpoch.get(entryId) ?? 0)
  ) return null;
  if (!blob) return null;
  if (!decoded && !(await canDecodeImage(blob))) return null;
  // Decode is asynchronous; a delete or clear may have won while validation
  // was in flight. Recheck immediately before handing ownership to the caller.
  if (
    scope !== historyCacheScope() || cacheEpoch !== imageCacheEpoch
    || entryEpoch !== (imageEntryMutationEpoch.get(entryId) ?? 0)
  ) return null;
  try {
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

/** Decoded full original; the caller owns and revokes the returned URL. */
export function loadImageUrl(
  entryId: string,
  i: number,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<string | null> {
  return loadCachedImageUrl(entryId, i, false, onProgress);
}

/** Decoded 256px server preview, cached separately from the original. */
export function loadThumbnailUrl(
  entryId: string,
  i: number,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<string | null> {
  return loadCachedImageUrl(entryId, i, true, onProgress);
}

function canDecodeImage(blob: Blob): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image.naturalWidth > 0 && image.naturalHeight > 0);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(false);
      };
      image.src = url;
    } catch {
      resolve(false);
    }
  });
}

// ─── Boot-sync helpers (spec 47) ─────────────────────────────────────
/**
 * Overwrite the local metadata index with the hub's entries, without
 * triggering any cloud write (boot backfill).
 */
export function replaceLocalImageCache(entries: HistoryEntry[]): void {
  try {
    saveIndex(normalizeHistoryEntries(entries));
  } catch (err) {
    console.warn('[history] image cache write failed:', err);
  }
}

/** Remove local blobs for entries the hub no longer knows about. */
export async function purgeLocalBlobs(entries: { id: string; imageCount: number }[]): Promise<void> {
  const keys = entries.flatMap((e) =>
    imageBlobKeys(e.id, e.imageCount));
  if (keys.length === 0) return;
  bumpAllImageCacheEpoch();
  try {
    await enqueueImageStorageMutation(() => deleteBlobs(keys));
  } catch { /* best effort */ }
}

/** Invalidate image reads that are racing a boot GET/reconciliation. */
export function beginImageHistoryReconciliation(): void {
  bumpAllImageCacheEpoch();
}
