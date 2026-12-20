import type { ChatResponseMetadata } from './types';

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Collects client-observable stream timing and usage information. */
export function createStreamMetrics() {
  const startedAt = now();
  let firstOutputAt: number | null = null;
  let outputChars = 0;
  let outputTokens: number | null = null;

  return {
    output(text: string): void {
      if (!text) return;
      const timestamp = now();
      firstOutputAt ??= timestamp;
      outputChars += text.length;
    },
    usage(tokens: unknown): void {
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
        outputTokens = tokens;
      }
    },
    finish(): ChatResponseMetadata {
      const endedAt = now();
      const durationMs = Math.max(0, endedAt - startedAt);
      const ttftMs = firstOutputAt === null ? null : Math.max(0, firstOutputAt - startedAt);
      const decodeDurationMs = firstOutputAt === null
        ? durationMs
        : Math.max(1, endedAt - firstOutputAt);
      return {
        ttftMs,
        durationMs,
        outputTokens,
        outputChars,
        decodeTokensPerSecond: outputTokens === null
          ? null
          : outputTokens / decodeDurationMs * 1000,
        decodeCharsPerSecond: outputChars > 0
          ? outputChars / decodeDurationMs * 1000
          : null,
      };
    },
  };
}
