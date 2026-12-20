import { describe, expect, it } from 'vitest';
import {
  compareModelPreference,
  preferredReasoningEffortForModel,
  reasoningEffortsForModel,
} from '../src/modelCapabilityRegistry';

describe('self-host model capability defaults', () => {
  it('prefers Qwen as the default model and uses family-specific reasoning defaults', () => {
    const qwen = { id: 'qwen3.8-27b-fp8' };
    const deepseek = { id: 'deepseek-v4-flash-0731' };
    const other = { id: 'gemma-3' };

    expect([deepseek, other, qwen].sort(compareModelPreference).map((row) => row.id)).toEqual([
      'qwen3.8-27b-fp8',
      'deepseek-v4-flash-0731',
      'gemma-3',
    ]);
    expect(preferredReasoningEffortForModel(qwen)).toBe('xhigh');
    // max sits in the Codex TUI's "More reasoning…" submenu, so a max default
    // never pre-takes effect; the default must be a primary-menu effort.
    expect(preferredReasoningEffortForModel(deepseek)).toBe('xhigh');
    expect(preferredReasoningEffortForModel(other)).toBeUndefined();
  });

  it('never advertises the none effort for self-host Qwen3.8 (off-reasoning is config-only)', () => {
    expect(reasoningEffortsForModel({ id: 'qwen3.8-27b-nvfp4' })).toEqual([
      'low',
      'medium',
      'xhigh',
    ]);
  });

  it('never advertises none for the generic self-host / deepseek family', () => {
    expect(reasoningEffortsForModel({ id: 'deepseek-v4-flash-0731' })).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });
});
