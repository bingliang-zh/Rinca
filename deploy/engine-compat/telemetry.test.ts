import { describe, expect, it } from 'vitest';
import { MetricsWindow, parseTensorFoldMetrics, parseStrataMetrics } from './telemetry';

describe('compat unified telemetry', () => {
  it('keeps separate 60-second rolling peaks and clears them when the basis changes', () => {
    const window = new MetricsWindow();
    const rate = (value: number, basis = 'sliding-window', measuredAt = 1000) => ({ value, basis, measuredAt });
    expect(window.update('decode', rate(50), 1000, 1000).peak_60_seconds).toBe(50);
    expect(window.update('decode', rate(70, 'sliding-window', 2000), 2000, 2000).peak_60_seconds).toBe(70);
    expect(window.update('decode', null, 61001, 61001).peak_60_seconds).toBe(70);
    expect(window.update('decode', null, 62001, 62001).peak_60_seconds).toBeNull();
    window.update('decode', rate(60, 'sliding-window', 63000), 63000, 63000);
    expect(window.update('decode', rate(10, 'completed-request', 64000), 64000, 64000).peak_60_seconds).toBe(10);
    expect(window.update('prefill', null, 64000, 64000).peak_60_seconds).toBeNull();
    expect(window.update('prefill', rate(30, 'completed-request', 1000), 64000, 64000).peak_60_seconds).toBeNull();
  });

  it('retains the last prefill reading and timestamp independently of peak expiry', () => {
    const window = new MetricsWindow();
    const reading = { value: 463.5, basis: 'completed-window-uncached' as const, measuredAt: 1000 };
    window.update('prefill', reading, 1000, 1000);
    expect(window.update('prefill', null, 2000, 2000)).toEqual({
      tokens_per_second: 463.5, basis: reading.basis, measured_at: new Date(1000).toISOString(), peak_60_seconds: 463.5,
    });
    expect(window.update('prefill', null, 62000, 62000)).toMatchObject({
      tokens_per_second: 463.5, measured_at: new Date(1000).toISOString(), peak_60_seconds: null,
    });
    window.update('prefill', { ...reading, value: NaN, measuredAt: 63000 }, 63000, 63000);
    window.update('prefill', { ...reading, value: 1, measuredAt: 500 }, 64000, 64000);
    expect(window.update('prefill', null, 65000, 65000).tokens_per_second).toBe(463.5);
    expect(window.update('prefill', { ...reading, value: 0, measuredAt: 66000 }, 66000, 66000))
      .toMatchObject({ tokens_per_second: 0, peak_60_seconds: 0, measured_at: new Date(66000).toISOString() });
    expect(window.update('decode', null, 66000, 66000).tokens_per_second).toBeNull();
  });

  it('preserves unknown activity and rejects resets and old windows', () => {
    const text = 'tensorfold:requests_running 1\ntensorfold:requests_waiting 2\n';
    const health = { completion_tokens_total: 100, streams: { prefilling: 0 } };
    const first = parseTensorFoldMetrics(text, health, 1000, null)!;
    expect(first.measurement).toMatchObject({ phase: 'unknown', running: 1, queued: 2, decode: null });
    expect(parseTensorFoldMetrics(text, { ...health, completion_tokens_total: 5 }, 2000, first.baseline)?.measurement.decode).toBeNull();
    expect(parseTensorFoldMetrics(text, { ...health, completion_tokens_total: 200 }, 17000, first.baseline)?.measurement.decode).toBeNull();
    expect(parseTensorFoldMetrics(text, { streams: { prefilling: 0, decoding: 0 } }, 2000, null)?.measurement.phase).toBe('idle');
    expect(parseTensorFoldMetrics('vllm:requests_running 1', health, 1000, null)).toBeNull();
  });

  it('normalizes both native sources without confusing completed generation with live decode', () => {
    const strata = parseStrataMetrics({ engine: { model: 'm' }, live: { state: 'generating', tok_s: 42 } }, 1000);
    expect(strata).toMatchObject({ backend: 'strata', phase: 'decoding', decode: { value: 42 } });
    const text = 'tensorfold:requests_running 1\ntensorfold:generation_tokens_total 100\n';
    const first = parseTensorFoldMetrics(text, { status: 'ok', backend: 'cuda', completion_tokens_total: 10 }, 1000, null)!;
    const second = parseTensorFoldMetrics(text.replace('100', '500'), { status: 'ok', backend: 'cuda', completion_tokens_total: 20 }, 2000, first.baseline)!;
    expect(second.measurement).toMatchObject({ backend: 'tensorfold', running: 1, decode: { value: 10 } });
    const missing = parseTensorFoldMetrics(text, null, 3000, null)!;
    expect(missing.measurement).toMatchObject({ running: 1, decode: null });
    const native = (done: number, live: number) => `tensorfold:requests_running 1\ntensorfold:generation_tokens_total ${done}\ntensorfold:generation_tokens_running ${live}\n`;
    const a = parseTensorFoldMetrics(native(100, 10), null, 1000, null)!;
    const b = parseTensorFoldMetrics(native(100, 30), null, 2000, a.baseline)!;
    expect(b.measurement.decode).toMatchObject({ value: 20, basis: 'sliding-window' });
    const c = parseTensorFoldMetrics(native(130, 10), null, 3000, b.baseline)!;
    expect(c.measurement.decode).toMatchObject({ value: 10 });
  });
});

