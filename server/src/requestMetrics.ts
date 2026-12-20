/**
 * Read-time performance metrics for a recorded request.
 *
 * The database only stores raw millisecond-epoch timestamps and token counts.
 * Everything below is derived at read time (never persisted) and expressed in
 * seconds / tokens-per-second:
 *
 *   0                ttft                  decodeEnd        duration
 *   |─────────────────|─────────────────────────|─────────────────|
 *   │  prefill window  │       decode window     │   tail ([DONE])  │
 *
 * Conventions:
 * - `duration`  = end-to-end server-side round trip (end_ts - start), seconds.
 * - `ttft`      = start -> first output token, seconds (streaming only);
 *                 proxy-observed, so it includes upstream queue time and
 *                 network — it is the user-facing "prefill cost", not an
 *                 engine prefill rate.
 * - `prefillTps` = (input + cache-read) ÷ ttft, tokens/s (streaming only).
 *                 AVERAGE/EQUIVALENT rate over the observed start →
 *                 first-token window: the window also contains upstream queue
 *                 wait and network latency, and the numerator counts cached
 *                 tokens a prefix-caching engine does not recompute — so the
 *                 value is always ≤ the engine's true prefill speed. Render
 *                 it with that caveat (small-text "(≤ actual)" style).
 * - `decode`    = first -> last token window, seconds (streaming only).
 * - decode input = output tokens (v1: reasoning tokens are included, the
 *   upstream usage does not let us split them here).
 * - Every metric is null when its inputs are unavailable (legacy rows,
 *   non-streaming requests, missing usage) instead of a fake zero.
 */

export interface RequestMetricsInput {
  /** Request start, ms epoch (server clock). */
  timestamp: number;
  /** Legacy frozen column; used only when endTs is missing. ms. */
  durationMs?: number | null;
  /** Request-completion moment, ms epoch (null on legacy rows). */
  endTs?: number | null;
  /** First output-token frame moment, ms epoch (streaming only). */
  firstTokenTs?: number | null;
  /** Last observed token (content/usage-advancing) moment, ms epoch. */
  lastTokenTs?: number | null;
  stream: boolean;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
}

export interface RequestMetrics {
  duration: number | null;
  ttft: number | null;
  decode: number | null;
  prefillTps: number | null;
  decodeTps: number | null;
  /** False for rows recorded before the timestamp columns existed. */
  metricsAvailable: boolean;
}

export function computeRequestMetrics(row: RequestMetricsInput): RequestMetrics {
  const start = row.timestamp;
  const endTs = row.endTs ?? null;
  const firstTs = row.firstTokenTs ?? null;
  const lastTs = row.lastTokenTs ?? null;

  const duration = endTs !== null
    ? (endTs - start) / 1000
    : typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)
      ? row.durationMs / 1000
      : null;

  const ttft = row.stream && firstTs !== null ? (firstTs - start) / 1000 : null;

  // Average/equivalent prefill rate (see file header): physical prompt ÷
  // observed start→first-token span. Cache hits and queue wait both shrink
  // it relative to the engine's real prefill speed — by design, the UI
  // labels it as a lower bound, not an engine rate.
  const promptTokens = (row.inputTokens ?? 0) + (row.cacheReadTokens ?? 0);
  const prefillTps = ttft !== null && ttft > 0 && promptTokens > 0 ? promptTokens / ttft : null;

  // When no token-advancing frame was observed, close the window at the
  // completion moment; the window still bounds the decode work.
  const decodeEnd = lastTs ?? endTs;
  const decode = row.stream && firstTs !== null && decodeEnd !== null && decodeEnd > firstTs
    ? (decodeEnd - firstTs) / 1000
    : null;

  const outputTokens = row.outputTokens ?? 0;
  const decodeTps = row.stream && decode !== null && decode > 0 && outputTokens > 0
    ? outputTokens / decode
    : null;

  return {
    duration,
    ttft,
    decode,
    prefillTps,
    decodeTps,
    metricsAvailable: endTs !== null,
  };
}
