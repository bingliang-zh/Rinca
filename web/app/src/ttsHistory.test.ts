import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { cacheTtsGeneration, deleteTtsHistoryEntry, getCachedTtsHistory, getTtsHistoryAudio, listTtsHistory } from './ttsHistory';

const entry = { id: 'audio', createdAt: 1, engine: 'foundry', model: 'm', input: 'hello', voice: 'alloy', outputFormat: 'mp3', contentType: 'audio/mpeg', audioBytes: 3, parameters: {} };
const audio = () => new Blob(['abc'], { type: 'audio/mpeg' });
let token: string;
beforeEach(() => { token = `key-${crypto.randomUUID()}`; });
afterEach(() => { vi.unstubAllGlobals(); });

it('reuses generated audio, renders cached metadata offline, and isolates keys', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(entry), { headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  await cacheTtsGeneration(token, entry.id, audio());
  fetchMock.mockClear();
  expect((await getTtsHistoryAudio(token, entry.id)).size).toBe(3);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await getCachedTtsHistory('another-key')).toEqual([]);
  fetchMock.mockRejectedValue(new Error('offline'));
  expect(await listTtsHistory(token)).toEqual([entry]);
});

it('hydrates only explicit audio reads and evicts an authoritative empty snapshot', async () => {
  const fetchMock = vi.fn(async (url: string) => url.endsWith('/audio')
    ? new Response(audio())
    : new Response(JSON.stringify({ entries: [entry] })));
  vi.stubGlobal('fetch', fetchMock);
  expect(await listTtsHistory(token)).toEqual([entry]);
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/audio'))).toBe(false);
  await getTtsHistoryAudio(token, entry.id);
  await getTtsHistoryAudio(token, entry.id);
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/audio'))).toHaveLength(1);
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ entries: [] })));
  await listTtsHistory(token);
  expect(await getCachedTtsHistory(token)).toEqual([]);
  fetchMock.mockImplementation(async () => new Response('missing', { status: 404 }));
  await expect(getTtsHistoryAudio(token, entry.id)).rejects.toThrow();
});

it('keeps failed deletions and prevents late audio responses from resurrecting a deleted entry', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ entries: [entry] }))));
  await listTtsHistory(token);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('failed', { status: 500 })));
  await expect(deleteTtsHistoryEntry(token, entry.id)).rejects.toThrow();
  expect(await getCachedTtsHistory(token)).toEqual([entry]);
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => init?.method !== 'DELETE' && url.endsWith('/audio')
    ? new Promise<Response>((resolve) => { finish = resolve; })
    : new Response(null, { status: 204 })));
  const pending = getTtsHistoryAudio(token, entry.id);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  await deleteTtsHistoryEntry(token, entry.id);
  finish(new Response(audio()));
  await expect(pending).rejects.toThrow();
  expect(await getCachedTtsHistory(token)).toEqual([]);
});

it('rejects non-audio data without caching it', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } })));
  await expect(getTtsHistoryAudio(token, entry.id)).rejects.toThrow();
});

it('does not let an older list snapshot evict newly generated audio', async () => {
  let finish!: (response: Response) => void;
  const fetchMock = vi.fn(async (url: string) => url.endsWith('/api/tts/history')
    ? new Promise<Response>((resolve) => { finish = resolve; })
    : new Response(JSON.stringify(entry)));
  vi.stubGlobal('fetch', fetchMock);
  const pending = listTtsHistory(token);
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  await cacheTtsGeneration(token, entry.id, audio());
  finish(new Response(JSON.stringify({ entries: [] })));
  expect(await pending).toEqual([entry]);
  fetchMock.mockClear();
  expect((await getTtsHistoryAudio(token, entry.id)).size).toBe(3);
  expect(fetchMock).not.toHaveBeenCalled();
});
