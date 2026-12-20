/**
 * Chat display history: committed turns, failed attempts and raster images.
 * localStorage is a key-scoped cache; the Hub database is authoritative.
 *
 * Since spec 47 the hub DB (per API key) is the source of truth and this
 * store is the local cache: every writeAll() schedules a debounced cloud
 * push (see historyCloud.ts); replaceLocalCache() is the boot backfill
 * path and deliberately does not push.
 *
 * If the cache quota is exceeded, retain the snapshot in scoped memory and
 * keep pushing to the Hub instead of rebuilding from stale localStorage.
 *
 * Since spec 22 the entry also carries the Pi-agent conversation mode
 * (absent => legacy Custom), the committed reasoning effort, the committed context
 * checkpoint for Default conversations, and per-assistant source references.
 */

import { isSafePublicSourceUrl } from './chat/agentSources';
import type { ChatResponseMetadata } from './chat/types';
import type { AgentContextCheckpoint, AgentHistorySource } from './chat/agentTypes';
import { scheduleChatHistoryPush } from './historyCloud';
import { scopedHistoryKey } from './historyCacheScope';

const HISTORY_KEY = 'ai-proxy-hub.chat.history';
let chatMutationGeneration = 0;
const quotaFallback = new Map<string, { baseline: string | null; entries: ChatHistoryEntry[] }>();

export type ChatMode = 'default' | 'custom';

export interface ChatHistoryAttachment {
  id: string; name: string; mediaType: string; dataUrl: string;
}
export interface ChatHistoryFailure {
  code: string; retryable: boolean; message: string;
}
export interface ChatFailedAttempt {
  id: string; afterTurn: number; turns: ChatHistoryTurn[];
  failure: ChatHistoryFailure; createdAt: number;
}
export interface ChatHistoryTurn {
  role: 'user' | 'assistant';
  content: string;
  /** Deduplicated reference list for a Default-mode assistant turn. */
  sources?: AgentHistorySource[];
  /** Response metrics (TTFT / decode rate / tokens) for assistant turns. */
  metadata?: ChatResponseMetadata;
  attachments?: ChatHistoryAttachment[];
  error?: string;
}

export interface ChatHistoryEntry {
  id: string;
  /** First ~60 chars of the first user message; updated as conversation grows. */
  title: string;
  model: string;
  system?: string;
  /** Conversation mode; absent in legacy entries means Custom. */
  mode?: ChatMode;
  /** Committed reasoning effort ('' / 'off' when reasoning is disabled). */
  reasoningEffort?: string;
  /** Committed context checkpoint (Default conversations only). */
  checkpoint?: AgentContextCheckpoint;
  turns: ChatHistoryTurn[];
  failedAttempts?: ChatFailedAttempt[];
  retryAttemptId?: string;
  createdAt: number;
  updatedAt: number;
}

/** Validate a single source reference; only safe public HTTP(S) links qualify. */
function normalizeSource(raw: unknown): AgentHistorySource | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  if (!isSafePublicSourceUrl(url)) return null;
  return {
    id: typeof value.id === 'string' ? value.id.slice(0, 2 * 1024) : '',
    title: typeof value.title === 'string' ? value.title.slice(0, 2 * 1024) : '',
    url: url.slice(0, 2 * 1024),
  };
}

