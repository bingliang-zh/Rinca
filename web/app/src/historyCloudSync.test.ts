/**
 * Boot reconciliation (spec 47) + the chat push debouncer/latch. Node env
 * with the localStorage stub from src/test/setup.ts; the hub is faked with
 * vi.stubGlobal('fetch', ...) per test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelChatHistoryPush,
  flushChatHistoryPush,
  resetChatHistoryPush,
} from './historyCloud';
import { chatCloudLoad, imageCloudLoad } from './historyCloudSync';
import { listHistory, saveSession, type ChatHistoryEntry } from './chatHistory';
import { listHistory as listImageHistory } from './imageHistory';

type Call = { url: string; init?: RequestInit };
type HandlerResult = { status?: number; json?: unknown; blob?: Blob };
type FetchHandler = (url: string, init?: RequestInit) => HandlerResult | Promise<HandlerResult>;

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; }

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function installFetch(handler: FetchHandler): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : String((input as { url: string }).url);
    calls.push({ url, init });
    return (async () => {
      // Honor AbortSignal: if the signal aborts before the handler settles,
      // the fetch rejects with an AbortError (mirroring the real fetch),
      // which the transport maps to a 'cancelled' result.
      const signal = init?.signal;
      let onAbort: (() => void) | null = null;
      const abortPromise = signal
        ? new Promise<never>((_resolve, reject) => {
            const abortError = Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
            if (signal.aborted) { reject(abortError); return; }
            onAbort = () => reject(abortError);
            signal.addEventListener('abort', onAbort, { once: true });
          })
        : null;
      try {
        const settled = abortPromise
          ? await Promise.race([Promise.resolve(handler(url, init)), abortPromise])
          : await Promise.resolve(handler(url, init));
        const r = { status: 200, ...settled };
        const isJson = r.blob === undefined;
        return {
          status: r.status,
          headers: {
            get: (name: string) => {
              if (name.toLowerCase() !== 'content-type') return null;
              return isJson ? 'application/json' : (r.blob?.type || 'application/octet-stream');
            },
          },
          json: async () => r.json,
          blob: async () => r.blob ?? new Blob(['x']),
        };
      } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      }
    })();
  });
  return calls;
}

/** Hub for boot-barrier tests: a gated PUT settles (is applied) when its deferred resolves. */
function gatedHub(
  serverState: ChatHistoryEntry[],
  gates: Array<Deferred<HandlerResult>>,
) {
  let putCount = 0;
  const handler: FetchHandler = (url, init) => {
    if (init?.method === 'PUT') {
      putCount += 1;
      const body = bodyOf({ url, init });
      const gate = gates[putCount - 1] ?? null;
      if (gate) {
        return gate.promise.then(() => {
          serverState.length = 0;
          for (const e of body.entries) serverState.push(e as ChatHistoryEntry);
          return { json: { updated: 1, count: body.entries.length } };
        });
      }
      serverState.length = 0;
      for (const e of body.entries) serverState.push(e as ChatHistoryEntry); // hub applies immediately
      return { json: { updated: 1, count: body.entries.length } };
    }
    // Return a transport-like snapshot rather than the mutable backing array;
    // a real JSON response cannot be changed by a later PUT.
    if (url === '/api/chat/history') return { json: { entries: [...serverState] } };
    return { status: 500 };
  };
  return handler;
}

const putCalls = (calls: Call[]): Call[] => calls.filter((c) => c.init?.method === 'PUT');
const bodyOf = (c: Call): any => JSON.parse(String(c.init?.body));

function chatEntry(id: string): ChatHistoryEntry {
  return {
    id,
    title: id,
    model: 'p/m',
    mode: 'custom',
    reasoningEffort: 'off',
    turns: [{ role: 'user', content: id }],
    createdAt: 1,
    updatedAt: 1,
  };
}

