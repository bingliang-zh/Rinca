import { describe, expect, it } from 'vitest';
import { fromJson } from '@bufbuild/protobuf';
import { createValidator } from '@bufbuild/protovalidate';
import { InferenceMetricsSchema } from '@hub/proto/gen/hub/telemetry/v1/inference_metrics_pb';
import { parseTensorFoldMetrics } from '../../deploy/engine-compat/telemetry';
import { parseUnifiedMetrics } from '../src/inferenceMonitor';

/**
 * The cross-implementation conformance gate for the /metrics contract
 * (proto/hub/telemetry/v1/inference_metrics.proto): whatever the engine-compat
 * producer serves must parse and validate as the shared message, and the Hub
 * consumer must accept the same document. The gauge() regression (a Go port
 * bug that silently forced running_basis to health-inflight) was invisible
 * until a real engine answered; this test fails in CI instead.
 */

const validator = createValidator();

// A realistic TensorFold engine boundary: the Prometheus text the engine
// serves at /metrics plus the health JSON the compat layer reads alongside.
const ENGINE_METRICS_TEXT = [
  '# HELP tensorfold:requests_running Requests in prefill or decode.',
  '# TYPE tensorfold:requests_running gauge',
  'tensorfold:requests_running 0',
  '# TYPE tensorfold:requests_waiting gauge',
  'tensorfold:requests_waiting 0',
  'tensorfold:prompt_tokens_total 24829503',
  'tensorfold:generation_tokens_total 26703',
].join('\n');
const ENGINE_HEALTH = {
  backend: 'tensorfold', context_length: 1048576, streams: { max: 4, decoding: 0, prefilling: 0 },
  requests_running: 0, prompt_tokens_total: 24829503, completion_tokens_total: 26703,
  cached_tokens_total: 1200, prefill_seconds_total: 30,
};

const at = Date.parse('2026-12-14T11:10:38.423Z');

/** Serves exactly the document shape compat.ts builds from a measurement. */
function serve(result: ReturnType<typeof parseTensorFoldMetrics>): Record<string, unknown> {
  if (!result?.measurement) throw new Error('nil measurement');
  const m = result.measurement;
  return {
    version: 1, backend: m.backend, backend_label: 'TensorFold',
    sampled_at: new Date(at).toISOString(), phase: m.phase,
    running: m.running, running_basis: m.runningBasis, queued: m.queued, capacity: m.capacity,
    decode: m.decode && { tokens_per_second: m.decode.value, peak_60_seconds: null,
      basis: m.decode.basis, measured_at: new Date(m.decode.measuredAt).toISOString() },
    prefill: m.prefill && { tokens_per_second: m.prefill.value, peak_60_seconds: null,
      basis: m.prefill.basis, measured_at: new Date(m.prefill.measuredAt).toISOString() },
  };
}

function assertContract(document: Record<string, unknown>): void {
  // null ≡ absent for optional scalars on this wire.
  const normalize = (value: Record<string, unknown>) => {
    const result = { ...value };
    for (const key of ['backend_label', 'running', 'running_basis', 'queued', 'capacity']) {
      if (result[key] === null) delete result[key];
    }
    for (const key of ['decode', 'prefill']) {
      if (result[key] && typeof result[key] === 'object') {
        const rate = { ...(result[key] as Record<string, unknown>) };
        for (const rateKey of ['tokens_per_second', 'peak_60_seconds', 'basis', 'measured_at']) {
          if (rate[rateKey] === null) delete rate[rateKey];
        }
        result[key] = rate;
      }
    }
    return result;
  };
  const message = fromJson(InferenceMetricsSchema, normalize(document) as never, { ignoreUnknownFields: true });
  const validation = validator.validate(InferenceMetricsSchema, message);
  expect(validation.kind, JSON.stringify(validation.kind === 'invalid' ? validation.violations.map(v => v.message) : [])).toBe('valid');
}

describe('telemetry contract conformance', () => {
  it('the engine-compat producer serves a document that satisfies the shared proto contract', () => {
    const served = serve(parseTensorFoldMetrics(ENGINE_METRICS_TEXT, ENGINE_HEALTH, at, null));
    assertContract(served);
    // The scheduler gauges must reach the contract: the gauge() port once
    // dropped them, forcing every document onto the health-inflight basis.
    expect(served.running).toBe(0);
    expect(served.running_basis).toBe('scheduler');
    expect(served.queued).toBe(0);
  });

  it('the Hub consumer accepts the same document', () => {
    // The sampler ticks every second: the first sample establishes the
    // counter baseline (no rates yet), the second carries them.
    const first = parseTensorFoldMetrics(ENGINE_METRICS_TEXT, ENGINE_HEALTH, at, null);
    const progressed = { ...ENGINE_HEALTH, completion_tokens_total: 26703 + 50,
      prompt_tokens_total: 24829503 + 100, cached_tokens_total: 1200 + 30, prefill_seconds_total: 30.5 };
    const served = serve(parseTensorFoldMetrics(ENGINE_METRICS_TEXT, progressed, at + 1000, first!.baseline));
    const parsed = parseUnifiedMetrics({ ...served, sampled_at: new Date(at + 1000).toISOString() });
    expect(parsed).not.toBeNull();
    expect(parsed!.measurement).toMatchObject({
      backend: 'tensorfold', phase: 'idle', running: 0, runningBasis: 'scheduler',
      queued: 0, capacity: 4,
    });
  });

  it('an unknown running basis fails the contract instead of passing silently', () => {
    const served = serve(parseTensorFoldMetrics(ENGINE_METRICS_TEXT, ENGINE_HEALTH, at, null));
    expect(() => assertContract({ ...served, running_basis: 'made-up' })).toThrow();
  });
});
