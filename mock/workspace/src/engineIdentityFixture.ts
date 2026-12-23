import type { HardwareCurrentTarget, InferenceSlot } from '../../../web/admin/src/api';
import { deviceTarget } from './adminEngineDeviceFixture';

// Reduced responses, not recorded performance. Keep the wire spelling here;
// the story should never supply the card with the expected display label.
interface Probe {
  isLlm: boolean;
  endpoint: string;
  health?: { service?: string; backend?: string; context_length?: number; requests_running?: number };
  models?: { data: { id: string; owned_by?: string; meta?: { n_ctx: number }; max_model_len?: number }[] };
}

const endpoint = 'http://127.0.0.1:8080';
export const probes = {
  // Rebecca Basalt 0.10 /health and /v1/models; Spark2 TensorFold GLM /health and /v1/models.
  basalt: { isLlm: true, endpoint, health: { service: 'basalt' },
    models: { data: [{ id: 'qwen3.8-flash-next', owned_by: 'basalt', meta: { n_ctx: 262144 } }] } },
  tensorfold: { isLlm: true, endpoint, health: { backend: 'tensorfold', context_length: 131072, requests_running: 1 },
    models: { data: [{ id: 'GLM-5.3-Flash-EXL3', owned_by: 'tensorfold' }] } },
  // Strata serve/server.py: /health declares service; model rows omit owned_by.
  strata: { isLlm: true, endpoint, health: { service: 'strata' },
    models: { data: [{ id: 'qwen3.8-flash-next', meta: { n_ctx: 262144 } }] } },
  // vllm/entrypoints/serve/engine/protocol.py and sglang/srt/entrypoints/openai/protocol.py: ModelCard.
  vllm: { isLlm: true, endpoint, models: { data: [{ id: 'Qwen/Qwen4-35B-A3B', owned_by: 'vllm', max_model_len: 131072 }] } },
  sglang: { isLlm: true, endpoint, models: { data: [{ id: 'Qwen/Qwen3-8B', owned_by: 'sglang', max_model_len: 32768 }] } },
  // llama.cpp tools/server/server-context.cpp: meta.n_ctx, not n_ctx_train.
  llamaCpp: { isLlm: true, endpoint, models: { data: [{ id: 'Qwen3-8B-Q4_K_M.gguf', owned_by: 'llamacpp', meta: { n_ctx: 8192 } }] } },
  generic: { isLlm: true, endpoint, models: { data: [{ id: 'local-model', owned_by: 'example-org' }] } },
  comfy: { isLlm: false, endpoint: 'http://127.0.0.1:8188' },
  breeze: { isLlm: false, endpoint: 'http://127.0.0.1:7860' },
} satisfies Record<string, Probe>;

const labels = new Map(Object.entries({
  basalt: 'Basalt', tensorfold: 'TensorFold', strata: 'Strata', vllm: 'vLLM', sglang: 'SGLang', llamacpp: 'llama.cpp',
}));

// Preview only: simulate the agent's projection without contacting any endpoint.
function slots(probe: Probe, target: HardwareCurrentTarget, now: number): InferenceSlot[] {
  if (!probe.isLlm) return [];
  const { health, models } = probe;
  const rows = models?.data ?? [];
  const hints = [health?.service, health?.backend, ...rows.map(row => row.owned_by)];
  const backend = hints.find((id): id is string => !!id && labels.has(id)) ?? 'unknown';
  const sample = target.inferenceSlots[0];
  const native = backend === 'basalt' || backend === 'strata';
  const running = health?.requests_running ?? null;
  return [{
    ...sample, endpointId: `${target.id}-engine`, endpointName: target.label, targetIds: [target.id],
    backend, backendLabel: labels.get(backend) ?? 'Unknown', models: rows.map(row => row.id),
    contextLength: rows[0]?.meta?.n_ctx ?? rows[0]?.max_model_len ?? health?.context_length ?? null,
    sampledAt: now, lastAttemptAt: now,
    // Only reuse the existing synthetic scheduler sample for engines with that adapter.
    ...(!native && { running, runningBasis: running === null ? null : 'health-inflight' as const,
      queued: null, capacity: null, phase: 'unknown' as const, prefill: null, decode: null, prefillPeak: null, decodePeak: null }),
  }];
}

export function previewTarget(probe: Probe, unified: boolean, now: number) {
  const target = deviceTarget(now);
  if (unified) {
    target.id = target.groupId = 'spark2';
    target.label = 'Spark 2';
    const { memory, acceleratorMemory } = target.summary;
    memory.architecture = 'unified';
    memory.unified = { usedBytes: memory.usedBytes, totalBytes: memory.totalBytes, utilizationPercent: memory.utilizationPercent };
    acceleratorMemory.coverage = { ...acceleratorMemory.coverage, state: 'not-applicable', reported: 0, notApplicable: 1 };
    acceleratorMemory.usedBytes = acceleratorMemory.totalBytes = acceleratorMemory.utilizationPercent = null;
  }
  target.inferenceSlots = slots(probe, target, now);
  return target;
}
