/**
 * Boot reconciliation for client history (spec 47).
 *
 * The hub DB is the source of truth; the browser is a cache. Each provider
 * runs the matching load() exactly once on mount:
 *
 * - 'server' — the local image cache was replaced with the server snapshot.
 * - 'offline' — the hub was unreachable or rejected the key; the cache is
 *   left untouched for offline viewing.
 *
 * This module is the only one that imports both the storage modules and the
 * transport — keeping the storage modules free of cloud-import cycles.
 */
import {
  cancelChatHistoryPush,
  chatCloudGet,
  enqueueChatHistoryPut,
  imageCloudGet,
  resetChatHistoryPush,
} from './historyCloud';
import {
  getChatHistoryMutationGeneration,
  listHistory as listChatHistory,
  normalizeHistoryEntries as normalizeChatHistoryEntries,
  replaceLocalCache,
} from './chatHistory';
import type { ChatHistoryEntry } from './chatHistory';
import { historyCacheScope } from './historyCacheScope';
import { loadToken } from './api';
import {
  listHistory as listImageHistory,
  normalizeHistoryEntries,
  beginImageHistoryReconciliation,
  purgeLocalBlobs,
  replaceLocalImageCache,
} from './imageHistory';

export type CloudLoadResult = 'server' | 'offline';
export type ImageCloudLoadResult = 'server' | 'offline';

function sameChatEntry(left: ChatHistoryEntry, right: ChatHistoryEntry): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeChatBootMutations(
  serverEntries: ChatHistoryEntry[],
  bootLocalEntries: ChatHistoryEntry[],
  currentLocalEntries: ChatHistoryEntry[],
): ChatHistoryEntry[] {
  const bootById = new Map(bootLocalEntries.map((entry) => [entry.id, entry]));
  const serverById = new Map<string, ChatHistoryEntry>();
  for (const entry of serverEntries) if (!serverById.has(entry.id)) serverById.set(entry.id, entry);
  const currentIds = new Set(currentLocalEntries.map((entry) => entry.id));
  const deletedBootIds = new Set(bootLocalEntries.map((entry) => entry.id).filter((id) => !currentIds.has(id)));
  const result: ChatHistoryEntry[] = [];
  const resultIds = new Set<string>();
  const usedServerIds = new Set<string>();
  for (const entry of currentLocalEntries) {
    if (resultIds.has(entry.id)) continue;
    resultIds.add(entry.id);
    const bootEntry = bootById.get(entry.id);
    const serverEntry = serverById.get(entry.id);
    if (!bootEntry || !sameChatEntry(entry, bootEntry)) {
      if (serverEntry) usedServerIds.add(entry.id);
      result.push(entry);
    } else if (serverEntry) {
      usedServerIds.add(entry.id);
      result.push(serverEntry);
    }
  }
  for (const entry of serverEntries) {
    if (resultIds.has(entry.id) || usedServerIds.has(entry.id) || deletedBootIds.has(entry.id)) continue;
    usedServerIds.add(entry.id);
    resultIds.add(entry.id);
    result.push(entry);
  }
  return result;
}

/**
 * Reconcile chat history. On a 2xx GET the key was accepted, so pushes are
 * re-armed (the app token probe owns the logged-out recovery flow).
 */
export async function chatCloudLoad(): Promise<CloudLoadResult> {
  const token = loadToken();
  const scope = historyCacheScope();
  const bootGeneration = getChatHistoryMutationGeneration();
  const bootLocal = listChatHistory();
  const got = await chatCloudGet();
  if (scope !== historyCacheScope()) return 'offline';
  if (got === null) return 'offline'; // unreachable
  if (got.result !== 'ok' || got.entries === null) return 'offline';
  const serverEntries = normalizeChatHistoryEntries(got.entries);
  const localChangedDuringGet = getChatHistoryMutationGeneration() !== bootGeneration;
  const currentLocal = localChangedDuringGet ? listChatHistory() : [];
  resetChatHistoryPush();
  const interruptedInFlight = cancelChatHistoryPush();
  if (serverEntries.length > 0) {
    // The server's data is about to replace the local cache; any write that
    // queued a push in the first milliseconds of load must not echo the
    // pre-backfill snapshot back to the hub. An in-flight PUT is marked
    // stale, not aborted, so its receive order is preserved; the adopted
    // snapshot is queued behind it when needed (spec 47, "Push Ordering and
    // Boot Barrier").
    const adoptedEntries = localChangedDuringGet
      ? mergeChatBootMutations(serverEntries, bootLocal, currentLocal)
      : serverEntries;
    replaceLocalCache(adoptedEntries);
    if (interruptedInFlight) {
      await enqueueChatHistoryPut(serverEntries, token);
    }
    if (localChangedDuringGet) {
      await enqueueChatHistoryPut(adoptedEntries, token);
    }
    return 'server';
  }
  const adoptedEntries = localChangedDuringGet
    ? mergeChatBootMutations([], bootLocal, currentLocal)
    : [];
  replaceLocalCache(adoptedEntries);
  if (interruptedInFlight) await enqueueChatHistoryPut([], token);
  if (localChangedDuringGet) await enqueueChatHistoryPut(adoptedEntries, token);
  return 'server';
}

/**
 * Reconcile image history from the authoritative server snapshot. Local
 * storage is never used as a seed and is never pushed to the hub.
 */
export async function imageCloudLoad(): Promise<ImageCloudLoadResult> {
  const scope = historyCacheScope();
  beginImageHistoryReconciliation();
  const cachedEntries = listImageHistory();
  let got: Awaited<ReturnType<typeof imageCloudGet>>;
  try {
    got = await imageCloudGet();
  } catch {
    return 'offline';
  }
  if (got === null || got.result !== 'ok' || got.entries === null) return 'offline';
  if (scope !== historyCacheScope()) return 'offline';

  const serverEntries = normalizeHistoryEntries(got.entries);
  const serverIds = new Set(serverEntries.map((entry) => entry.id));
  const orphaned = cachedEntries.filter((entry) => !serverIds.has(entry.id));
  try {
    await purgeLocalBlobs(orphaned);
  } catch {
    // Cache cleanup is best-effort; metadata still must converge to the hub.
  }
  if (scope !== historyCacheScope()) return 'offline';
  replaceLocalImageCache(serverEntries);
  return 'server';
}
