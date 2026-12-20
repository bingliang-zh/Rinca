import * as SpeechSdk from 'microsoft-cognitiveservices-speech-sdk';
import type { AzureSpeechBoundarySynthesizer, AzureSpeechSdkResult, AzureSpeechOutputFormat } from './azureSpeech';

const SYNTHESIS_TIMEOUT_MS = 120_000;

const OUTPUT_FORMATS: Record<AzureSpeechOutputFormat, SpeechSdk.SpeechSynthesisOutputFormat> = {
  mp3: SpeechSdk.SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3,
  wav: SpeechSdk.SpeechSynthesisOutputFormat.Riff24Khz16BitMonoPcm,
  pcm: SpeechSdk.SpeechSynthesisOutputFormat.Raw24Khz16BitMonoPcm,
};

export const synthesizeAzureSpeechWithBoundaries: AzureSpeechBoundarySynthesizer = (input) => (
  new Promise<AzureSpeechSdkResult>((resolve, reject) => {
    const speechConfig = SpeechSdk.SpeechConfig.fromSubscription(input.key, input.region);
    speechConfig.speechSynthesisVoiceName = input.voice;
    speechConfig.speechSynthesisOutputFormat = OUTPUT_FORMATS[input.format];
    const synthesizer = new SpeechSdk.SpeechSynthesizer(speechConfig, null);
    const boundaries: AzureSpeechSdkResult['boundaries'] = [];
    let settled = false;
    const finish = (error: Error | null, result?: AzureSpeechSdkResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        synthesizer.close(() => undefined, () => undefined);
      } catch {
        // A late close error must not replace the synthesis result.
      }
      if (error) reject(error);
      else resolve(result!);
    };
    const timeout = setTimeout(() => finish(new Error('Azure Speech SDK synthesis timed out.')), SYNTHESIS_TIMEOUT_MS);

    synthesizer.wordBoundary = (_sender, event) => {
      boundaries.push({
        text: event.text,
        textOffset: event.textOffset,
        wordLength: event.wordLength,
        audioOffsetTicks: event.audioOffset,
        durationTicks: event.duration,
      });
    };
    synthesizer.speakSsmlAsync(
      input.ssml,
      (result) => {
        if (result.reason !== SpeechSdk.ResultReason.SynthesizingAudioCompleted) {
          finish(new Error('Azure Speech SDK synthesis did not complete.'));
          return;
        }
        try {
          finish(null, {
            audio: Buffer.from(result.audioData),
            boundaries,
          });
        } catch {
          finish(new Error('Azure Speech SDK returned invalid audio.'));
        }
      },
      () => finish(new Error('Azure Speech SDK synthesis failed.')),
    );
  })
);
