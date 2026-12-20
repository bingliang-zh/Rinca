import { describe, expect, it } from 'vitest';
import {
  clampReasoningEffort,
  reasoningControlDisabledForModel,
  reasoningEffortWireValue,
  reasoningOptionsForModel,
} from './reasoningOptions';

const models = [
  {
    key: 'copilot:claude-opus-4.8', provider: 'copilot', modelId: 'claude-opus-4.8',
    endpoints: ['/chat/completions' as const],
    reasoningOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
    label: 'Copilot / claude-opus-4.8',
  },
  {
    key: 'self-host:gemma-3', provider: 'self-host', modelId: 'gemma-3',
    endpoints: ['/chat/completions' as const], reasoningOptions: [], label: 'Self-Host / gemma-3',
  },
  {
    key: 'copilot:claude-fable-5', provider: 'copilot', modelId: 'claude-fable-5',
    endpoints: ['/messages' as const], reasoningOptions: ['low', 'high'], label: 'Copilot / claude-fable-5',
  },
];

describe('chat reasoning options', () => {
  it('reads options for the selected row and disables an off-only model', () => {
    // Off is the API's standard off field, so it is offered even when the
    // catalog advertises no `none` tier; `none` itself is never a menu entry.
    expect(reasoningOptionsForModel(models, 'copilot:claude-opus-4.8')).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(reasoningOptionsForModel(models, 'self-host:gemma-3')).toEqual(['off']);
    // An Anthropic model whose thinking cannot be turned off keeps no off entry.
    expect(reasoningOptionsForModel(models, 'copilot:claude-fable-5', '/messages')).toEqual(['low', 'high']);
    expect(reasoningControlDisabledForModel(models, 'copilot:claude-opus-4.8')).toBe(false);
    expect(reasoningControlDisabledForModel(models, 'self-host:gemma-3')).toBe(true);
  });
  it('clamps stale reasoning selections when the model changes', () => {
    expect(clampReasoningEffort('max', ['low', 'max'])).toBe('max');
    expect(clampReasoningEffort('max', ['off'])).toBe('off');
    expect(clampReasoningEffort('high', ['none', 'low'])).toBe('none');
  });
  it('falls back to the model default before the first option', () => {
    expect(clampReasoningEffort('max', ['off', 'low', 'medium'], 'medium')).toBe('medium');
    expect(clampReasoningEffort('max', ['off', 'low'], 'ultra')).toBe('off');
  });
  it('never sends UI-only off but passes advertised none through', () => {
    expect([reasoningEffortWireValue('off'), reasoningEffortWireValue(undefined), reasoningEffortWireValue('')]).toEqual([undefined, undefined, undefined]);
    expect([reasoningEffortWireValue('none'), reasoningEffortWireValue('low'), reasoningEffortWireValue('xhigh')]).toEqual(['none', 'low', 'xhigh']);
  });
});
