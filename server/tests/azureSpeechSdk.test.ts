import { describe, expect, it, vi } from 'vitest';
const mockSdk = vi.hoisted(() => {
  return {
    config: {} as Record<string, unknown>,
    ssml: null as string | null,
  };
});
vi.mock('microsoft-cognitiveservices-speech-sdk', () => ({
  SpeechConfig: {
    fromSubscription: vi.fn(() => mockSdk.config),
  },
  SpeechSynthesisOutputFormat: {
    Audio24Khz48KBitRateMonoMp3: 'mp3',
    Riff24Khz16BitMonoPcm: 'wav',
    Raw24Khz16BitMonoPcm: 'pcm',
  },
  SpeechSynthesizer: class {
      wordBoundary: ((sender: unknown, event: unknown) => void) | null = null;
      close(callback?: () => void) { callback?.(); }
      speakSsmlAsync(ssml: string, onSuccess: (result: unknown) => void) {
        mockSdk.ssml = ssml;
        this.wordBoundary?.({}, {
          text: 'Hello',
          textOffset: 0,
          wordLength: 5,
          audioOffset: 1_000_000,
          duration: 3_000_000,
        });
        onSuccess({
          reason: 1,
          audioData: Uint8Array.from([1, 2, 3]).buffer,
        });
      }
    },
  ResultReason: { SynthesizingAudioCompleted: 1 },
}));
describe('Azure Speech SDK word-boundary adapter', () => {
  it('uses the configured regional SDK, captures boundary offsets, and returns audio bytes', async () => {
    const { synthesizeAzureSpeechWithBoundaries } = await import('../src/azureSpeechSdk');
    const result = await synthesizeAzureSpeechWithBoundaries({
      region: 'eastus',
      key: 'speech-secret',
      voice: 'en-US-JennyNeural',
      format: 'wav',
      ssml: '<speak>Hello</speak>',
    });
    expect(mockSdk.config).toMatchObject({
      speechSynthesisVoiceName: 'en-US-JennyNeural',
      speechSynthesisOutputFormat: 'wav',
    });
    expect(mockSdk.ssml).toBe('<speak>Hello</speak>');
    expect(result.audio).toEqual(Buffer.from([1, 2, 3]));
    expect(result.boundaries).toEqual([{
      text: 'Hello',
      textOffset: 0,
      wordLength: 5,
      audioOffsetTicks: 1_000_000,
      durationTicks: 3_000_000,
    }]);
  });
});
