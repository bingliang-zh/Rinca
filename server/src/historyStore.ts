/**
 * Cloud storage for per-key client histories (chat sessions and image
 * generations). hub.db is the source of truth; the browser
 * localStorage/IndexedDB are caches only (spec 47).
 *
 * Storage shape:
 * - chat: one `client_history` row per key holding the whole session array
 *   as JSON; writes are last-write-wins full-array replaces.
 * - image: one `client_history` metadata-index row per key plus one
 *   `client_history_image` BLOB row per stored image.
 *
 * Both tables intentionally carry no FOREIGN KEY on api_key_id: in
 * trusted-LAN mode requests are attributed to the synthetic
 * `__ai_proxy_hub_trusted_lan__` key, which does not exist in api_keys.
 * `deleteKey` performs the corresponding explicit cleanup.
 */
import { getDb } from './db';
import { isSafePublicSourceUrl } from './sourceUrl';

export type HistoryKind = 'chat' | 'image';

// ─── Normalization limits (mirrors the web/app validators) ──────────────
export const MAX_CHAT_ENTRIES = 5000;
const MAX_TURNS = 20000;
const MAX_CONTENT_CHARS = 1_000_000;
const MAX_SYSTEM_CHARS = 20_000;
const MAX_TITLE_CHARS = 200;
const MAX_MODEL_CHARS = 200;
const MAX_SOURCES = 50;
const MAX_SOURCE_FIELD = 2048;
const MAX_CHECKPOINT_SUMMARY = 20_000;
const MAX_B64_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_HISTORY_IMAGES = 10;

export interface StoredChatSource { id: string; title: string; url: string; }
/** Response metrics for an assistant turn (TTFT / decode rate / tokens).
 *  Mirrors the web/app ChatResponseMetadata shape. */
export interface StoredChatTurnMetadata {
  ttftMs: number | null;
  durationMs: number;
  outputTokens: number | null;
  outputChars: number;
  decodeTokensPerSecond: number | null;
  decodeCharsPerSecond: number | null;
}
export interface StoredChatTurn {
  role: 'user' | 'assistant';
  content: string;
  sources?: StoredChatSource[];
  metadata?: StoredChatTurnMetadata;
  attachments?: StoredChatAttachment[];
  error?: string;
}
export interface StoredChatAttachment { id: string; name: string; mediaType: string; dataUrl: string; }
export interface StoredChatFailedAttempt {
  id: string; afterTurn: number; turns: StoredChatTurn[]; createdAt: number;
  failure: { code: string; message: string; retryable: boolean };
}
export interface StoredChatCheckpoint { version: 1; summary: string; covered_history_messages: number; }
export interface StoredChatEntry {
  id: string;
  title: string;
  model: string;
  system?: string;
  mode: 'default' | 'custom';
  reasoningEffort: string;
  checkpoint?: StoredChatCheckpoint;
  turns: StoredChatTurn[];
  failedAttempts?: StoredChatFailedAttempt[];
  retryAttemptId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredImageParams {
  size: string;
  quality: string;
  output_format: string;
  output_compression?: number;
  background?: string;
  moderation?: string;
  n: number;
  model?: string;
}
export interface StoredImageEntry {
  id: string;
  prompt: string;
  params: StoredImageParams;
  imageCount: number;
  format: string;
  createdAt: number;
}

function str(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.length > max ? value.slice(0, max) : value;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Validate stored turn metrics (mirrors web/app chatHistory.ts). */
function normalizeMetadata(raw: unknown): StoredChatTurnMetadata | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const keys = ['ttftMs', 'durationMs', 'outputTokens', 'outputChars', 'decodeTokensPerSecond', 'decodeCharsPerSecond'];
  if (!keys.some((key) => key in value)) return null;
  return {
    ttftMs: numOrNull(value.ttftMs),
    durationMs: num(value.durationMs),
    outputTokens: numOrNull(value.outputTokens),
    outputChars: num(value.outputChars),
    decodeTokensPerSecond: numOrNull(value.decodeTokensPerSecond),
    decodeCharsPerSecond: numOrNull(value.decodeCharsPerSecond),
  };
}

/** Normalize one source reference; safe public URLs only (matches web/app). */
function normalizeSource(raw: unknown): StoredChatSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const url = str(value.url, MAX_SOURCE_FIELD).trim();
    if (!url || !isSafePublicSourceUrl(url)) return null;
  return {
    id: str(value.id, MAX_SOURCE_FIELD),
    title: str(value.title, MAX_SOURCE_FIELD),
    url,
  };
}

