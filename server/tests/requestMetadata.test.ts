import { describe, expect, it } from 'vitest';
import { extractReasoningEffort, extractReasoningEnabled, requestMetadataFromBody } from '../src/requestMetadata';

describe('request metadata extraction', () => {
  it('reads flat reasoning_effort', () => {
    expect(extractReasoningEffort({ reasoning_effort: 'high' })).toBe('high');
    expect(extractReasoningEnabled({ reasoning_effort: 'high' })).toBe(true);
    expect(requestMetadataFromBody({ reasoning_effort: ' high ' })).toEqual({ reasoning_effort: ' high ' });
  });

  it('reads nested Responses-style reasoning.effort', () => {
    expect(extractReasoningEffort({ reasoning: { effort: 'medium' } })).toBe('medium');
    expect(extractReasoningEnabled({ reasoning: { effort: 'medium' } })).toBe(true);
    expect(requestMetadataFromBody({ reasoning: { effort: 'medium' } })).toEqual({ reasoning: { effort: 'medium' } });
  });

  it('keeps arbitrary effort strings without catalog validation', () => {
    expect(extractReasoningEffort({ reasoning_effort: 'custom-long-run' })).toBe('custom-long-run');
    expect(requestMetadataFromBody({ reasoning_effort: 'custom-long-run' })).toEqual({ reasoning_effort: 'custom-long-run' });
  });

  it('reads output_config effort from clients that send it there', () => {
    expect(extractReasoningEffort({ output_config: { effort: 'low' } })).toBe('low');
    expect(extractReasoningEffort({ output_config: { reasoning_effort: 'minimal' } })).toBe('minimal');
    expect(extractReasoningEnabled({ output_config: { effort: 'low' } })).toBe(true);
    expect(requestMetadataFromBody({ output_config: { effort: 'low' } })).toEqual({ output_config: { effort: 'low' } });
  });

  it('preserves thinking config and derives enabled state', () => {
    expect(extractReasoningEffort({ thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } })).toBe('xhigh');
    expect(extractReasoningEnabled({ thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } })).toBe(true);
    expect(extractReasoningEnabled({ thinking: { type: 'enabled', budget_tokens: 128 } })).toBe(true);
    expect(extractReasoningEnabled({ thinking: { type: 'disabled' } })).toBe(false);
    expect(requestMetadataFromBody({ thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } })).toEqual({
      thinking: { type: 'adaptive' },
      output_config: { effort: 'xhigh' },
    });
    expect(requestMetadataFromBody({ thinking: { type: 'enabled', budget_tokens: 128 } })).toEqual({
      thinking: { type: 'enabled', budget_tokens: 128 },
    });
  });

  it('omits missing or non-string values', () => {
    expect(requestMetadataFromBody({ reasoning_effort: '' })).toBeNull();
    expect(extractReasoningEffort({ reasoning: { effort: 3 } })).toBeNull();
    expect(requestMetadataFromBody({ reasoning: { effort: 3 } })).toEqual({ reasoning: { effort: 3 } });
    expect(requestMetadataFromBody(null)).toBeNull();
  });
});