const IMAGE_KEY = 'ai-proxy-hub.image.history.trusted-lan';
function localImageEntry(id: string, imageCount = 0) {
  return {
    id,
    prompt: id,
    params: { size: 'auto', quality: 'auto', output_format: 'png', n: 1, imageCount },
    imageCount,
    format: 'png',
    createdAt: 1,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  // historyCloud → historyCloud's authHeaders() → api.loadToken() reads
  // window.location for the ?key= bootstrap path; the node env has no window.
  vi.stubGlobal('window', {
    location: { href: 'http://localhost/' },
    history: { replaceState: () => undefined },
  });
  // The push state lives in the historyCloud module and survives across
  // tests in this file — always start from a clean, armed slate.
  resetChatHistoryPush();
  cancelChatHistoryPush();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('chatCloudLoad', () => {
  it('hydrates complete failed display history and retry data from the server on a fresh client', async () => {
    const entry = chatEntry('failure-only');
    entry.turns = [];
    entry.failedAttempts = [{
      id: 'attempt-a', afterTurn: 0, createdAt: 3,
      failure: { code: 'agent_search_failed', message: 'Search failed', retryable: true },
      turns: [{ role: 'user', content: '', attachments: [
        { id: 'image-a', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      ] }, { role: 'assistant', content: 'Partial answer' }],
    }];
    entry.retryAttemptId = 'attempt-a';
    installFetch(() => ({ json: { entries: [entry] } }));
    expect(await chatCloudLoad()).toBe('server');
    expect(listHistory()).toEqual([entry]);
  });

  it('replaces the local cache when the hub has entries', async () => {
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 1, count: 1 } };
      if (url === '/api/chat/history') return { json: { entries: [chatEntry('srv')] } };
      return { status: 500 };
    });
    saveSession(chatEntry('local')); // queues a push that must be discarded
    const r = await chatCloudLoad();
    expect(r).toBe('server');
    expect(listHistory().map((e) => e.id)).toEqual(['srv']);
    // The pre-backfill snapshot must not have been pushed back.
    expect(putCalls(calls)).toHaveLength(0);
  });

  it('preserves a local edit made while the boot GET is in flight', async () => {
    const get = deferred<HandlerResult>();
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 1, count: 2 } };
      if (url === '/api/chat/history') return get.promise;
      return { status: 500 };
    });
    saveSession(chatEntry('local'));
    const load = chatCloudLoad();
    saveSession(chatEntry('new'));
    get.resolve({ json: { entries: [chatEntry('srv')] } });

    expect(await load).toBe('server');
    expect(listHistory().map((entry) => entry.id)).toEqual(['new', 'srv']);
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(bodyOf(puts[0]).entries.map((entry: any) => entry.id)).toEqual(['new', 'srv']);
  });

  it('adopts newer server entry contents while preserving local entries and their derived order', async () => {
    const get = deferred<HandlerResult>();
    const a = chatEntry('a');
    const b = chatEntry('b');
    const c = chatEntry('c');
    localStorage.setItem('ai-proxy-hub.chat.history.trusted-lan', JSON.stringify([a, b, c]));
    const serverA = { ...a, title: 'server-a', turns: [{ role: 'user' as const, content: 'server-a' }] };
    const serverB = { ...b, title: 'server-b', turns: [{ role: 'user' as const, content: 'server-b' }] };
    const serverC = { ...c, title: 'server-c', turns: [{ role: 'user' as const, content: 'server-c' }] };
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 1, count: 4 } };
      if (url === '/api/chat/history') {
        return get.promise.then(() => ({ json: { entries: [serverA, serverB, serverC, chatEntry('d')] } }));
      }
      return { status: 500 };
    });

    const load = chatCloudLoad();
    get.resolve({});

    expect(await load).toBe('server');
    const local = listHistory();
    expect(local.map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(local.map((entry) => entry.title)).toEqual(['server-a', 'server-b', 'server-c', 'd']);
    // No local mutation happened during the GET, so the adopted snapshot
    // must not be pushed back (the hub already holds everything).
    expect(putCalls(calls)).toHaveLength(0);
  });

  it('does not accept entries from a non-2xx GET response', async () => {
    const calls = installFetch((url) => (
      url === '/api/chat/history'
        ? { status: 500, json: { entries: [chatEntry('forged-server')] } }
        : { status: 500 }
    ));
    saveSession(chatEntry('local'));

    expect(await chatCloudLoad()).toBe('offline');
    expect(listHistory().map((e) => e.id)).toEqual(['local']);
    expect(putCalls(calls)).toHaveLength(0);
  });

  it('a stale in-flight PUT cannot undo the boot server win', async () => {
    // Hub model: each of the first two PUTs is applied only when its
    // deferred gates — the first (stale, pre-boot snapshot) is still
    // buffered at the hub when the boot GET is served, and the hub may
    // apply it AFTER the GET response.
    const serverState: ChatHistoryEntry[] = [chatEntry('srv')];
    const [stale, reassert] = [deferred<HandlerResult>(), deferred<HandlerResult>()];
    const calls = installFetch(gatedHub(serverState, [stale, reassert]));
    saveSession(chatEntry('local')); // pre-boot write -> queued snapshot ['local']
    await vi.advanceTimersByTimeAsync(750); // stale PUT is now in flight
    const load = chatCloudLoad();
    await vi.advanceTimersByTimeAsync(0); // GET served -> stale + reassert queued
    expect(putCalls(calls)).toHaveLength(1); // reassert waits for stale PUT
    stale.resolve({ json: { updated: 1, count: 1 } }); // hub applies the buffered stale write
    await vi.advanceTimersByTimeAsync(0);
    expect(putCalls(calls)).toHaveLength(2); // stale settled -> reassert dispatched
    reassert.resolve({ json: { updated: 1, count: 1 } }); // adopted snapshot lands last
    expect(await load).toBe('server');
    // Local: the backfilled snapshot won; the 'local' edit is gone.
    expect(listHistory().map((e) => e.id)).toEqual(['srv']);
    // Hub: the reassert healed the stale write. Without it the buffered
    // stale PUT would have left the hub at ['local'].
    expect(serverState.map((e) => e.id)).toEqual(['srv']);
    const puts = putCalls(calls);
    expect(bodyOf(puts[0]).entries.map((e: any) => e.id)).toEqual(['local']); // stale snapshot
    expect(bodyOf(puts[1]).entries.map((e: any) => e.id)).toEqual(['srv']); // adopted snapshot
  });

  it('does not let a newer push overtake the boot re-assert', async () => {
    const serverState: ChatHistoryEntry[] = [chatEntry('srv')];
    const [stale, reassert] = [deferred<HandlerResult>(), deferred<HandlerResult>()];
    const calls = installFetch(gatedHub(serverState, [stale, reassert]));
    saveSession(chatEntry('local'));
    await vi.advanceTimersByTimeAsync(750);
    const load = chatCloudLoad();
    await vi.advanceTimersByTimeAsync(0);
    stale.resolve({ json: { updated: 1, count: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(putCalls(calls)).toHaveLength(2); // re-assert is now in flight

    // A newer intentional local edit (merged snapshot) is queued behind the
    // re-assert rather than racing it.
    saveSession(chatEntry('new'));
    await vi.advanceTimersByTimeAsync(750);
    expect(putCalls(calls)).toHaveLength(2);

    reassert.resolve({ json: { updated: 1, count: 1 } });
    expect(await load).toBe('server');
    await vi.advanceTimersByTimeAsync(0);
    const puts = putCalls(calls);
    expect(puts).toHaveLength(3);
    expect(bodyOf(puts[2]).entries.map((e: any) => e.id)).toEqual(['new', 'srv']);
    expect(serverState.map((e) => e.id)).toEqual(['new', 'srv']);
  });

  it('stays offline and keeps the local cache on 401', async () => {
    installFetch(() => ({ status: 401 }));
    saveSession(chatEntry('local'));
    const r = await chatCloudLoad();
    expect(r).toBe('offline');
    expect(listHistory().map((e) => e.id)).toEqual(['local']);
  });

  it('stays offline when the fetch fails (network down)', async () => {
    installFetch(() => { throw new TypeError('fetch failed'); });
    saveSession(chatEntry('local'));
    const r = await chatCloudLoad();
    expect(r).toBe('offline');
    expect(listHistory().map((e) => e.id)).toEqual(['local']);
  });

  it('adopts an authoritative empty hub without resurrecting cached conversations', async () => {
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 2, count: 2 } };
      if (url === '/api/chat/history') return { json: { entries: [] } };
      return { status: 500 };
    });
    saveSession(chatEntry('a'));
    saveSession(chatEntry('b'));
    const r = await chatCloudLoad();
    expect(r).toBe('server');
    const puts = putCalls(calls);
    expect(puts).toHaveLength(0);
    expect(listHistory()).toEqual([]);
  });

  it('does nothing when both sides are empty', async () => {
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 0, count: 0 } };
      if (url === '/api/chat/history') return { json: { entries: [] } };
      return { status: 500 };
    });
    expect(await chatCloudLoad()).toBe('server');
    expect(putCalls(calls)).toHaveLength(0);
  });

  it('normalizes malformed entries in a successful server snapshot', async () => {
    installFetch((url) => (
      url === '/api/chat/history'
        ? { json: { entries: [null, 42, { id: 'valid', turns: 'bad' }] } }
        : { status: 500 }
    ));

    expect(await chatCloudLoad()).toBe('server');
    expect(listHistory().map((entry) => entry.id)).toEqual(['valid']);
    expect(listHistory()[0].turns).toEqual([]);
  });
});

