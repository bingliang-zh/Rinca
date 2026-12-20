import type { ProviderModelOption } from '../config';
import type { ReasoningEffort } from './types';

export function anthropicOffMode(modelId: string): 'anthropic-disabled' | 'anthropic-between-tools' | 'omit' | undefined {
  // Claude models only; a self-host endpoint takes its API's standard off value
  // from the tier its compatibility layer declares (spec 60).
  const id = modelId.toLowerCase();
  if (id.startsWith('claude-sonnet-5.5')) return 'anthropic-between-tools';
  if (id === 'claude-opus-5' || id === 'claude-sonnet-5' || id.startsWith('claude-haiku-5.5')) return 'anthropic-disabled';
  if (/claude-(?:fable|mythos)-5|claude-opus-5[.]5|claude-sonnet-5[.]5/i.test(modelId)) return undefined;
  return 'omit';
}

export function reasoningOptionsForModel(models: ProviderModelOption[], modelKey: string, endpoint?: string): string[] {
  const model = models.find((item) => item.key === modelKey);
  const endpointOptions = endpoint
    ? model?.reasoningOptionsByEndpoint?.[endpoint as '/messages' | '/chat/completions' | '/responses']
    : undefined;
  const upstreamOptions = endpointOptions
    ?? model?.reasoningOptions
    ?? [];
  // `none` is a wire spelling, never a menu entry: the UI word for it is `off`.
  const options = upstreamOptions.filter(option => option !== 'none' && option !== 'off');
  // Off is a capability of the API being spoken, not a tier the catalog must
  // advertise (spec 60 "Standard Request Contract"). Every endpoint can be told
  // to stop reasoning except an Anthropic model whose thinking cannot be turned
  // off, which is the one case `anthropicOffMode` reports as undefined.
  const alwaysThinking = endpoint === '/messages' && model?.provider !== 'deepseek'
    && model?.provider !== 'self-host' && anthropicOffMode(model?.modelId ?? '') === undefined;
  return alwaysThinking ? options : ['off', ...options];
}

export function reasoningControlDisabledForModel(
  models: ProviderModelOption[],
  modelKey: string,
  endpoint?: string,
): boolean {
  return reasoningOptionsForModel(models, modelKey, endpoint).length === 1
    && reasoningOptionsForModel(models, modelKey, endpoint)[0] === 'off';
}

/**
 * The effort to show for one model. A saved pick survives a model switch when
 * the new model can honour it; otherwise the model's own declared default wins
 * over the first entry in the list, so switching never silently picks a tier
 * nobody chose.
 */
export function clampReasoningEffort(
  current: ReasoningEffort,
  options: string[],
  modelDefault?: string,
): ReasoningEffort {
  if (current === 'none' && options.includes('off')) return 'off';
  if (options.includes(current)) return current;
  if (modelDefault && options.includes(modelDefault)) return modelDefault as ReasoningEffort;
  return options[0] ?? 'off';
}

/**
 * Resolve the effort value used by native wire bodies. UI `off` is translated
 * to a verified endpoint-specific native equivalent by the caller.
 */
export function reasoningEffortWireValue(
  effort: ReasoningEffort | undefined,
  offValue?: string,
): string | undefined {
  if (effort === 'off') return offValue;
  return effort || undefined;
}