function normalizeTurns(rawTurns: unknown): StoredChatTurn[] {
  if (!Array.isArray(rawTurns)) return [];
  const out: StoredChatTurn[] = [];
  for (const raw of rawTurns.slice(0, MAX_TURNS)) {
    if (!raw || typeof raw !== 'object') continue;
    const turn = raw as Record<string, unknown>;
    const role = turn.role === 'assistant' ? 'assistant' : turn.role === 'user' ? 'user' : null;
    if (!role) continue;
    const content = str(turn.content, MAX_CONTENT_CHARS);
    const normalized: StoredChatTurn = { role, content };
    if (role === 'assistant' && typeof turn.error === 'string') normalized.error = str(turn.error, 4096);
    const attachments = normalizeAttachments(turn.attachments);
    if (attachments.length) normalized.attachments = attachments;
    if (role === 'assistant') {
      const metadata = normalizeMetadata(turn.metadata);
      if (metadata) normalized.metadata = metadata;
      if (Array.isArray(turn.sources) && turn.sources.length > 0) {
        const seen = new Set<string>();
        const sources: StoredChatSource[] = [];
        for (const source of turn.sources) {
          const normalizedSource = normalizeSource(source);
          if (!normalizedSource || seen.has(normalizedSource.url)) continue;
          seen.add(normalizedSource.url);
          sources.push(normalizedSource);
          if (sources.length >= MAX_SOURCES) break;
        }
        if (sources.length > 0) normalized.sources = sources;
      }
    }
    out.push(normalized);
  }
  return out;
}

/** Raster-only inline attachments; keep the browser validator in sync. */
function normalizeAttachments(raw: unknown): StoredChatAttachment[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 20).flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    if (typeof item.id !== 'string' || typeof item.name !== 'string'
      || typeof item.mediaType !== 'string' || typeof item.dataUrl !== 'string') return [];
    const prefix = `data:${item.mediaType};base64,`;
    if (!/^image\/(?:png|jpeg|gif|webp)$/.test(item.mediaType) || !item.dataUrl.startsWith(prefix)) return [];
    const base64 = item.dataUrl.slice(prefix.length);
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    if (!base64 || base64.length % 4 || base64.length * 3 / 4 - padding > 10 * 1024 * 1024
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return [];
    return [{ id: str(item.id, 128), name: str(item.name, 512),
      mediaType: item.mediaType, dataUrl: item.dataUrl }];
  });
}

function normalizeFailedAttempts(raw: unknown, turnCount: number): StoredChatFailedAttempt[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0, MAX_TURNS).flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const id = str(item.id, 128);
    const failure = item.failure as Record<string, unknown> | undefined;
    if (!id || seen.has(id) || !failure || typeof failure.code !== 'string'
      || typeof failure.message !== 'string') return [];
    const turns = normalizeTurns(item.turns);
    if (!turns.some(turn => turn.role === 'user')) return [];
    seen.add(id);
    return [{ id, afterTurn: Math.min(num(item.afterTurn), turnCount), turns,
      createdAt: num(item.createdAt), failure: { code: str(failure.code, 128),
        message: str(failure.message, 4096), retryable: failure.retryable === true } }];
  });
}

function normalizeCheckpoint(raw: unknown): StoredChatCheckpoint | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const summary = str(value.summary, MAX_CHECKPOINT_SUMMARY);
  const covered = num(value.covered_history_messages, -1);
  if (value.version !== 1 || summary.length === 0 || covered < 0) return undefined;
  return { version: 1, summary, covered_history_messages: covered };
}

/**
 * Validate one raw chat entry. Returns null when the entry has no usable
 * identity (missing/invalid id) — the caller drops it and counts it.
 */
