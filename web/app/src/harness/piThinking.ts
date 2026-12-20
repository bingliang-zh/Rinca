import type { ProviderModelOption } from '../config';
import { reasoningOptionsForModel } from '../chat/reasoningOptions';

/**
 * The effort tiers the Agent runtime can express. Pi's own union stops at
 * `max`; it has no `ultra` (automatic delegation) and silently aliases an
 * unknown tier to its lowest level, so a declared tier outside this set is
 * shown as unavailable rather than offered as a choice that cannot be honoured.
 */
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface PiThinkingChoice { options: string[]; unavailable: string[] }

/**
 * The endpoint the Agent runtime speaks to one model, mirroring the gateway's
 * native-endpoint rule: Responses, then Messages, then Chat Completions, and
 * never the Chat bridge for Codex.
 */
export function piEndpoint(model: ProviderModelOption): string | undefined {
  if (model.endpoints.includes('/responses')) return '/responses';
  if (model.endpoints.includes('/messages')) return '/messages';
  if (model.provider !== 'openai-codex' && model.endpoints.includes('/chat/completions')) {
    return '/chat/completions';
  }
  return undefined;
}

/** True when the Agent runtime can drive this model at all. */
export function piCapable(model: ProviderModelOption): boolean {
  return piEndpoint(model) !== undefined;
}

/** Tiers to offer, plus the declared tiers Pi cannot express. */
export function piThinkingChoice(model: ProviderModelOption | undefined): PiThinkingChoice {
  if (!model) return { options: ['off'], unavailable: [] };
  const declared = reasoningOptionsForModel([model], model.key, piEndpoint(model));
  return {
    options: declared.filter(level => PI_THINKING_LEVELS.includes(level)),
    unavailable: declared.filter(level => !PI_THINKING_LEVELS.includes(level)),
  };
}
