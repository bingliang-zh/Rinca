// Internal engine-specific telemetry belongs only to compat.
const FRESHNESS_MS = 15_000;
export interface InferenceRate {
  value: number;
  basis: 'sliding-window' | 'active-slot-mean' | 'engine-prefill-mean' | 'health-counter-window' | 'completed-window-uncached' | 'completed-request';
  measuredAt: number;
}
export interface InferenceMeasurement {
  backend: 'strata' | 'tensorfold'; models: string[]; contextLength: number | null;
  phase: 'idle' | 'unloaded' | 'prefilling' | 'decoding' | 'mixed' | 'unknown';
  running: number | null; runningBasis: 'engine' | 'occupied-slots' | 'solo-state' | 'scheduler' | 'health-inflight' | null;
  queued: number | null; capacity: number | null; decode: InferenceRate | null; prefill: InferenceRate | null;
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): ObjectValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : null;
}
function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
function count(value: unknown): number | null {
  const n = number(value);
  return n !== null && Number.isSafeInteger(n) ? n : null;
}
function positiveCount(value: unknown): number | null {
  const n = count(value);
  return n !== null && n > 0 ? n : null;
}
function modelName(value: unknown): string[] {
  return typeof value === 'string' && value.trim() && value.length <= 256 && !/[\x00-\x1f]/.test(value)
    ? [value] : [];
}
function rate(value: unknown, basis: InferenceRate['basis'], at: number): InferenceRate | null {
  const n = number(value);
  return n === null ? null : { value: n, basis, measuredAt: at };
}
function phase(prefilling: boolean, decoding: boolean): InferenceMeasurement['phase'] {
  return prefilling && decoding ? 'mixed' : prefilling ? 'prefilling' : decoding ? 'decoding' : 'idle';
}

function completedStrataRates(requests: unknown, sampledAt: number): Pick<InferenceMeasurement, 'decode' | 'prefill'> {
  if (!Array.isArray(requests)) return { decode: null, prefill: null };
  for (const value of requests.slice(0, 16)) {
    const item = object(value);
    if (!item) continue;
    const time = number(item.time);
    const duration = number(item.duration_s);
    if (time === null || duration === null) continue;
    const measuredAt = (time + duration) * 1000;
    if (measuredAt > sampledAt + 10_000 || sampledAt - measuredAt > 5 * 60_000) continue;
    const promptMs = number(item.prompt_ms);
    const promptRead = number(item.prompt_read);
    const promptTotal = number(item.prompt_tokens);
    const reused = number(item.reused) ?? 0;
    const uncachedPrompt = promptRead ?? (promptTotal === null ? null : Math.max(0, promptTotal - reused));
    const prefill = promptMs !== null && promptMs > 0 && uncachedPrompt !== null && uncachedPrompt > 0
      ? rate(uncachedPrompt * 1000 / promptMs, 'completed-request', measuredAt) : null;
    const decode = rate(item.decode_tok_s, 'completed-request', measuredAt);
    if (prefill || decode) return { prefill, decode };
  }
  return { decode: null, prefill: null };
}