export function normalizeChatEntry(raw: unknown): StoredChatEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = str(value.id, 128).trim();
  if (!id) return null;
  const mode = value.mode === 'default' ? 'default' : 'custom';
  const checkpoint = normalizeCheckpoint(value.checkpoint);
  const turns = normalizeTurns(value.turns);
  const failedAttempts = normalizeFailedAttempts(value.failedAttempts, turns.length);
  const retryAttemptId = failedAttempts.some(attempt => attempt.id === value.retryAttemptId
    && attempt.afterTurn === turns.length) ? value.retryAttemptId as string : undefined;
  return {
    id,
    title: str(value.title, MAX_TITLE_CHARS, '(empty)') || '(empty)',
    model: str(value.model, MAX_MODEL_CHARS),
    ...(typeof value.system === 'string' && value.system.length > 0 ? { system: str(value.system, MAX_SYSTEM_CHARS) } : {}),
    mode,
    reasoningEffort: str(value.reasoningEffort, 32, 'off') || 'off',
    ...(checkpoint !== undefined ? { checkpoint } : {}),
    turns,
    ...(failedAttempts.length ? { failedAttempts } : {}),
    ...(retryAttemptId ? { retryAttemptId } : {}),
    createdAt: num(value.createdAt),
    updatedAt: num(value.updatedAt),
  };
}

/**
 * Normalize a whole chat array. Returns { entries, dropped } where dropped
 * counts malformed entries removed. The input order is preserved.
 */
export function normalizeChatEntries(raw: unknown): { entries: StoredChatEntry[]; dropped: number } {
  if (!Array.isArray(raw)) return { entries: [], dropped: 0 };
  const entries: StoredChatEntry[] = [];
  let dropped = 0;
  for (const item of raw.slice(0, MAX_CHAT_ENTRIES)) {
    const entry = normalizeChatEntry(item);
    if (entry) entries.push(entry);
    else dropped += 1;
  }
  return { entries, dropped };
}

/** Normalize one raw image metadata entry; null when the id is unusable. */
export function normalizeImageEntry(raw: unknown): StoredImageEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = str(value.id, 64).trim();
  if (!id) return null;
  const params = (value.params && typeof value.params === 'object' ? value.params : {}) as Record<string, unknown>;
  const n = typeof params.n === 'number' && Number.isInteger(params.n) && params.n >= 1 && params.n <= MAX_IMAGE_HISTORY_IMAGES
    ? params.n : 1;
  const compression = typeof params.output_compression === 'number' && Number.isFinite(params.output_compression)
    ? Math.min(Math.max(Math.round(params.output_compression), 1), 100) : undefined;
  return {
    id,
    prompt: str(value.prompt, 16_000),
    params: {
      size: str(params.size, 32, 'auto') || 'auto',
      quality: str(params.quality, 16, 'auto') || 'auto',
      output_format: str(params.output_format, 16, 'png') || 'png',
      ...(compression !== undefined ? { output_compression: compression } : {}),
      ...(str(params.background, 16) ? { background: str(params.background, 16) } : {}),
      ...(str(params.moderation, 16) ? { moderation: str(params.moderation, 16) } : {}),
      n,
      ...(str(params.model, 200) ? { model: str(params.model, 200) } : {}),
    },
    imageCount: Math.min(Math.max(num(value.imageCount), 0), MAX_IMAGE_HISTORY_IMAGES),
    format: str(value.format, 16, 'png') || 'png',
    createdAt: num(value.createdAt),
  };
}

// ─── Image blob integrity + quota (spec 47) ──────────────────────────────

export const DEFAULT_IMAGE_HISTORY_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEFAULT_IMAGE_HISTORY_MAX_BLOBS = 1000;

/**
 * A blob write targeting metadata that does not declare the slot. Thrown
 * before any database mutation (no orphan blob row, no partial index).
 */
export class ImageHistoryIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageHistoryIntegrityError';
  }
}

interface ImageQuotaState { totalBytes: number; maxBlobs: number; }

/**
 * A blob write that would exceed the per-key image quota. `used` is the
 * pre-write usage, `limits` the active limits (spec 47 error shape).
 */
export class ImageHistoryQuotaError extends Error {
  readonly used: ImageQuotaState;
  readonly limits: ImageQuotaState;
  constructor(used: ImageQuotaState, limits: ImageQuotaState) {
    super('Image history quota exceeded.');
    this.name = 'ImageHistoryQuotaError';
    this.used = used;
    this.limits = limits;
  }
}

