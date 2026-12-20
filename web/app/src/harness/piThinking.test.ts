import { describe, expect, it } from 'vitest';
import { piCapable, piEndpoint, piThinkingChoice } from './piThinking';
import type { ProviderModelOption } from '../config';

function model(over: Partial<ProviderModelOption>): ProviderModelOption {
  return { key: 'p:m', provider: 'p', modelId: 'm', endpoints: ['/responses'],
    reasoningOptions: [], label: 'p / m', ...over };
}

describe('piThinking', () => {
  it('prefers the native endpoint and never bridges Codex through chat', () => {
    expect(piEndpoint(model({ endpoints: ['/chat/completions', '/messages', '/responses'] })))
      .toBe('/responses');
    expect(piEndpoint(model({ provider: 'openai-codex', endpoints: ['/chat/completions'] }))).toBeUndefined();
    expect(piCapable(model({ provider: 'openai-codex', endpoints: ['/chat/completions'] }))).toBe(false);
  });

  it('offers only the tiers Pi can express and reports the rest', () => {
    const choice = piThinkingChoice(model({ reasoningOptions: ['low', 'ultra', 'none'] }));
    expect(choice.options).toEqual(['off', 'low']);
    expect(choice.unavailable).toEqual(['ultra']);
  });
});
