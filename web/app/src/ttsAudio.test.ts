import { describe, it, expect } from 'vitest';
import { prepareTtsAudio, TTS_PCM_24K_MONO } from './ttsAudio';

describe('shared TTS browser audio', () => {
  it.each(['foundry', 'azure-speech', 'breeze'])('wraps %s PCM without modifying native samples', async () => {
    const samples = new Uint8Array([1, 0, 255, 127]);
    const native = new Blob([samples], { type: 'audio/pcm' });
    const result = await prepareTtsAudio(native, { format: 'pcm', pcm: TTS_PCM_24K_MONO });
    expect(result.extension).toBe('wav');
    expect(result.blob.type).toBe('audio/wav');
    const bytes = await result.blob.arrayBuffer();
    const view = new DataView(bytes);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(24, true)).toBe(24000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length);
    expect(new Uint8Array(bytes.slice(44))).toEqual(samples);
    expect(native.size).toBe(4);
    expect(native.type).toBe('audio/pcm');
  });

  it.each(['mp3', 'wav', 'flac', 'opus'])('preserves encoded %s blobs', async (format) => {
    const native = new Blob(['audio']);
    expect(await prepareTtsAudio(native, { format })).toEqual({ blob: native, extension: format });
  });

  it('rejects empty/truncated PCM and missing or invalid descriptors', async () => {
    for (const blob of [new Blob([]), new Blob(['x'])]) {
      await expect(prepareTtsAudio(blob, { format: 'pcm', pcm: TTS_PCM_24K_MONO })).rejects.toThrow();
    }
    await expect(prepareTtsAudio(new Blob(['xx']), { format: 'pcm' })).rejects.toThrow();
    await expect(prepareTtsAudio(new Blob(['xx']), { format: 'pcm', pcm: { ...TTS_PCM_24K_MONO, sampleRate: 0 } })).rejects.toThrow();
  });
});
