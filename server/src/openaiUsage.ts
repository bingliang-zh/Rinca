/**
 * Extract billing-ready token counts from an OpenAI usage object (Responses
 * or Chat Completions).
 *
 * Both surfaces report `cached_tokens` as the portion of prompt tokens served
 * from cache — it is *not* an additional bucket. DeepSeek's OpenAI-compatible
 * API reports the equivalent split as `prompt_cache_hit_tokens` and
 * `prompt_cache_miss_tokens`. To bill correctly with the additive formula in
 * calcCost, pass cache hits to cacheRead and only misses to input.
 * cacheWrite has no counterpart on these APIs, so it stays 0.
 */
export interface OpenAIUsageRaw {
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
}

export interface ExtractedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: 0;
}

export function extractOpenAIUsage(usage: OpenAIUsageRaw): ExtractedUsage;
export function extractOpenAIUsage(usage: null | undefined): null;
export function extractOpenAIUsage(usage: OpenAIUsageRaw | null | undefined): ExtractedUsage | null {
  if (!usage) return null;
  const rawInput = usage.input_tokens ?? usage.prompt_tokens ?? 0;
  const output = usage.output_tokens ?? usage.completion_tokens ?? 0;

  // DeepSeek exposes the two billing buckets directly. Prefer these fields
  // whenever present, while deriving the missing side defensively for older
  // or partially normalized responses.
  if (typeof usage.prompt_cache_hit_tokens === 'number' || typeof usage.prompt_cache_miss_tokens === 'number') {
    const cacheRead = Math.max(0, usage.prompt_cache_hit_tokens ?? Math.max(0, rawInput - (usage.prompt_cache_miss_tokens ?? 0)));
    const input = Math.max(0, usage.prompt_cache_miss_tokens ?? Math.max(0, rawInput - cacheRead));
    return {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
    };
  }

  const cached = usage.input_tokens_details?.cached_tokens
    ?? usage.prompt_tokens_details?.cached_tokens
    ?? 0;
  return {
    inputTokens: Math.max(0, rawInput - cached),
    outputTokens: output,
    cacheReadTokens: Math.max(0, cached),
    cacheWriteTokens: 0,
  };
}