/** Whitelist live and recent completed-request fields; request content is never read. */
export function parseStrataMetrics(raw: unknown, at: number): InferenceMeasurement | null {
  const data = object(raw);
  const engine = object(data?.engine);
  const live = object(data?.live);
  if (!engine || !live || !['idle', 'unloaded', 'reading', 'generating'].includes(String(live.state))) return null;
  const hasSlots = Object.hasOwn(live, 'slots');
  const hasBatch = hasSlots || Object.hasOwn(live, 'parallel') || Object.hasOwn(live, 'replicas');
  const slots = Array.isArray(live.slots) ? live.slots.map(object) : null;
  const validSlots = slots !== null && slots.every((s) => s && ['idle', 'reading', 'decoding'].includes(String(s.state)));
  const reading = validSlots ? slots.filter((s) => s?.state === 'reading') : [];
  const decoding = validSlots ? slots.filter((s) => s?.state === 'decoding') : [];
  const outside = count(live.outside_slots);
  const solo = !hasBatch;
  const unloaded = live.state === 'unloaded';
  const prefillActive = !unloaded && (reading.length > 0 || live.state === 'reading');
  const decodeActive = !unloaded && (decoding.length > 0 || live.state === 'generating');
  let running = count(live.running);
  let runningBasis: InferenceMeasurement['runningBasis'] = running === null ? null : 'engine';
  if (running === null && validSlots && (!Object.hasOwn(live, 'outside_slots') || outside === 0)) {
    running = reading.length + decoding.length;
    runningBasis = 'occupied-slots';
  } else if (running === null && solo) {
    running = prefillActive || decodeActive ? 1 : 0;
    runningBasis = 'solo-state';
  }
  // An unrecognized batch/replica shape cannot authorize solo-derived rates.
  const supportedShape = solo || (validSlots && !Object.hasOwn(live, 'replicas'));
  const recent = completedStrataRates(data?.requests, at);
  let decode: InferenceRate | null = null;
  if (supportedShape && decodeActive) {
    if (live.state === 'generating') decode = rate(live.tok_s, 'sliding-window', at);
    if (!decode && decoding.length > 0 && (!Object.hasOwn(live, 'outside_slots') || outside === 0)
      && decoding.every((s) => number(s?.tok_s) !== null)) {
      decode = rate(decoding.reduce((sum, s) => sum + (number(s?.tok_s) ?? 0), 0), 'active-slot-mean', at);
    }
  }
  const promptRead = number(live.prompt_read);
  const promptTotal = number(live.prompt_total);
  const outsideReading = outside !== null && outside > 0 && promptRead !== null && promptRead > 0
    && promptTotal !== null && promptTotal > promptRead;
  const prefill = supportedShape && prefillActive && live.state === 'reading'
    && (solo || reading.length > 0 || outsideReading)
    ? rate(live.prefill_tok_s_mean, 'engine-prefill-mean', at) : null;
  decode ??= recent.decode;
  return {
    backend: 'strata', models: modelName(engine.model), contextLength: positiveCount(engine.max_context),
    phase: unloaded ? 'unloaded' : supportedShape ? phase(prefillActive, decodeActive) : 'unknown',
    running, runningBasis, queued: count(live.queued), capacity: positiveCount(live.parallel) ?? (solo ? 1 : null),
    decode, prefill: prefill ?? recent.prefill,
  };
}

interface TensorFoldBaseline {
  at: number;
  completion: number | null;
  completionSource: 'health' | 'combined' | null;
  prompt: number | null;
  cached: number | null;
  prefillSeconds: number | null;
}

/** Ambiguous repeated/labeled gauges stay unknown; do not sum scheduler aliases. */
function gauge(text: string, names: string[]): number | null {
  for (const name of names) {
    const values: number[] = [];
    let ambiguous = false;
    for (const line of text.split('\n')) {
      const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^\n]*\})?\s+(\S+)(?:\s+\S+)?\s*$/.exec(line);
      if (!match || match[1] !== name) continue;
      const value = number(Number(match[3]));
      if (match[2] || value === null || !Number.isSafeInteger(value)) ambiguous = true;
      else values.push(value);
    }
    if (ambiguous || values.length > 1) return null;
    if (values.length === 1) return values[0];
  }
  return null;
}


/** Unlabelled Prometheus scalar; reject ambiguous or non-finite readings. */
function metricValue(text: string, names: readonly string[]): number | null {
  for (const name of names) {
    const values = text.split('\n').filter(line => line.startsWith(name + ' ')).map(line => Number(line.slice(name.length).trim()));
    if (values.length === 1 && Number.isFinite(values[0]) && values[0] >= 0) return values[0];
    if (values.length > 1) return null;
  }
  return null;
}

