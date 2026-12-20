import { API_BASE } from './api';
import { historyCacheScope } from './historyCacheScope';

export interface TtsHistoryEntry {
  id: string;
  createdAt: number;
  engine: 'foundry' | 'azure-speech' | 'breeze';
  model: string;
  input: string;
  voice: string;
  outputFormat: string;
  contentType: string;
  audioBytes: number;
  parameters: Record<string, string | number>;
}

function headers(token: string): HeadersInit {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function errorMessage(response: Response, fallback: string): Promise<string> {
  const text = await response.text();
  try {
    const data = JSON.parse(text) as { message?: unknown; error?: unknown };
    if (typeof data.message === 'string' && data.message.trim()) return data.message;
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
  } catch {
    // Keep the user-facing error bounded to a readable fallback.
  }
  return fallback;
}

function isEntry(value: unknown): value is TtsHistoryEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === 'string'
    && entry.id.length > 0 && entry.id.length <= 200
    && typeof entry.createdAt === 'number' && Number.isSafeInteger(entry.createdAt) && entry.createdAt >= 0 && entry.createdAt <= 8_640_000_000_000_000
    && (entry.engine === 'foundry' || entry.engine === 'azure-speech' || entry.engine === 'breeze')
    && typeof entry.model === 'string' && entry.model.length <= 200
    && typeof entry.input === 'string' && entry.input.length <= 5000
    && typeof entry.voice === 'string' && entry.voice.length <= 120
    && typeof entry.outputFormat === 'string' && Object.hasOwn(FORMAT_MIMES, entry.outputFormat)
    && (entry.engine !== 'breeze' || entry.outputFormat === 'pcm')
    && (entry.engine !== 'azure-speech' || ['mp3', 'wav', 'pcm'].includes(entry.outputFormat))
    && typeof entry.contentType === 'string' && FORMAT_MIMES[entry.outputFormat].includes(entry.contentType)
    && typeof entry.audioBytes === 'number' && Number.isSafeInteger(entry.audioBytes) && entry.audioBytes > 0 && entry.audioBytes <= 64 * 1024 * 1024
    && !!entry.parameters
    && typeof entry.parameters === 'object'
    && !Array.isArray(entry.parameters)
    && Object.entries(entry.parameters).every(([key, value]) => key.length <= 100 && (typeof value === 'string' ? value.length <= 1500 : typeof value === 'number' && Number.isFinite(value)));
}

const FORMAT_MIMES: Record<string, string[]> = {
  mp3: ['audio/mpeg'], wav: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  opus: ['audio/opus', 'audio/ogg'], aac: ['audio/aac', 'audio/aacp'], flac: ['audio/flac', 'audio/x-flac'], pcm: ['audio/pcm', 'audio/l16'],
};

let dbPromise: Promise<IDBDatabase> | undefined;
const snapshots = new Map<string, TtsHistoryEntry[]>();
const epochs = new Map<string, number>();
let storageTail: Promise<unknown> = Promise.resolve();

function serial<T>(action: () => Promise<T>): Promise<T> {
  const result = storageTail.then(action, action);
  storageTail = result.catch(() => undefined);
  return result;
}

async function cacheRequest<T>(store: 'metadata' | 'audio', mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('ai-proxy-hub.tts-cache', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('metadata');
      request.result.createObjectStore('audio');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { dbPromise = undefined; reject(request.error); };
  });
  const db = await dbPromise;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export async function getCachedTtsHistory(token: string): Promise<TtsHistoryEntry[]> {
  const scope = historyCacheScope(token);
  if (snapshots.has(scope)) return snapshots.get(scope)!;
  try {
    const entries: unknown = await cacheRequest('metadata', 'readonly', (store) => store.get(scope));
    if (Array.isArray(entries)) snapshots.set(scope, entries.filter(isEntry));
  } catch { /* The in-memory snapshot still works when IndexedDB is unavailable. */ }
  return snapshots.get(scope) ?? [];
}

function audioKey(scope: string, id: string): string { return JSON.stringify([scope, id]); }
function epoch(scope: string): number { return epochs.get(scope) ?? 0; }

async function writeSnapshot(scope: string, entries: TtsHistoryEntry[]): Promise<void> {
  snapshots.set(scope, entries.sort((a, b) => b.createdAt - a.createdAt));
  try { await cacheRequest('metadata', 'readwrite', (store) => store.put(entries, scope)); } catch { /* Best-effort cache. */ }
}

function validAudio(blob: Blob, entry?: TtsHistoryEntry): boolean {
  if (!blob || typeof blob.size !== 'number' || blob.size <= 0 || blob.size > 64 * 1024 * 1024) return false;
  const mime = blob.type.split(';')[0].toLowerCase();
  if (!Object.values(FORMAT_MIMES).some((mimes) => mimes.includes(mime))) return false;
  return !entry || (blob.size === entry.audioBytes && mime === entry.contentType.split(';')[0].toLowerCase());
}