describe('chat push debouncer', () => {
  it('coalesces two saves into one PUT with the final array', async () => {
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 2, count: 2 } };
      if (url === '/api/chat/history') return { json: { entries: [] } };
      return { status: 500 };
    });
    saveSession(chatEntry('a'));
    await vi.advanceTimersByTimeAsync(400);
    saveSession(chatEntry('b'));
    await vi.advanceTimersByTimeAsync(350);
    const puts = putCalls(calls);
    expect(puts).toHaveLength(1);
    expect(bodyOf(puts[0]).entries.map((e: any) => e.id)).toEqual(['b', 'a']);
  });

  it('latches after a 401 and resets on demand', async () => {
    const calls = installFetch((url, init) => {
      if (init?.method === 'PUT') return { status: 401 };
      if (url === '/api/chat/history') return { json: { entries: [] } };
      return { status: 500 };
    });
    saveSession(chatEntry('a'));
    await vi.advanceTimersByTimeAsync(750); // flush → 401 → latched
    saveSession(chatEntry('b'));
    await vi.advanceTimersByTimeAsync(750);
    expect(putCalls(calls)).toHaveLength(1);

    resetChatHistoryPush();
    saveSession(chatEntry('c'));
    await vi.advanceTimersByTimeAsync(750);
    expect(putCalls(calls)).toHaveLength(2);
  });

  it('cancels a pending push without sending', async () => {
    const calls = installFetch((_url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 1, count: 1 } };
      return { status: 500 };
    });
    saveSession(chatEntry('a'));
    cancelChatHistoryPush();
    await vi.advanceTimersByTimeAsync(750);
    expect(putCalls(calls)).toHaveLength(0);
  });

  it('flushes the pending snapshot on demand and goes idle', async () => {
    const calls = installFetch((_url, init) => {
      if (init?.method === 'PUT') return { json: { updated: 1, count: 1 } };
      return { status: 500 };
    });
    saveSession(chatEntry('a'));
    expect(await flushChatHistoryPush()).toBe('ok');
    await vi.advanceTimersByTimeAsync(750);
    expect(putCalls(calls)).toHaveLength(1);
    expect(await flushChatHistoryPush()).toBeNull();
  });
});