export function parseTensorFoldMetrics(text: string, raw: unknown, at: number, previous: TensorFoldBaseline | null): {
  measurement: InferenceMeasurement;
  baseline: TensorFoldBaseline;
} | null {
  if (!/^tensorfold:/m.test(text)) return null;
  const h = object(raw) ?? {};
  const streams = object(h.streams);
  const decoding = count(streams?.decoding);
  const prefilling = count(streams?.prefilling);
  const running = gauge(text, ['tensorfold:requests_running', 'tensorfold:num_requests_running']);
  const healthCompletion = number(h.completion_tokens_total);
  const completed = metricValue(text, ['tensorfold:generation_tokens_total']);
  const live = metricValue(text, ['tensorfold:generation_tokens_running']);
  // Native TensorFold reports completed tokens and tokens in active streams
  // separately. Together they form the live cumulative token count.
  const completion = healthCompletion ?? (completed !== null && live !== null ? completed + live : null);
  const completionSource = healthCompletion !== null ? 'health' : completion !== null ? 'combined' : null;
  const baseline: TensorFoldBaseline = {
    at, completion, completionSource, prompt: number(h.prompt_tokens_total) ?? metricValue(text, ['tensorfold:prompt_tokens_total']),
    cached: number(h.cached_tokens_total) ?? metricValue(text, ['tensorfold:prompt_tokens_cached_total', 'tensorfold:cached_tokens_total']),
    prefillSeconds: number(h.prefill_seconds_total) ?? metricValue(text, ['tensorfold:request_prefill_seconds_sum', 'tensorfold:prefill_seconds_total']),
  };
  const counters = ['completion', 'prompt', 'cached', 'prefillSeconds'] as const;
  const validWindow = previous !== null && at > previous.at && at - previous.at <= FRESHNESS_MS
    && counters.every((key) => baseline[key] === null || previous[key] === null || baseline[key]! >= previous[key]!);
  let decode: InferenceRate | null = null;
  let prefill: InferenceRate | null = null;
  if (validWindow) {
    if (baseline.completion !== null && previous.completion !== null && baseline.completionSource === previous.completionSource) {
      decode = rate((baseline.completion - previous.completion) / ((at - previous.at) / 1000),
        baseline.completionSource === 'health' ? 'health-counter-window' : 'sliding-window', at);
    }
    if (baseline.prompt !== null && previous.prompt !== null && baseline.cached !== null && previous.cached !== null
      && baseline.prefillSeconds !== null && previous.prefillSeconds !== null) {
      const tokens = (baseline.prompt - previous.prompt) - (baseline.cached - previous.cached);
      const seconds = baseline.prefillSeconds - previous.prefillSeconds;
      if (tokens >= 0 && seconds > 0) prefill = rate(tokens / seconds, 'completed-window-uncached', at);
    }
  }
  return {
    measurement: {
      backend: 'tensorfold', models: [], contextLength: positiveCount(h.context_length),
      phase: (prefilling ?? 0) > 0 || (decoding ?? 0) > 0 || (prefilling === 0 && decoding === 0)
        ? phase((prefilling ?? 0) > 0, (decoding ?? 0) > 0) : 'unknown',
      running: running ?? count(h.requests_running), runningBasis: running !== null ? 'scheduler'
        : count(h.requests_running) !== null ? 'health-inflight' : null,
      queued: gauge(text, ['tensorfold:requests_waiting', 'tensorfold:num_requests_waiting']),
      capacity: positiveCount(streams?.max) ?? positiveCount(h.max_batch_size), decode, prefill,
    }, baseline,
  };
}

type RateKind = 'decode' | 'prefill';
export class MetricsWindow {
  private samples: Record<RateKind, { at: number; value: number }[]> = { decode: [], prefill: [] };
  private bases: Record<RateKind, InferenceRate['basis'] | null> = { decode: null, prefill: null };
  private last: Record<RateKind, InferenceRate | null> = { decode: null, prefill: null };
  update(kind: RateKind, reading: InferenceRate | null, now: number, wall: number) {
    let samples = this.samples[kind].filter(sample => now - sample.at <= 60_000 && sample.at <= now);
    const previous = this.last[kind];
    const valid = reading && Number.isFinite(reading.value) && reading.value >= 0
      && Number.isFinite(reading.measuredAt) && reading.measuredAt >= 0 && reading.measuredAt <= wall
      && (!previous || reading.measuredAt >= previous.measuredAt);
    if (valid) {
      if (reading.basis !== this.bases[kind]) { samples = []; this.bases[kind] = reading.basis; }
      this.last[kind] = { ...reading };
      const age = wall - reading.measuredAt;
      if (age <= 60_000) samples.push({ at: now - age, value: reading.value });
    }
    // Bound memory even if a caller invokes update more frequently than expected.
    if (samples.length > 61) samples = samples.slice(-61);
    this.samples[kind] = samples;
    const last = this.last[kind];
    return { tokens_per_second: last?.value ?? null, peak_60_seconds: samples.length ? Math.max(...samples.map(x => x.value)) : null,
      basis: last?.basis ?? null,
      measured_at: last ? new Date(last.measuredAt).toISOString() : null };
  }
}
