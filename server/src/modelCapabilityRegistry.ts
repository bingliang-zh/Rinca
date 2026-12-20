// Advertised self-host reasoning efforts. `none` is deliberately omitted
// because it is not a tier here: it is the wire spelling of the UI's `off`,
// which every caller may send on any endpoint that can express it. The Codex
// model registry likewise has no reason=none.
export const SELF_HOST_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

// Current operator-controlled Qwen 3.8 deployment id. Keep installer
// fallbacks and generated client settings aligned with the live catalog.
export const QWEN38_DEFAULT_MODEL_ID = 'qwen3.8-27b-nvfp4';

// Qwen3.8 advertises these effort values, again without `none`. Rebecca's
// deployment template maps a sent `reasoning.effort=none` to its native
// enable_thinking=false branch.
export const QWEN38_REASONING_EFFORTS = ['low', 'medium', 'xhigh'] as const;

interface ReasoningProfile {
  family: string;
  match: (model: unknown) => boolean;
  efforts: readonly string[];
  defaultEffort: string;
  defaultModel: boolean;
}

function modelText(model: any): string {
  return `${model?.id ?? model?.name ?? ''} ${model?.root ?? ''}`.toLowerCase();
}

const SELF_HOST_REASONING_REGISTRY: readonly ReasoningProfile[] = [
  {
    family: 'qwen3.8',
    match: (model) => /qwen3[.]8(?:[.\-_/]|\b)/.test(modelText(model)),
    efforts: QWEN38_REASONING_EFFORTS,
    defaultEffort: 'xhigh',
    defaultModel: true,
  },
  {
    family: 'qwen3',
    match: (model) => /qwen3(?:[.\-_/]|\b)/.test(modelText(model)),
    efforts: SELF_HOST_REASONING_EFFORTS,
    defaultEffort: 'xhigh',
    defaultModel: true,
  },
  {
    family: 'deepseek',
    match: (model) => /deepseek(?:[.\-_/]|\b)/.test(modelText(model)),
    efforts: SELF_HOST_REASONING_EFFORTS,
    // max stays a supported effort (the deployed template supports it), but it
    // is not the default: the Codex TUI keeps Max/Ultra in a secondary "More
    // reasoning…" submenu, so a max default never pre-takes effect. xhigh is
    // on the primary picker and therefore becomes the effective default.
    defaultEffort: 'xhigh',
    defaultModel: false,
  },
];

export function reasoningProfileForModel(model: unknown): ReasoningProfile | null {
  return SELF_HOST_REASONING_REGISTRY.find((profile) => profile.match(model)) ?? null;
}

export function reasoningEffortsForModel(model: unknown): readonly string[] {
  return reasoningProfileForModel(model)?.efforts ?? [];
}

export function preferredReasoningEffortForModel(model: unknown): string | undefined {
  return reasoningProfileForModel(model)?.defaultEffort;
}

export function compareModelPreference(left: unknown, right: unknown): number {
  const leftDefault = reasoningProfileForModel(left)?.defaultModel === true;
  const rightDefault = reasoningProfileForModel(right)?.defaultModel === true;
  return Number(rightDefault) - Number(leftDefault);
}