/** Fixed per-key image quota limits. */
export function imageHistoryLimits(): ImageQuotaState {
  return {
    totalBytes: DEFAULT_IMAGE_HISTORY_TOTAL_BYTES,
    maxBlobs: DEFAULT_IMAGE_HISTORY_MAX_BLOBS,
  };
}

export function imageQuotaUsage(apiKeyId: string): ImageQuotaState {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS maxBlobs, COALESCE(SUM(LENGTH(data)), 0) AS totalBytes
     FROM client_history_image WHERE api_key_id = ?`,
  ).get(apiKeyId) as { maxBlobs: number; totalBytes: number };
  return { totalBytes: row.totalBytes, maxBlobs: row.maxBlobs };
}

// ─── DB access ────────────────────────────────────────────────────────────

function readData(apiKeyId: string, kind: HistoryKind): { data: string; updatedAt: number } | null {
  const row = getDb().prepare(
    `SELECT data, updated_at FROM client_history WHERE api_key_id = ? AND kind = ?`,
  ).get(apiKeyId, kind) as { data: string; updated_at: number } | undefined;
  return row ? { data: row.data, updatedAt: row.updated_at } : null;
}

function writeData(apiKeyId: string, kind: HistoryKind, data: unknown): number {
  const updatedAt = Date.now();
  getDb().prepare(
    `INSERT INTO client_history (api_key_id, kind, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(api_key_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  ).run(apiKeyId, kind, JSON.stringify(data), updatedAt);
  return updatedAt;
}

function readIndex<T>(apiKeyId: string, kind: HistoryKind): T[] {
  const row = readData(apiKeyId, kind);
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.data);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function getChatHistory(apiKeyId: string): { entries: StoredChatEntry[]; updatedAt: number | null } {
  const row = readData(apiKeyId, 'chat');
  if (!row) return { entries: [], updatedAt: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.data);
  } catch (err) {
    // A corrupt stored payload (e.g. truncated write) must not turn a GET
    // into an uncaught 500 (spec 47): degrade to the no-row
    // representation. The next chat PUT (or boot seed) overwrites the
    // row. Log non-sensitive diagnostics only — never message content.
    console.warn(
      `[history] chat GET: corrupt stored JSON for key ${apiKeyId.slice(0, 8)} ` +
      `(${Buffer.byteLength(row.data, 'utf8')} bytes; ${(err as Error).message}); serving empty history`,
    );
    return { entries: [], updatedAt: null };
  }
  const { entries } = normalizeChatEntries(parsed);
  return { entries, updatedAt: row.updatedAt };
}

/** Last-write-wins full replace of the chat history. */
export function putChatHistory(apiKeyId: string, entries: StoredChatEntry[]): number {
  return writeData(apiKeyId, 'chat', entries);
}

export function getImageHistory(apiKeyId: string): { entries: StoredImageEntry[]; updatedAt: number | null } {
  const row = readData(apiKeyId, 'image');
  if (!row) return { entries: [], updatedAt: null };
  const entries = readIndex<StoredImageEntry>(apiKeyId, 'image')
    .map((e) => normalizeImageEntry(e))
    .filter((e): e is StoredImageEntry => e !== null);
  return { entries, updatedAt: row.updatedAt };
}

