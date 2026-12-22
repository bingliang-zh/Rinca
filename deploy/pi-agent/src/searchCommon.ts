/**
 * Shared transport helpers for the bridge's hosted/self-hosted search
 * clients (`searxng.ts`, `exa.ts`). Both clients run one query under a total
 * deadline that spans bounded internal retries, share the retryable-error
 * taxonomy, and normalize results through the same public-URL/snippet
 * guards, so the primitives live here once.
 */

/** Internal retries per search: initial attempt plus up to 3 retries. */
export const SEARCH_MAX_RETRIES_MIN = 0;
export const SEARCH_MAX_RETRIES_MAX = 3;
export const DEFAULT_SEARCH_MAX_RETRIES = 3;

/** A retry attempt starts only when at least this much shared budget remains. */
export const MIN_RETRY_BUDGET_MS = 250;
/** Small doubling delay between attempts (50/100/200 ms), bounded by the budget. */
export const RETRY_BACKOFF_BASE_MS = 50;

/**
 * A failure that another attempt of the same query may clear: a transport
 * error (network/DNS/connection reset), the per-attempt deadline, an HTTP 5xx
 * (or provider-admission 429) response, or a 2xx body that is not a valid
 * JSON search payload. Other HTTP 4xx, invalid configuration, and a caller
 * abort are never retryable.
 */
export class RetryableSearchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RetryableSearxngError';
  }
}

export function isRetryableSearchError(err: unknown): err is RetryableSearchError {
  return err instanceof RetryableSearchError;
}

/** Delay up to `ms`, resolving immediately if the signal aborts first. */
export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || !signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Bound a result snippet to 4 KiB so a misbehaving back-end stays bounded. */
export function boundedSnippet(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return Buffer.byteLength(trimmed, 'utf8') <= 4096 ? trimmed : trimmed.slice(0, 1024);
}
