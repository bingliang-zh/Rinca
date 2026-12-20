export interface PcmDescriptor {
  sampleRate: number;
  channels: number;
  encoding: 's16le';
}
export interface TtsAudioDescriptor {
  format: string;
  pcm?: PcmDescriptor;
}
export const TTS_PCM_24K_MONO: Readonly<PcmDescriptor> = { sampleRate: 24000, channels: 1, encoding: 's16le' };

/** Browser-only container wrapping; cached/API audio is never changed. */
export async function prepareTtsAudio(pcm: Blob, audio: TtsAudioDescriptor): Promise<{ blob: Blob; extension: string }> {
  if (audio.format !== 'pcm') return { blob: pcm, extension: audio.format };
  const descriptor = audio.pcm;
  if (!descriptor || descriptor.encoding !== 's16le'
    || !Number.isInteger(descriptor.sampleRate) || descriptor.sampleRate < 8000 || descriptor.sampleRate > 192000
    || !Number.isInteger(descriptor.channels) || descriptor.channels < 1 || descriptor.channels > 2) {
    throw new Error('Invalid TTS PCM descriptor.');
  }
  if (!pcm.size || pcm.size > 64 * 1024 * 1024 || pcm.size % (2 * descriptor.channels)) throw new Error('Invalid TTS PCM audio.');
  const bytes = typeof pcm.arrayBuffer === 'function' ? await pcm.arrayBuffer() : await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(pcm);
  });
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const write = (offset: number, value: string) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF'); view.setUint32(4, 36 + bytes.byteLength, true); write(8, 'WAVE');
  write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, descriptor.channels, true);
  view.setUint32(24, descriptor.sampleRate, true);
  view.setUint32(28, descriptor.sampleRate * descriptor.channels * 2, true);
  view.setUint16(32, descriptor.channels * 2, true);
  view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, bytes.byteLength, true);
  return { blob: new Blob([header, bytes], { type: 'audio/wav' }), extension: 'wav' };
}