const strata = (live = {}) => ({
  engine: { model: 'served-model', max_context: 262144 },
  live: { state: 'idle', queued: 0, ...live },
  totals: { output_tokens: 999999 }, requests: [{ prompt: 'PRIVATE PROMPT' }],
});

describe('Strata measurements', () => {
  it('uses solo states, preserves unknowns, and never exposes request history', () => {
    expect(parseStrataMetrics(strata(), 1000)).toMatchObject({
      backend: 'strata', phase: 'idle', running: 0, queued: 0, capacity: 1, decode: null, prefill: null,
    });
    const reading = parseStrataMetrics(strata({ state: 'reading', queued: 2, prefill_tok_s_mean: 1200 }), 2000);
    expect(reading).toMatchObject({ phase: 'prefilling', running: 1, queued: 2,
      prefill: { value: 1200, basis: 'engine-prefill-mean', measuredAt: 2000 } });
    expect(JSON.stringify(reading)).not.toMatch(/PRIVATE|requests|output_tokens/);
    expect(parseStrataMetrics(strata({ state: 'generating', queued: null, tok_s: 65, prefill_tok_s_mean: 1200 }), 3000))
      .toMatchObject({ phase: 'decoding', queued: null, prefill: null, decode: { value: 65, basis: 'sliding-window' } });
    expect(parseStrataMetrics(strata({ state: 'unloaded' }), 1000)).toMatchObject({ phase: 'unloaded', running: 0 });
  });

  it('keeps safe rates from the latest recent completed request while idle', () => {
    const result = parseStrataMetrics({ ...strata(), requests: [{ time: 1, duration_s: 2, prompt_tokens: 100,
      reused: 20, prompt_ms: 1000, decode_tok_s: 48, output_tokens: 96, prompt: 'PRIVATE' }] }, 4000)!;
    expect(result).toMatchObject({ phase: 'idle', prefill: { value: 80, basis: 'completed-request', measuredAt: 3000 },
      decode: { value: 48, basis: 'completed-request', measuredAt: 3000 } });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|requests|output_tokens/);
    expect(parseStrataMetrics({ ...strata(), requests: [{ decode_tok_s: 48 }] }, 4000)?.decode).toBeNull();
    expect(parseStrataMetrics({ ...strata(), requests: [{ time: 1, duration_s: 2, prompt_tokens: 100,
      prompt_ms: 1000, decode_tok_s: 48 }] }, 400_000)?.prefill).toBeNull();
  });

  it('handles batch occupancy and complete slot means without adding overlapping queues', () => {
    const live = { state: 'reading', parallel: 4, running: 3, queued: 2, waiting: 8, admitting: 9,
      slots: [{ state: 'reading' }, { state: 'decoding', tok_s: 20 }, { state: 'decoding', tok_s: 30 }, { state: 'idle' }],
      prefill_tok_s_mean: 900 };
    expect(parseStrataMetrics(strata(live), 1000)).toMatchObject({ running: 3, queued: 2, capacity: 4,
      phase: 'mixed', decode: { value: 50, basis: 'active-slot-mean' }, prefill: { value: 900 } });
    expect(parseStrataMetrics(strata({ ...live, running: null }), 1000)).toMatchObject({ running: 3, runningBasis: 'occupied-slots' });
    expect(parseStrataMetrics(strata({ ...live, outside_slots: 1 }), 1000)?.decode).toBeNull();
    expect(parseStrataMetrics(strata({ ...live, slots: [{ state: 'decoding', tok_s: null }] }), 1000)?.decode).toBeNull();
    expect(parseStrataMetrics(strata({ ...live, state: 'generating', tok_s: 80 }), 1000)?.decode)
      .toMatchObject({ value: 80, basis: 'sliding-window' });
    expect(parseStrataMetrics(strata({ state: 'reading', parallel: 4 }), 1000))
      .toMatchObject({ running: null, capacity: 4, decode: null, prefill: null });
    expect(parseStrataMetrics(strata({ state: 'reading', slots: 'broken', tok_s: 1 }), 1000)?.running).toBeNull();
    expect(parseStrataMetrics(strata({ state: 'generating', replicas: [{ state: 'generating' }] }), 1000)?.running).toBeNull();
    expect(parseStrataMetrics({ live: {} }, 1000)).toBeNull();
  });
});