function numOrNull(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function numFloor(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

/**
 * Validate stored turn metrics. Nulls are meaningful (TTFT unknown), so a
 * value only survives when it is a finite number; anything else falls back
 * to the "unknown" / zero-reprsentation the UI already renders.
 */
function normalizeMetadata(raw: unknown): ChatResponseMetadata | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const keys = ['ttftMs', 'durationMs', 'outputTokens', 'outputChars', 'decodeTokensPerSecond', 'decodeCharsPerSecond'];
  if (!keys.some((key) => key in value)) return null;
  return {
    ttftMs: numOrNull(value.ttftMs),
    durationMs: numFloor(value.durationMs),
    outputTokens: numOrNull(value.outputTokens),
    outputChars: numFloor(value.outputChars),
    decodeTokensPerSecond: numOrNull(value.decodeTokensPerSecond),
    decodeCharsPerSecond: numOrNull(value.decodeCharsPerSecond),
  };
}

function normalizeTurns(rawTurns: unknown): ChatHistoryTurn[] {
  if (!Array.isArray(rawTurns)) return [];
  const out: ChatHistoryTurn[] = [];
  for (const raw of rawTurns) {
    if (!raw || typeof raw !== 'object') continue;
    const turn = raw as Record<string, unknown>;
    const role = turn.role === 'assistant' ? 'assistant' : (turn.role === 'user' ? 'user' : null);
    if (!role) continue;
    const content = typeof turn.content === 'string' ? turn.content : '';
    const normalized: ChatHistoryTurn = { role, content };
    if (role === 'assistant' && typeof turn.error === 'string') normalized.error = turn.error.slice(0, 4096);
    const attachments = normalizeAttachments(turn.attachments);
    if (attachments.length) normalized.attachments = attachments;
    if (role === 'assistant') {
      const metadata = normalizeMetadata(turn.metadata);
      if (metadata) normalized.metadata = metadata;
      if (Array.isArray(turn.sources) && turn.sources.length > 0) {
        const seen = new Set<string>();
        const sources: AgentHistorySource[] = [];
        for (const source of turn.sources) {
          const normalizedSource = normalizeSource(source);
          if (!normalizedSource || seen.has(normalizedSource.url)) continue;
          seen.add(normalizedSource.url);
          sources.push(normalizedSource);
        }
        if (sources.length > 0) normalized.sources = sources;
      }
    }
    out.push(normalized);
  }
  return out;
}

function normalizeAttachments(raw: unknown): ChatHistoryAttachment[] {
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
    return [{ id: item.id.slice(0, 128), name: item.name.slice(0, 512),
      mediaType: item.mediaType, dataUrl: item.dataUrl }];
  });
}

function normalizeFailedAttempts(raw: unknown, turnCount: number): ChatFailedAttempt[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0, 20000).flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const failure = item.failure as Record<string, unknown> | undefined;
    const id = typeof item.id === 'string' ? item.id.slice(0, 128) : '';
    if (!id || seen.has(id)
      || !failure || typeof failure.code !== 'string' || typeof failure.message !== 'string') return [];
    const turns = normalizeTurns(item.turns);
    if (!turns.some(turn => turn.role === 'user')) return [];
    seen.add(id);
    return [{ id, afterTurn: Math.min(numFloor(item.afterTurn), turnCount),
      turns, createdAt: numFloor(item.createdAt),
      failure: { code: failure.code.slice(0, 128), message: failure.message.slice(0, 4096),
        retryable: failure.retryable === true } }];
  });
}

function normalizeCheckpoint(raw: unknown): AgentContextCheckpoint | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Record<string, unknown>;
  const version = value.version;
  const summary = value.summary;
  const covered = value.covered_history_messages;
  if (version !== 1) return undefined;
  if (typeof summary !== 'string' || summary.length === 0) return undefined;
  if (typeof covered !== 'number' || !Number.isInteger(covered) || covered < 0) return undefined;
  return { version: 1, summary, covered_history_messages: covered };
}

/** Normalize a raw stored entry; legacy entries without a mode become Custom. */
export function normalizeHistoryEntry(raw: unknown): ChatHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' && value.id ? value.id : '';
  if (!id) return null;
  const turns = normalizeTurns(value.turns);
  const failedAttempts = normalizeFailedAttempts(value.failedAttempts, turns.length);
  const retryAttemptId = failedAttempts.some(attempt => attempt.id === value.retryAttemptId
    && attempt.afterTurn === turns.length) ? value.retryAttemptId as string : undefined;
  return {
    id,
    title: typeof value.title === 'string' ? value.title : '(empty)',
    model: typeof value.model === 'string' ? value.model : '',
    ...(typeof value.system === 'string' ? { system: value.system } : {}),
    mode: value.mode === 'default' ? 'default' : 'custom',
    reasoningEffort: typeof value.reasoningEffort === 'string' ? value.reasoningEffort : 'off',
    ...(normalizeCheckpoint(value.checkpoint) !== undefined
      ? { checkpoint: normalizeCheckpoint(value.checkpoint) }
      : {}),
    turns,
    ...(failedAttempts.length ? { failedAttempts } : {}),
    ...(retryAttemptId ? { retryAttemptId } : {}),
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
  };
}

