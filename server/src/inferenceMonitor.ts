import { createHash } from 'node:crypto';
import { fromJson } from '@bufbuild/protobuf';
import type { JsonValue } from '@bufbuild/protobuf';
import { createValidator } from '@bufbuild/protovalidate';
// Generated from proto/hub/telemetry/v1/inference_metrics.proto — the single
// source of truth for the /metrics wire contract. The generated descriptor and
// its protovalidate rules replace the hand-maintained phase/basis lists.
import { InferenceMetricsSchema } from '@hub/proto/gen/hub/telemetry/v1/inference_metrics_pb';

const INTERVAL_MS = 5_000;
const TIMEOUT_MS = 3_000;
const FRESHNESS_MS = 15_000;
const METADATA_MS = 60_000;
const MAX_BYTES = 1024 * 1024;

/** Server-only transport input. Never serialize this object to an Admin response. */
export interface InferenceEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  targetIds: string[];
}

export interface InferenceRate {
  value: number;
  basis: 'sliding-window' | 'active-slot-mean' | 'engine-prefill-mean'
    | 'health-counter-window' | 'completed-window-uncached' | 'completed-request';
  measuredAt: number;
}

export interface InferenceMeasurement {
  backend: string;
  backendLabel?: string;
  models: string[];
  contextLength: number | null;
  phase: 'idle' | 'unloaded' | 'prefilling' | 'decoding' | 'mixed' | 'unknown';
  running: number | null;
  runningBasis: 'engine' | 'occupied-slots' | 'solo-state' | 'scheduler' | 'health-inflight' | null;
  queued: number | null;
  capacity: number | null;
  decode: InferenceRate | null;
  prefill: InferenceRate | null;
  decodePeak: number | null;
  prefillPeak: number | null;
}

type ErrorCode = 'unavailable' | 'timeout' | 'response_too_large' | 'invalid_json' | 'unsupported_backend';
export interface InferenceSlot extends Omit<InferenceMeasurement, 'backend'> {
  endpointId: string;
  endpointName: string;
  targetIds: string[];
  backend: InferenceMeasurement['backend'] | null;
  state: 'pending' | 'disabled' | 'fresh' | 'stale' | 'unavailable' | 'unsupported';
  errorCode: ErrorCode | null;
  sampledAt: number | null;
  lastAttemptAt: number | null;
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

/** Validate only the common compat wire protocol; engine-native formats are not accepted. */
const telemetryValidator = createValidator();

/** Explicit nulls mean "unknown" on this wire; protobuf JSON treats them as absent. */
function withoutExplicitNulls(value: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const result = { ...value };
  for (const key of keys) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

const MEASUREMENT_NULLABLE_KEYS = ['backend_label', 'running', 'running_basis', 'queued', 'capacity'];
const RATE_NULLABLE_KEYS = ['tokens_per_second', 'peak_60_seconds', 'basis', 'measured_at'];

export function parseUnifiedMetrics(raw: unknown): { measurement: InferenceMeasurement; sampledAt: number } | null {
  const data = object(raw);
  if (!data || data.version !== 1 || typeof data.backend !== 'string' || !data.backend || data.backend.length > 64
    || typeof data.sampled_at !== 'string') return null;
  const sampledAt = Date.parse(data.sampled_at);
  if (!Number.isFinite(sampledAt)) return null;
  // The contract (proto/hub/telemetry/v1/inference_metrics.proto) owns the
  // shape and the phase/basis value sets; parse + validate against it instead
  // of hand-maintained lists. Engine-native formats are not accepted.
  let message;
  try {
    const normalized: Record<string, unknown> = {
      ...withoutExplicitNulls(data, MEASUREMENT_NULLABLE_KEYS),
      ...('decode' in data && object(data.decode)
        ? { decode: withoutExplicitNulls(object(data.decode)!, RATE_NULLABLE_KEYS) } : {}),
      ...('prefill' in data && object(data.prefill)
        ? { prefill: withoutExplicitNulls(object(data.prefill)!, RATE_NULLABLE_KEYS) } : {}),
    };
    message = fromJson(InferenceMetricsSchema, normalized as JsonValue, { ignoreUnknownFields: true });
  } catch {
    return null;
  }
  const validation = telemetryValidator.validate(InferenceMetricsSchema, message);
  if (validation.kind !== 'valid') return null;
  if (message.version !== 1) return null;
  const mapRate = (rate: typeof message.decode): { value: InferenceRate | null; peak: number | null } | null => {
    // An absent or null rate object is invalid on this wire (producers always
    // include both keys), matching the previous behavior.
    if (rate === undefined) return null;
    const peak = rate.peak60Seconds ?? null;
    if (rate.tokensPerSecond === undefined) {
      if (rate.measuredAt !== undefined || (peak !== null && rate.basis === undefined)) return null;
      return { value: null, peak };
    }
    if (rate.basis === undefined) return null;
    const measuredAt = Date.parse(rate.measuredAt ?? '');
    if (!Number.isFinite(measuredAt) || measuredAt > sampledAt + 10_000) return null;
    // The protovalidate `in` rule on the field guarantees the value is one of
    // the union members below.
    return { value: { value: rate.tokensPerSecond, basis: rate.basis as InferenceRate['basis'], measuredAt }, peak };
  };
  const decode = mapRate(message.decode);
  const prefill = mapRate(message.prefill);
  if (!decode || !prefill) return null;
  const backendLabel = typeof message.backendLabel === 'string' && message.backendLabel.trim()
    ? message.backendLabel : undefined;
  return { sampledAt, measurement: { backend: message.backend, ...(backendLabel ? { backendLabel } : {}), models: [], contextLength: null,
    phase: message.phase as InferenceMeasurement['phase'], running: message.running ?? null,
    runningBasis: (message.runningBasis ?? null) as InferenceMeasurement['runningBasis'],
    queued: message.queued ?? null, capacity: message.capacity ?? null,
    decode: decode.value, prefill: prefill.value, decodePeak: decode.peak, prefillPeak: prefill.peak } };
}

class CollectionError extends Error {
  constructor(readonly code: ErrorCode) { super(code); }
}
function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new CollectionError('invalid_json'); }
}
function transportIdentity(endpoint: InferenceEndpoint): string {
  return createHash('sha256').update(JSON.stringify([endpoint.baseUrl, endpoint.apiKey])).digest('hex');
}
function paths(baseUrl: string): { metrics: string; models: string } {
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new CollectionError('unavailable');
  url.search = '';
  url.hash = '';
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  const path = (suffix: string) => { const result = new URL(url); result.pathname = `${prefix}${suffix}`; return result.href; };
  return { metrics: path('/metrics'), models: path('/v1/models') };
}
interface Metadata { models: string[]; contextLength: number | null; at: number }
interface Entry {
  identity: string;
  measurement: InferenceMeasurement | null;
  metadata: Metadata | null;
  metadataAttemptAt: number | null;
  sampledAt: number | null;
  lastAttemptAt: number | null;
  errorCode: ErrorCode | null;
}
const emptyMeasurements = {
  phase: 'unknown' as const, running: null, runningBasis: null, queued: null, capacity: null, decode: null, prefill: null, decodePeak: null, prefillPeak: null,
};