describe('imageCloudLoad', () => {
  function installImageFetch(entries: unknown[], status = 200): Call[] {
    return installFetch((url, m) => {
      if (url === '/api/image/history' && !m?.method) {
        return { status, json: { entries } };
      }
      return { status: 500 };
    });
  }

  it('replaces the local cache with the server snapshot, including empty', async () => {
    localStorage.setItem(IMAGE_KEY, JSON.stringify([localImageEntry('orphan', 2)]));
    const calls = installImageFetch([]);
    expect(await imageCloudLoad()).toBe('server');
    expect(listImageHistory()).toEqual([]);
    expect(calls.filter((call) => call.init?.method)).toHaveLength(0);
  });

  it('keeps the existing cache when the hub is unavailable', async () => {
    const local = [localImageEntry('local')];
    localStorage.setItem(IMAGE_KEY, JSON.stringify(local));
    installFetch(() => ({ status: 503 }));
    expect(await imageCloudLoad()).toBe('offline');
    expect(listImageHistory().map((entry) => entry.id)).toEqual(['local']);
  });

  it('never seeds browser-only entries into the hub', async () => {
    localStorage.setItem(IMAGE_KEY, JSON.stringify([localImageEntry('local')]));
    const calls = installImageFetch([]);
    expect(await imageCloudLoad()).toBe('server');
    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(0);
    expect(listImageHistory()).toEqual([]);
  });

  it('normalizes the authoritative server snapshot before caching', async () => {
    installImageFetch([null, 17, { id: 'valid', imageCount: 1 }, { id: '' }]);
    expect(await imageCloudLoad()).toBe('server');
    expect(listImageHistory().map((entry) => entry.id)).toEqual(['valid']);
  });
});
