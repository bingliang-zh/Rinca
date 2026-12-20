import { describe, it, expect } from 'vitest';
import { extractOpenAIUsage } from '../src/openaiUsage';
describe('extractOpenAIUsage', () => {
  it('returns null for missing usage so callers can preserve unknown token counts', () => {
    expect(extractOpenAIUsage(null)).toBeNull();
    expect(extractOpenAIUsage(undefined)).toBeNull();
  });
  it('reads Responses-shaped usage (input_tokens / output_tokens)', () => {
    const u = extractOpenAIUsage({ input_tokens: 1000, output_tokens: 200 });
    expect(u).toEqual({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
  it('reads Chat-Completions-shaped usage (prompt_tokens / completion_tokens)', () => {
    const u = extractOpenAIUsage({ prompt_tokens: 500, completion_tokens: 150 });
    expect(u).toEqual({ inputTokens: 500, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
  it('subtracts cached_tokens from input bucket (Responses)', () => {
    // 1000 prompt tokens, 300 of them cache hits → bill 700 input + 300 cache.
    const u = extractOpenAIUsage({
      input_tokens: 1000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 300 },
    });
    expect(u).toEqual({ inputTokens: 700, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0 });
  });
  it('subtracts cached_tokens from input bucket (Chat Completions)', () => {
    const u = extractOpenAIUsage({
      prompt_tokens: 800,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 200 },
    });
    expect(u).toEqual({ inputTokens: 600, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 0 });
  });
  it('floors input at 0 if cached >= input (defensive)', () => {
    const u = extractOpenAIUsage({ input_tokens: 100, input_tokens_details: { cached_tokens: 500 } });
    expect(u.inputTokens).toBe(0);
    expect(u.cacheReadTokens).toBe(500);
  });
  it('splits DeepSeek prompt cache hits and misses into billing buckets', () => {
    const u = extractOpenAIUsage({
      prompt_tokens: 1000,
      completion_tokens: 200,
      prompt_cache_hit_tokens: 300,
      prompt_cache_miss_tokens: 700,
    });
    expect(u).toEqual({ inputTokens: 700, outputTokens: 200, cacheReadTokens: 300, cacheWriteTokens: 0 });
  });
  it('derives the missing DeepSeek cache bucket defensively', () => {
    expect(extractOpenAIUsage({ prompt_tokens: 1000, prompt_cache_hit_tokens: 300 })).toMatchObject({
      inputTokens: 700,
      cacheReadTokens: 300,
    });
    expect(extractOpenAIUsage({ prompt_tokens: 1000, prompt_cache_miss_tokens: 700 })).toMatchObject({
      inputTokens: 700,
      cacheReadTokens: 300,
    });
  });
});
