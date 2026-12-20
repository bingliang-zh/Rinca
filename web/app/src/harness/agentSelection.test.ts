import { describe, expect, it } from 'vitest';
import { resolveAgentSelection } from './agentSelection';

const models = [
  { key: 'p:first', reasoningOptions: ['off'] },
  { key: 'p:chosen', reasoningOptions: ['off', 'high'], defaultReasoning: 'high' },
];

describe('resolveAgentSelection', () => it('uses the shared choice, then the model default, then the first tier', () => {
  expect(resolveAgentSelection({ modelKey: 'p:chosen', thinkingLevel: 'off' }, models))
    .toEqual({ modelKey: 'p:chosen', thinkingLevel: 'off' });
  // A tier the picked model cannot honour falls back to that model's default.
  expect(resolveAgentSelection({ modelKey: 'p:chosen', thinkingLevel: 'max' }, models))
    .toEqual({ modelKey: 'p:chosen', thinkingLevel: 'high' });
  // A model this surface cannot drive falls back to the first one it can.
  expect(resolveAgentSelection({ modelKey: 'other:model', thinkingLevel: 'high' }, models))
    .toEqual({ modelKey: 'p:first', thinkingLevel: 'off' });
  expect(resolveAgentSelection(undefined, [])).toEqual({ modelKey: '', thinkingLevel: 'off' });
}));