export async function listTtsHistory(token: string, onCached?: (entries: TtsHistoryEntry[]) => void): Promise<TtsHistoryEntry[]> {
  const scope = historyCacheScope(token);
  const started = epoch(scope);
  const cached = await getCachedTtsHistory(token);
  onCached?.(cached);
  try {
  const response = await fetch(`${API_BASE}/api/tts/history`, {
    headers: headers(token),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorMessage(response, 'Unable to load TTS history.'));
  const body = await response.json() as { entries?: unknown };
  if (!Array.isArray(body.entries)) throw new Error('Invalid TTS history response.');
  const entries = body.entries.filter(isEntry).sort((a, b) => b.createdAt - a.createdAt);
  return await serial(async () => {
    if (started !== epoch(scope)) return snapshots.get(scope) ?? [];
    epochs.set(scope, started + 1);
    const ids = new Set(entries.map((entry) => entry.id));
    // Enumerate audio keys as well: generated bytes may precede their metadata.
    try {
      const keys = await cacheRequest('audio', 'readonly', (store) => store.getAllKeys());
      for (const key of keys) {
        if (typeof key !== 'string') continue;
        const [owner, id] = JSON.parse(key) as string[];
        if (owner === scope && !ids.has(id)) await cacheRequest('audio', 'readwrite', (store) => store.delete(key));
      }
    } catch { /* Best-effort orphan cleanup. */ }
    await writeSnapshot(scope, entries);
    return entries;
  });
  } catch (error) {
    if (snapshots.has(scope)) return snapshots.get(scope) ?? cached;
    throw error;
  }
}

export async function getTtsHistoryEntry(token: string, entryId: string): Promise<TtsHistoryEntry> {
  const response = await fetch(`${API_BASE}/api/tts/history/${encodeURIComponent(entryId)}`, {
    headers: headers(token),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorMessage(response, 'Unable to load TTS history entry.'));
  const body: unknown = await response.json();
  if (!isEntry(body)) throw new Error('Invalid TTS history response.');
  return body;
}

export async function getTtsHistoryAudio(token: string, entryId: string, signal?: AbortSignal): Promise<Blob> {
  signal?.throwIfAborted();
  const scope = historyCacheScope(token);
  const started = epoch(scope);
  const key = audioKey(scope, entryId);
  const entry = (await getCachedTtsHistory(token)).find((item) => item.id === entryId);
  try {
    const blob = await cacheRequest('audio', 'readonly', (store) => store.get(key));
    if (validAudio(blob, entry) && started === epoch(scope)) {
      signal?.throwIfAborted();
      return blob;
    }
    await serial(() => cacheRequest('audio', 'readwrite', (store) => store.delete(key)));
  } catch { /* Network fallback when cache storage is unavailable. */ }
  const response = await fetch(`${API_BASE}/api/tts/history/${encodeURIComponent(entryId)}/audio`, {
    headers: headers(token),
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error(await errorMessage(response, 'Unable to load this audio.'));
  const blob = await response.blob();
  signal?.throwIfAborted();
  if (!validAudio(blob, entry)) throw new Error('Invalid TTS audio response.');
  await serial(async () => {
    if (started !== epoch(scope)) throw new Error('TTS history changed during the audio read.');
    try { await cacheRequest('audio', 'readwrite', (store) => store.put(blob, key)); } catch { /* Best-effort cache. */ }
  });
  return blob;
}

/** Cache generation bytes immediately; metadata is a separate small read. */
export async function cacheTtsGeneration(token: string, id: string | null, blob: Blob): Promise<void> {
  if (!id || !validAudio(blob)) return;
  const scope = historyCacheScope(token);
  const started = epoch(scope) + 1;
  // Invalidate snapshots requested before these newly generated bytes existed.
  epochs.set(scope, started);
  try {
    await serial(async () => {
      if (started !== epoch(scope)) return;
      try { await cacheRequest('audio', 'readwrite', (store) => store.put(blob, audioKey(scope, id))); } catch { /* Best-effort cache. */ }
    });
    const entry = await getTtsHistoryEntry(token, id);
    if (!validAudio(blob, entry)) return;
    await serial(async () => {
      if (started !== epoch(scope)) return;
      const current = await getCachedTtsHistory(token);
      await writeSnapshot(scope, [entry, ...current.filter((item) => item.id !== id)]);
    });
  } catch { /* A cache failure must never fail synthesis. */ }
}

export async function deleteTtsHistoryEntry(token: string, entryId: string): Promise<void> {
  const response = await fetch(`${API_BASE}/api/tts/history/${encodeURIComponent(entryId)}`, {
    method: 'DELETE',
    headers: headers(token),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(await errorMessage(response, 'Unable to delete TTS history entry.'));
  const scope = historyCacheScope(token);
  epochs.set(scope, epoch(scope) + 1);
  await serial(async () => {
    const current = await getCachedTtsHistory(token);
    await writeSnapshot(scope, current.filter((entry) => entry.id !== entryId));
    try { await cacheRequest('audio', 'readwrite', (store) => store.delete(audioKey(scope, entryId))); } catch { /* Best-effort cleanup. */ }
  });
}
