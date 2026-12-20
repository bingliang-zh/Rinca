import { describe, it, expect } from 'vitest';
import {
  estimateTokenCounts,
  estimateContentTokenCounts,
  capabilityProfileForModel,
  buildBudgetPlan,
} from '../src/budget.js';

describe('estimateTokenCounts', () => {
  it('is a deterministic conservative UTF-8 byte based estimate', () => {
    // ASCII: ceil(bytes/2)
    expect(estimateTokenCounts('abcd').tokens).toBe(2);
    expect(estimateTokenCounts('').bytes).toBe(0);
    expect(estimateTokenCounts('').tokens).toBe(0);
    // 3-byte CJK chars overcount rather than undercount
    const cjk = '你好世界';
    const { bytes, tokens } = estimateTokenCounts(cjk);
    expect(bytes).toBe(12);
    expect(tokens).toBe(6); // ceil(12/2)
    expect(tokens).toBeGreaterThanOrEqual(bytes / 4); // never undercount vs chars/4
  });

  it('counts images as a fixed token estimate instead of base64 bytes', () => {
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'A'.repeat(100_000) };
    const estimate = estimateContentTokenCounts([
      { type: 'text', text: 'describe' },
      image,
    ]);
    expect(estimate).toEqual({ tokens: 4 + 1200, bytes: 8 });
  });
});

describe('capabilityProfileForModel', () => {
  it('resolves qwen3.8 and deepseek-v4 families case-insensitively', () => {
    expect(capabilityProfileForModel('qwen3.8-27b-fp8')).not.toBeNull();
    expect(capabilityProfileForModel('Qwen3.8-27B-FP8')).not.toBeNull();
    expect(capabilityProfileForModel('deepseek-v4-flash')).not.toBeNull();
    expect(capabilityProfileForModel('deepseek-v4-0731')).not.toBeNull();
    expect(capabilityProfileForModel('gpt-5.6-sol')).not.toBeNull();
    expect(capabilityProfileForModel('gpt-5.6-luna')).not.toBeNull();
    expect(capabilityProfileForModel('GPT-5.6-LUNA')).not.toBeNull();
    expect(capabilityProfileForModel('')).toBeNull();
  });

  it('uses the generic catalog profile for every non-empty model id', () => {
    expect(capabilityProfileForModel('llama-3')).not.toBeNull();
    expect(capabilityProfileForModel('deepseek-v3')).not.toBeNull();
    expect(capabilityProfileForModel('')).toBeNull();
  });
});

describe('buildBudgetPlan', () => {
  const profile = capabilityProfileForModel('qwen3.8-27b-fp8')!;

  it('computes the usable input budget with all reserves subtracted', () => {
    const plan = buildBudgetPlan(profile, 10);
    // 131072*0.85 - 3*4096
    expect(plan.usableInputBudgetTokens).toBe(Math.floor(131_072 * 0.85) - 3 * 4096);
  });

  it('caps the summary at 4096 tokens', () => {
    const plan = buildBudgetPlan(profile, 10);
    expect(plan.summaryCapTokens).toBe(4096);
    expect(plan.summaryCapTokens).toBeLessThanOrEqual(4096);
  });

  it('targets min(20k, 25% usable) tokens for the retained tail', () => {
    const plan = buildBudgetPlan(profile, 10);
    const quarter = Math.floor(plan.usableInputBudgetTokens * 0.25);
    expect(plan.targetRetainedTailTokens).toBe(Math.min(20_000, quarter));
    expect(plan.targetRetainedTailTokens).toBeLessThanOrEqual(20_000);
  });

  it('caps retained messages at 198 and keeps at least one pair', () => {
    const plan = buildBudgetPlan(profile, 500);
    expect(plan.maxRetainedMessages).toBeLessThanOrEqual(198);
    expect(plan.maxRetainedMessages).toBeGreaterThanOrEqual(2);
  });

  it('postCompactRetainedTokens is a token budget equal to the retained-tail target', () => {
    const plan = buildBudgetPlan(profile, 5);
    // The compaction gate trims until the *retained tail in tokens* fits the
    // target; it must never be derived from a pair/message count.
    expect(plan.postCompactRetainedTokens).toBe(plan.targetRetainedTailTokens as number);
    expect(plan.postCompactRetainedTokens).toBeGreaterThan(8);
  });
});

it('uses the resolved context window for deterministic budgeting', () => {
  expect(capabilityProfileForModel('deepseek-flash', 1048576)?.contextWindow).toBe(1048576);
  expect(capabilityProfileForModel('deepseek-flash')?.contextWindow).toBe(131072);
});

it('scales reserved tokens down for small catalog windows without exceeding the window', () => {
  const profile = capabilityProfileForModel('small-model', 8192)!;
  const plan = buildBudgetPlan(profile, 1);
  expect(plan.usableInputBudgetTokens).toBeGreaterThan(0);
  expect(plan.usableInputBudgetTokens + profile.outputReserveTokens + profile.toolReserveTokens + profile.compactionOutputReserveTokens).toBeLessThanOrEqual(8192);
});
