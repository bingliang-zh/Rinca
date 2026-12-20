import { describe, expect, it } from 'vitest';
import { computeRequestMetrics, type RequestMetricsInput } from '../src/requestMetrics';

const T0 = 1_700_000_000_000;

function base(over: Partial<RequestMetricsInput> = {}): RequestMetricsInput {
  return {
    timestamp: T0,
    stream: true,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    ...over,
  };
}

describe('computeRequestMetrics', () => {
  it('computes streaming duration, token windows, and rates', () => {
    const m = computeRequestMetrics(base({
      endTs: T0 + 9800,
      firstTokenTs: T0 + 210,
      lastTokenTs: T0 + 9400,
      inputTokens: 1024,
      outputTokens: 500,
      cacheReadTokens: 100,
    }));
    expect(m).toEqual({
      duration: 9.8,
      ttft: 0.21,
      decode: 9.19,
      prefillTps: 1124 / 0.21,
      decodeTps: 500 / 9.19,
      metricsAvailable: true,
    });
  });

  it('closes the decode window at completion when the last token frame was lost', () => {
    const m = computeRequestMetrics(base({
      endTs: T0 + 5000,
      firstTokenTs: T0 + 200,
      inputTokens: 100,
      outputTokens: 300,
    }));
    expect(m).toMatchObject({ ttft: 0.2, decode: 4.8, prefillTps: 500, decodeTps: 300 / 4.8 });
  });

  it('falls back to legacy duration while marking derived metrics unavailable', () => {
    expect(computeRequestMetrics(base({ durationMs: 1234 }))).toEqual({
      duration: 1.234,
      ttft: null,
      decode: null,
      prefillTps: null,
      decodeTps: null,
      metricsAvailable: false,
    });
  });

  it('does not derive token metrics for non-streaming or frameless requests', () => {
    const nullMetrics = {
      ttft: null,
      decode: null,
      prefillTps: null,
      decodeTps: null,
    };
    expect(computeRequestMetrics(base({ stream: false, endTs: T0 + 2500 }))).toMatchObject(nullMetrics);
    expect(computeRequestMetrics(base({ endTs: T0 + 800 }))).toMatchObject(nullMetrics);
  });

  it('returns null rates when a window or token count is unavailable', () => {
    const missingOutput = computeRequestMetrics(base({ endTs: T0 + 1000, firstTokenTs: T0 + 400, lastTokenTs: T0 + 900 }));
    expect(missingOutput.decodeTps).toBeNull();
    const zeroTtft = computeRequestMetrics(base({ endTs: T0 + 1000, firstTokenTs: T0, lastTokenTs: T0 }));
    expect(zeroTtft).toMatchObject({ prefillTps: null, decode: null });
  });
});