/** Normalize a raw stored entry array while preserving input order. */
export function normalizeHistoryEntries(value: unknown): ChatHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => normalizeHistoryEntry(entry))
    .filter((entry): entry is ChatHistoryEntry => entry !== null);
}

/**
 * Derived order (spec 47): most recent activity first. Ties keep the stored
 * array order (stable sort), so equal timestamps never reshuffle the list.
 */
function sortedByRecency(entries: ChatHistoryEntry[]): ChatHistoryEntry[] {
  return [...entries].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listHistory(): ChatHistoryEntry[] {
  const key = scopedHistoryKey(HISTORY_KEY);
  try {
    const raw = localStorage.getItem(key);
    const fallback = quotaFallback.get(key);
    if (fallback?.baseline === raw) return sortedByRecency(fallback.entries);
    quotaFallback.delete(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return sortedByRecency(normalizeHistoryEntries(parsed));
  } catch {
    return sortedByRecency(quotaFallback.get(key)?.entries ?? []);
  }
}

function cacheEntries(entries: ChatHistoryEntry[]): void {
  const key = scopedHistoryKey(HISTORY_KEY);
  try {
    localStorage.setItem(key, JSON.stringify(entries));
    quotaFallback.delete(key);
  } catch {
    let baseline: string | null = null;
    try { baseline = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }
    quotaFallback.set(key, { baseline, entries });
    console.warn('[chatHistory] cache write failed; retaining the snapshot in memory and cloud sync');
  }
}

function writeAll(entries: ChatHistoryEntry[]): void {
  chatMutationGeneration += 1;
  cacheEntries(entries);
  // Spec 47: mirror to the hub (debounced). A local quota failure still
  // pushes — the cloud copy is the recovery path.
  scheduleChatHistoryPush(entries);
}

/** Monotonic local-write counter used to protect boot reconciliation. */
export function getChatHistoryMutationGeneration(): number {
  return chatMutationGeneration;
}

/**
 * Boot backfill (spec 47): overwrite the local cache with the entries the
 * hub returned (already normalized server-side). Must NOT schedule a push —
 * echoing the server's own data back would be a pointless round-trip.
 */
export function replaceLocalCache(entries: ChatHistoryEntry[]): void {
  cacheEntries(entries);
}

export function deriveTitle(turns: ChatHistoryTurn[]): string {
  const firstUser = turns.find((t) => t.role === 'user');
  if (!firstUser) return '(empty)';
  const flat = firstUser.content.replace(/\s+/g, ' ').trim();
  return flat.slice(0, 60) || '(empty)';
}

/** Upsert a session by id. Display order is derived from `updatedAt`
    (see `listHistory`); the stored array order is not user-facing. */
export function saveSession(entry: ChatHistoryEntry): void {
  const normalized = normalizeHistoryEntry(entry) ?? {
    ...entry,
    id: entry.id || 'unknown',
    mode: 'custom',
    reasoningEffort: 'off',
  };
  const all = listHistory();
  const idx = all.findIndex((e) => e.id === normalized.id);
  if (idx >= 0) {
    all.splice(idx, 1);
  }
  writeAll([normalized, ...all]);
}

export function deleteSession(id: string): ChatHistoryEntry[] {
  const next = listHistory().filter((e) => e.id !== id);
  writeAll(next);
  return next;
}

/** Rename without bumping order or updatedAt — pure title edit. */
export function renameSession(id: string, title: string): ChatHistoryEntry[] {
  const all = listHistory();
  const trimmed = title.trim().slice(0, 200);
  if (!trimmed || !all.some((entry) => entry.id === id && entry.title !== trimmed)) return all;
  const next = all.map((e) => (e.id === id ? { ...e, title: trimmed } : e));
  writeAll(next);
  return next;
}


export function clearHistory(): void {
  writeAll([]);
}