/** Upsert one image entry (newest first; an existing id is re-prepended). */
export function upsertImageEntry(apiKeyId: string, entry: StoredImageEntry): number {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readIndex<StoredImageEntry>(apiKeyId, 'image')
      .map((e) => normalizeImageEntry(e))
      .filter((e): e is StoredImageEntry => e !== null);
    const previous = current.find((e) => e.id === entry.id);
    const next = current.filter((e) => e.id !== entry.id);

    const updatedAt = writeData(apiKeyId, 'image', [entry, ...next]);

    // Metadata is the declaration of which blob slots exist. Clean up any
    // rows made unreachable by this replacement while the index update is
    // still atomic. This also heals legacy orphan rows when the old metadata
    // row was missing/corrupt (or simply did not declare this entry).
    if (previous) {
      db.prepare(
        `DELETE FROM client_history_image
         WHERE api_key_id = ? AND entry_id = ? AND image_index >= ?`,
      ).run(apiKeyId, entry.id, entry.imageCount);
    } else {
      db.prepare(`DELETE FROM client_history_image WHERE api_key_id = ? AND entry_id = ?`)
        .run(apiKeyId, entry.id);
    }

    db.exec('COMMIT');
    return updatedAt;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export interface ImageHistoryBlob {
  mime: string;
  data: Buffer;
}

/**
 * Persist a complete image result as one unit. The metadata row and every
 * image blob are committed together so a successful image response can never
 * be missing history rows. This is intentionally separate from the legacy
 * metadata/blob HTTP endpoints, which remain useful for cache compatibility.
 */
export function saveImageHistoryEntry(
  apiKeyId: string,
  entry: StoredImageEntry,
  blobs: ImageHistoryBlob[],
): number {
  const normalized = normalizeImageEntry(entry);
  if (!normalized || normalized.id !== entry.id) {
    throw new ImageHistoryIntegrityError('Invalid image history entry.');
  }
  if (
    normalized.imageCount < 1
    || normalized.imageCount > MAX_IMAGE_HISTORY_IMAGES
    || blobs.length !== normalized.imageCount
  ) {
    throw new ImageHistoryIntegrityError(
      `Image history entry '${normalized.id}' must declare exactly ${normalized.imageCount} image blobs.`,
    );
  }
  for (const blob of blobs) {
    if (!Buffer.isBuffer(blob.data) || blob.data.length === 0 || blob.data.length > MAX_B64_IMAGE_BYTES) {
      throw new ImageHistoryIntegrityError('Image history blob is empty or exceeds the 16MB limit.');
    }
    if (!/^[\w.+-]+\/[\w.+-]+$/.test(blob.mime)) {
      throw new ImageHistoryIntegrityError('Image history blob has an invalid MIME type.');
    }
  }

  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readIndex<StoredImageEntry>(apiKeyId, 'image')
      .map((e) => normalizeImageEntry(e))
      .filter((e): e is StoredImageEntry => e !== null);
    const oldUsage = db.prepare(
      `SELECT COUNT(*) AS maxBlobs, COALESCE(SUM(LENGTH(data)), 0) AS totalBytes
       FROM client_history_image WHERE api_key_id = ? AND entry_id = ?`,
    ).get(apiKeyId, normalized.id) as { maxBlobs: number; totalBytes: number };
    const used = imageQuotaUsage(apiKeyId);
    const next = {
      totalBytes: used.totalBytes - oldUsage.totalBytes + blobs.reduce((sum, blob) => sum + blob.data.length, 0),
      maxBlobs: used.maxBlobs - oldUsage.maxBlobs + blobs.length,
    };
    const limits = imageHistoryLimits();
    if (next.totalBytes > limits.totalBytes || next.maxBlobs > limits.maxBlobs) {
      throw new ImageHistoryQuotaError(used, limits);
    }

    const updatedAt = writeData(
      apiKeyId,
      'image',
      [normalized, ...current.filter((e) => e.id !== normalized.id)],
    );
    // A new complete set replaces any legacy or stale rows for this id.
    db.prepare(`DELETE FROM client_history_image WHERE api_key_id = ? AND entry_id = ?`)
      .run(apiKeyId, normalized.id);
    const insert = db.prepare(`
      INSERT INTO client_history_image (api_key_id, entry_id, image_index, mime, data)
      VALUES (?, ?, ?, ?, ?)
    `);
    blobs.forEach((blob, index) => {
      insert.run(apiKeyId, normalized.id, index, blob.mime, blob.data);
    });
    db.exec('COMMIT');
    return updatedAt;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Remove one image entry plus all of its stored blobs. */
export function deleteImageEntry(apiKeyId: string, entryId: string): boolean {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readIndex<StoredImageEntry>(apiKeyId, 'image')
      .map((e) => normalizeImageEntry(e))
      .filter((e): e is StoredImageEntry => e !== null);
    const next = current.filter((e) => e.id !== entryId);
    if (next.length === current.length) {
      db.exec('COMMIT');
      return false;
    }
    writeData(apiKeyId, 'image', next);
    db.prepare(`DELETE FROM client_history_image WHERE api_key_id = ? AND entry_id = ?`)
      .run(apiKeyId, entryId);
    db.exec('COMMIT');
    return true;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Remove the whole image history (index + all blobs). */
export function clearImageHistory(apiKeyId: string): void {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    writeData(apiKeyId, 'image', []);
    db.prepare(`DELETE FROM client_history_image WHERE api_key_id = ?`).run(apiKeyId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Store one image blob (spec 47). One transaction: assert the metadata
 * index declares a slot for (entryId, imageIndex), check the per-key quota
 * (a replacement counts only the byte delta), then upsert. Any rejection
 * rolls everything back — no orphan blob row, no partial state.
 */
export function putImageBlob(apiKeyId: string, entryId: string, imageIndex: number, mime: string, data: Buffer): void {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const entry = readIndex<StoredImageEntry>(apiKeyId, 'image')
      .map((e) => normalizeImageEntry(e))
      .find((e) => e !== null && e.id === entryId);
    if (!entry) {
      throw new ImageHistoryIntegrityError(
        `Image history entry '${entryId}' is not declared in the metadata index.`,
      );
    }
    if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= entry.imageCount) {
      throw new ImageHistoryIntegrityError(
        `Image index ${imageIndex} is out of range for entry '${entryId}' (imageCount=${entry.imageCount}).`,
      );
    }
    const limits = imageHistoryLimits();
    const used = imageQuotaUsage(apiKeyId);
    const existing = db.prepare(
      `SELECT LENGTH(data) AS len FROM client_history_image
       WHERE api_key_id = ? AND entry_id = ? AND image_index = ?`,
    ).get(apiKeyId, entryId, imageIndex) as { len: number } | undefined;
    const next = existing
      ? { totalBytes: used.totalBytes - existing.len + data.length, maxBlobs: used.maxBlobs }
      : { totalBytes: used.totalBytes + data.length, maxBlobs: used.maxBlobs + 1 };
    if (next.totalBytes > limits.totalBytes || next.maxBlobs > limits.maxBlobs) {
      throw new ImageHistoryQuotaError(used, limits);
    }
    db.prepare(
      `INSERT INTO client_history_image (api_key_id, entry_id, image_index, mime, data)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(api_key_id, entry_id, image_index) DO UPDATE SET mime = excluded.mime, data = excluded.data`,
    ).run(apiKeyId, entryId, imageIndex, mime, data);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getImageBlob(apiKeyId: string, entryId: string, imageIndex: number): { mime: string; data: Buffer } | null {
  const entry = readIndex<StoredImageEntry>(apiKeyId, 'image')
    .map((e) => normalizeImageEntry(e))
    .find((e) => e !== null && e.id === entryId);
  if (!entry || !Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= entry.imageCount) {
    return null;
  }
  const row = getDb().prepare(
    `SELECT mime, data FROM client_history_image WHERE api_key_id = ? AND entry_id = ? AND image_index = ?`,
  ).get(apiKeyId, entryId, imageIndex) as { mime: string; data: Uint8Array } | undefined;
  return row ? { mime: row.mime, data: row.data as Buffer } : null;
}

/** Delete every stored blob of one image entry (blob-only variant). */
export function deleteImageBlobs(apiKeyId: string, entryId: string): void {
  getDb().prepare(`DELETE FROM client_history_image WHERE api_key_id = ? AND entry_id = ?`)
    .run(apiKeyId, entryId);
}

/* ─── Agent workspace (spec 64) ──────────────────────────────────────────── */

/** Key-deletion cascade (no FK: the trusted-LAN sentinel key has no api_keys row). */
export function deleteClientHistoryForKey(apiKeyId: string): void {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`DELETE FROM client_history WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare(`DELETE FROM client_history_image WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare(`DELETE FROM tts_history WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare('DELETE FROM fleet_device_order WHERE api_key_id = ?').run(apiKeyId);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_transaction_clients'").get()) {
      db.prepare('DELETE FROM workspace_transaction_clients WHERE api_key_id = ?').run(apiKeyId);
    }
    db.prepare(`DELETE FROM fleet_devices WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare(`DELETE FROM fleet_enrollments WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare(`DELETE FROM fleet_workspace_clients WHERE api_key_id = ?`).run(apiKeyId);
    db.prepare(`DELETE FROM fleet_workspaces WHERE api_key_id = ?`).run(apiKeyId);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export { MAX_B64_IMAGE_BYTES };
