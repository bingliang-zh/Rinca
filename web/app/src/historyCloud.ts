/**
 * Cloud transport for client-history sync (spec 47).
 *
 * The hub DB is the source of truth; browser localStorage/IndexedDB are
 * caches:
 * - chat: GET the whole session array; PUT is a full-array replace
 *   (last-write-wins). Every local write schedules a debounced push, with a
 *   keepalive best-effort flush on pagehide.
 * - image: the metadata index and per-image raw byte reads; image writes are
 *   committed by the image request route before a successful response.
 *
 * Auth rides the stored API key (loadToken). In trusted-LAN mode the token
 * may be empty; then requests go out without an Authorization header and
 * the server attributes them to its shared sentinel key.
 */
import { API_BASE, loadToken } from './api';

export type CloudResult = 'ok' | 'auth' | 'error' | 'cancelled';

function authHeaders(token = loadToken()): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function request(
  path: string,
  init: RequestInit = {},
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  token = loadToken(),
): Promise<{ status: number; json?: any; blob?: Blob }> {
  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}${path}`, {
      cache: 'no-store',
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...authHeaders(token) },
    });
  } catch {
    return { status: 0 };
  }
  const ct = resp.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    let json: any;
    try { json = await resp.json(); } catch { json = undefined; }
    return { status: resp.status, json };
  }
  const contentLength = Number(resp.headers.get('content-length'));
  if (onProgress && Number.isFinite(contentLength) && contentLength > 0 && resp.body) {
    const reader = resp.body.getReader();
    const chunks: ArrayBuffer[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = new Uint8Array(value.byteLength);
      chunk.set(value);
      chunks.push(chunk.buffer);
      loaded += value.byteLength;
      onProgress(Math.min(loaded, contentLength), contentLength);
    }
    return {
      status: resp.status,
      blob: new Blob(chunks, { type: ct }),
    };
  }
  return { status: resp.status, blob: await resp.blob() };
}

function resultOf(status: number): CloudResult {
  if (status === 401 || status === 403) return 'auth';
  if (status >= 200 && status < 300) return 'ok';
  return 'error';
}

// ─── Chat ────────────────────────────────────────────────────────────────

export interface CloudHistoryEnvelope { entries: unknown[] | null; }

/** null when the server is unreachable (offline). */
export async function chatCloudGet(): Promise<(CloudHistoryEnvelope & { result: CloudResult }) | null> {
  const { status, json } = await request('/api/chat/history');
  if (status === 0) return null;
  return { result: resultOf(status), entries: Array.isArray(json?.entries) ? json.entries : null };
}

export async function chatCloudPut(entries: unknown[], signal?: AbortSignal, token = loadToken()): Promise<CloudResult> {
  const { status } = await request('/api/chat/history', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries }),
    ...(signal ? { signal } : {}),
  }, undefined, token);
  if (signal?.aborted) return 'cancelled'; // aborted in flight: result ignored
  return resultOf(status);
}

/**
 * Debounced full-array push. One pending timer carries the latest snapshot;
 * an auth failure (401/403) latches further pushes off for the page's life —
 * the app-level token probe owns the re-login flow.
 */
const PUSH_DELAY_MS = 750;
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let pendingEntries: unknown[] | null = null;
let pendingToken: string | null = null;
let pushLatched = false;
// Monotonic epoch + a single FIFO queue for chat PUTs (spec 47,
// "Push Ordering and Boot Barrier"). A stale request is allowed to settle,
// but it cannot change the auth latch or be reported as the successful push.
let pushEpoch = 0;

interface ChatPutTask {
  token: string | null;
  entries: unknown[];
  epoch: number;
  stale: boolean;
  resolve: (result: CloudResult) => void;
}

const chatPutQueue: ChatPutTask[] = [];
let activeChatPut: ChatPutTask | null = null;

function pumpChatPutQueue(): void {
  if (activeChatPut) return;
  const task = chatPutQueue.shift();
  if (!task) return;
  activeChatPut = task;
  void (async () => {
    let result: CloudResult;
    try {
      // Do not abort an already sent PUT: waiting for it to settle preserves
      // the hub's receive order and avoids a newer write overtaking it.
      result = await chatCloudPut(task.entries, undefined, task.token);
    } catch {
      result = 'error';
    }
    if (activeChatPut === task) activeChatPut = null;
    if (!task.stale && result === 'auth' && task.epoch === pushEpoch && task.token === loadToken()) {
      pushLatched = true;
    }
    task.resolve(task.stale ? 'cancelled' : result);
    pumpChatPutQueue();
  })();
}

/** Enqueue a chat PUT, preserving order with every other client-side PUT. */
export function enqueueChatHistoryPut(entries: unknown[], token = loadToken()): Promise<CloudResult> {
  const epoch = ++pushEpoch;
  const result = new Promise<CloudResult>((resolve) => {
    chatPutQueue.push({ entries, token, epoch, stale: false, resolve });
  });
  pumpChatPutQueue();
  return result;
}

export function scheduleChatHistoryPush(entries: unknown[]): void {
  const token = loadToken();
  if (pendingEntries && pendingToken !== token) void flushChatHistoryPush();
  if (pushLatched) return;
  pendingEntries = entries;
  pendingToken = token;
  if (pushTimer) return;
  pushTimer = setTimeout(() => { void flushChatHistoryPush(); }, PUSH_DELAY_MS);
}

/** Validated-key recovery (after boot sync): re-arm pushes. */
export function resetChatHistoryPush(): void {
  pushLatched = false;
}

/**
 * Drop a pending push without sending (boot sync just overwrote local) and
 * abort a push already in flight. Returns true when an in-flight PUT was
 * aborted — the hub may still apply that body, so the caller should
 * re-assert the adopted snapshot (spec 47 boot barrier).
 */
export function cancelChatHistoryPush(): boolean {
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  pendingEntries = null;
  pushEpoch += 1;
  const interrupted = activeChatPut !== null;
  if (activeChatPut) activeChatPut.stale = true;
  for (const task of chatPutQueue) {
    task.stale = true;
    task.resolve('cancelled');
  }
  chatPutQueue.length = 0;
  return interrupted;
}

export async function flushChatHistoryPush(): Promise<CloudResult | null> {
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  const entries = pendingEntries;
  pendingEntries = null;
  if (entries === null) return null;
  return enqueueChatHistoryPut(entries, pendingToken);
}

// Best-effort flush when the tab goes away (keepalive lets it outlive the page).
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (!pushTimer) return;
    pushTimer = null;
    const entries = pendingEntries;
    pendingEntries = null;
    if (entries === null) return;
    const token = pendingToken;
    void fetch(`${API_BASE}/api/chat/history`, {
      method: 'PUT',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ entries }),
    }).catch(() => undefined);
  }, { once: true });
}

// ─── Image ───────────────────────────────────────────────────────────────

/** null when the server is unreachable (offline). */
export async function imageCloudGet(): Promise<(CloudHistoryEnvelope & { result: CloudResult }) | null> {
  const { status, json } = await request('/api/image/history');
  if (status === 0) return null;
  return { result: resultOf(status), entries: Array.isArray(json?.entries) ? json.entries : null };
}

export async function imageCloudDelete(entryId: string): Promise<CloudResult> {
  const { status } = await request(`/api/image/history/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
  return resultOf(status);
}

export async function imageCloudGetBlob(
  entryId: string,
  index: number,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<{ result: CloudResult; blob?: Blob }> {
  const { status, blob } = await request(
    `/api/image/history/${encodeURIComponent(entryId)}/images/${index}`,
    {},
    onProgress,
  );
  if (status === 0) return { result: 'error' };
  return { result: resultOf(status), ...(status >= 200 && status < 300 && blob ? { blob } : {}) };
}

/** Fetch the server-generated small WebP used in Image History rows and the pager strip. */
export async function imageCloudGetThumbnail(
  entryId: string,
  index: number,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<{ result: CloudResult; blob?: Blob }> {
  const { status, blob } = await request(
    `/api/image/history/${encodeURIComponent(entryId)}/images/${index}/thumbnail`,
    {},
    onProgress,
  );
  if (status === 0) return { result: 'error' };
  return { result: resultOf(status), ...(status >= 200 && status < 300 && blob ? { blob } : {}) };
}