/** Independent, process-local sampler. Its memory is bounded by the current bound registry. */
export class InferenceMonitor {
  private cache = new Map<string, Entry>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private controllers = new Set<AbortController>();

  private reconcile(endpoints: InferenceEndpoint[]): InferenceEndpoint[] {
    const unique = [...new Map(endpoints.filter((e) => e.targetIds.length > 0).map((e) => [e.id, e])).values()];
    const active = new Set(unique.filter((e) => e.enabled).map((e) => e.id));
    for (const [id, entry] of this.cache) {
      const endpoint = unique.find((e) => e.id === id);
      if (!active.has(id) || !endpoint || transportIdentity(endpoint) !== entry.identity) this.cache.delete(id);
    }
    return unique;
  }

  slots(endpoints: InferenceEndpoint[], now = Date.now()): InferenceSlot[] {
    return this.reconcile(endpoints).map((endpoint) => {
      const entry = this.cache.get(endpoint.id);
      const last = entry?.measurement;
      const state: InferenceSlot['state'] = !endpoint.enabled ? 'disabled' : !entry ? 'pending'
        : entry.errorCode === 'unsupported_backend' ? 'unsupported' : entry.errorCode ? 'unavailable'
          : entry.sampledAt === null ? 'pending' : now - entry.sampledAt > FRESHNESS_MS ? 'stale' : 'fresh';
      const metadata = entry?.metadata && now - entry.metadata.at < METADATA_MS ? entry.metadata : null;
      return {
        endpointId: endpoint.id, endpointName: endpoint.name, targetIds: [...endpoint.targetIds],
        backend: last?.backend ?? null, ...(last?.backendLabel ? { backendLabel: last.backendLabel } : {}), models: [...new Set([...(last?.models ?? []), ...(metadata?.models ?? [])])].slice(0, 32),
        contextLength: last?.contextLength ?? metadata?.contextLength ?? null,
        state, errorCode: entry?.errorCode ?? null, sampledAt: entry?.sampledAt ?? null, lastAttemptAt: entry?.lastAttemptAt ?? null,
        ...(state === 'fresh' && last ? { phase: last.phase, running: last.running, runningBasis: last.runningBasis,
          queued: last.queued, capacity: last.capacity, decode: last.decode && { ...last.decode }, prefill: last.prefill && { ...last.prefill }, decodePeak: last.decodePeak, prefillPeak: last.prefillPeak }
          : { ...emptyMeasurements,
            ...(state !== 'pending' && state !== 'disabled' && last
              ? { decode: last.decode && { ...last.decode }, prefill: last.prefill && { ...last.prefill } }
              : {}) }),
      };
    });
  }

