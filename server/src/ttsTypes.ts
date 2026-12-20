/** Internal native-synthesis result; never a translated provider request. */
export interface SpeechSynthesisResult {
  requestId: string;
  model: string;
  status: number;
  error: string | null;
  durationMs: number;
  metadata: Record<string, unknown>;
  body: Buffer;
  contentType: string;
  wordBoundaries?: Array<{
    text: string;
    text_offset: number;
    word_length: number;
    audio_offset_ms: number;
    duration_ms: number;
  }>;
}
