// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTtsSession, type TtsPreviewSource } from './useTtsSession';

const preview = (): TtsPreviewSource => ({
  blob: new Blob(['audio'], { type: 'audio/mpeg' }),
  audio: { format: 'mp3' },
  name: 'speech-test',
  input: 'Saved speech.',
  details: { engine: 'foundry', model: 'tts-1', voice: 'alloy', format: 'mp3', locale: '' },
});
const createUrl = vi.fn(() => 'blob:test');
const revokeUrl = vi.fn();
beforeEach(() => {
  vi.stubGlobal('URL', { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('TTS session lifecycle', () => {
  it('publishes one immutable result and revokes its URL exactly once on reset', async () => {
    const { result, unmount } = renderHook(() => useTtsSession('key-a'));
    await act(() => result.current.run('generate', async () => preview()));
    expect(result.current.preview).toMatchObject({ url: 'blob:test', name: 'speech-test.mp3', input: 'Saved speech.' });
    act(() => result.current.reset());
    expect(result.current.preview).toBeNull();
    unmount();
    expect(revokeUrl).toHaveBeenCalledTimes(1);
  });

  it.each(['reset', 'key-change', 'unmount'] as const)('discards late success after %s and aborts the signal', async (action) => {
    let finish!: (value: TtsPreviewSource) => void;
    let signal!: AbortSignal;
    const { result, rerender, unmount } = renderHook(({ token }) => useTtsSession(token), { initialProps: { token: 'key-a' } });
    let pending!: Promise<void>;
    act(() => { pending = result.current.run('generate', (nextSignal) => {
      signal = nextSignal;
      return new Promise((resolve) => { finish = resolve; });
    }); });
    if (action === 'reset') act(() => result.current.reset());
    else if (action === 'key-change') rerender({ token: 'key-b' });
    else unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => { finish(preview()); await pending; });
    expect(createUrl).not.toHaveBeenCalled();
    if (action !== 'unmount') expect(result.current.preview).toBeNull();
  });

  it('ignores a stale failure when a newer operation succeeds', async () => {
    let rejectOld!: (reason: Error) => void;
    const { result } = renderHook(() => useTtsSession('key-a'));
    let old!: Promise<void>;
    act(() => { old = result.current.run('resume', () => new Promise((_resolve, reject) => { rejectOld = reject; })); });
    await act(() => result.current.run('generate', async () => preview()));
    await act(async () => { rejectOld(new Error('Old failure')); await old; });
    expect(result.current.error).toBe('');
    expect(result.current.preview?.url).toBe('blob:test');
    expect(result.current.busy).toBe(false);
  });

  it('discards PCM conversion that completes after reset', async () => {
    let finish!: (bytes: ArrayBuffer) => void;
    const blob = new Blob([new Uint8Array(4)], { type: 'audio/pcm' });
    const convert = vi.fn(() => new Promise<ArrayBuffer>((resolve) => { finish = resolve; }));
    Object.defineProperty(blob, 'arrayBuffer', { value: convert });
    const { result } = renderHook(() => useTtsSession('key-a'));
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.run('generate', async () => ({
        ...preview(), blob, audio: { format: 'pcm', pcm: { sampleRate: 24000, channels: 1, encoding: 's16le' } },
      }));
      await Promise.resolve();
    });
    expect(convert).toHaveBeenCalledOnce();
    act(() => result.current.reset());
    await act(async () => { finish(new ArrayBuffer(4)); await pending; });
    expect(createUrl).not.toHaveBeenCalled();
    expect(result.current.preview).toBeNull();
    expect(result.current.busy).toBe(false);
  });
});