  private async read(url: string, apiKey: string, fetcher: typeof fetch): Promise<string> {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    // Node's fetch rejects pending calls on abort in practice, but a dropped
    // rejection would silently void the sampler's hard bound; race every
    // await against the signal so TIMEOUT_MS is a guarantee, not a hope.
    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) reject(new CollectionError('timeout'));
      else controller.signal.addEventListener('abort', () => reject(new CollectionError('timeout')), { once: true });
    });
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await Promise.race([fetcher(url, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      }), aborted]);
      if (!response.ok) throw new CollectionError('unavailable');
      if (Number(response.headers.get('content-length')) > MAX_BYTES) throw new CollectionError('response_too_large');
      reader = response.body?.getReader();
      if (!reader) throw new CollectionError('unavailable');
      let size = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { value, done } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) throw new CollectionError('response_too_large');
        chunks.push(value);
      }
      return Buffer.concat(chunks).toString('utf8');
    } catch (error) {
      if (controller.signal.aborted) throw new CollectionError('timeout');
      throw error;
    } finally {
      clearTimeout(timer);
      // Cancel unread error/oversized bodies as well as successful exhausted streams.
      if (reader) void reader.cancel().catch(() => {});
      controller.abort();
      this.controllers.delete(controller);
    }
  }

  async sample(endpoints: InferenceEndpoint[], options: { fetch?: typeof fetch; now?: () => number } = {}): Promise<void> {
    const enabled = this.reconcile(endpoints).filter((e) => e.enabled);
    if (this.inFlight) return this.inFlight;
    const fetcher = options.fetch ?? fetch;
    const now = options.now ?? Date.now;
    this.inFlight = Promise.all(enabled.map(async (endpoint) => {
      let entry = this.cache.get(endpoint.id);
      if (!entry) {
        entry = { identity: transportIdentity(endpoint), measurement: null, metadata: null,
          metadataAttemptAt: null, sampledAt: null, lastAttemptAt: null, errorCode: null };
        this.cache.set(endpoint.id, entry);
      }
      const current = entry;
      current.lastAttemptAt = now();
      let metadataTask: Promise<void> = Promise.resolve();
      try {
        const urls = paths(endpoint.baseUrl);
        if (current.metadataAttemptAt === null || now() - current.metadataAttemptAt >= METADATA_MS) {
          current.metadataAttemptAt = now();
          metadataTask = this.read(urls.models, endpoint.apiKey, fetcher).then((text) => {
            const body = object(parseJson(text));
            const data = Array.isArray(body?.data) ? body.data.slice(0, 32).map(object) : [];
            current.metadata = { models: data.flatMap((model) => modelName(model?.id)),
              contextLength: data.length === 1 ? positiveCount(data[0]?.max_model_len ?? data[0]?.context_length) : null, at: now() };
          }).catch(() => { /* Optional metadata never invalidates engine measurements. */ });
        }
        const text = await this.read(urls.metrics, endpoint.apiKey, fetcher);
        const parsed = parseUnifiedMetrics(parseJson(text));
        if (!parsed) throw new CollectionError('unsupported_backend');
        if (parsed.sampledAt > now() + 10_000) throw new CollectionError('unavailable');
        current.measurement = parsed.measurement;
        current.sampledAt = parsed.sampledAt;
        current.errorCode = null;
      } catch (error) {
        current.errorCode = error instanceof CollectionError ? error.code : 'unavailable';
      }
      await metadataTask;
    })).then(() => {}).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  start(endpoints: () => InferenceEndpoint[]): void {
    if (this.timer) return;
    void this.sample(endpoints());
    this.timer = setInterval(() => void this.sample(endpoints()), INTERVAL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const controller of this.controllers) controller.abort();
    this.cache.clear();
  }
}
