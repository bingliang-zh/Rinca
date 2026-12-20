/**
 * Deterministic context-window accounting (spec 22 "Context-Window Policy").
 *
 * Each eligible model capability profile owns a validated accounting strategy.
 * Pi's generic `chars / 4` estimate is not accepted for this gate because it
 * materially undercounts Chinese and other text, so this module uses a
 * conservative UTF-8 byte-based estimator that overcounts CJK rather than
 * risking an silent overflow.
 */

export interface CapabilityProfile {
  family: string;
  /** Total model context window in tokens. */
  contextWindow: number;
  /** Fraction reserved for agent/protocol/tool overhead. */
  usablePercent: number;
  /** Output reserve required for the final assistant answer. */
  outputReserveTokens: number;
  /** Reserve for the search/tool result block. */
  toolReserveTokens: number;
  /** Reserve for the compaction summary output. */
  compactionOutputReserveTokens: number;
}

const QWEN38_PROFILE: CapabilityProfile = {
  family: 'qwen3.8',
  contextWindow: 131_072,
  usablePercent: 0.85,
  outputReserveTokens: 4096,
  toolReserveTokens: 4096,
  compactionOutputReserveTokens: 4096,
};

const DEEPSEEK_V4_PROFILE: CapabilityProfile = {
  family: 'deepseek-v4',
  contextWindow: 131_072,
  usablePercent: 0.85,
  outputReserveTokens: 4096,
  toolReserveTokens: 4096,
  compactionOutputReserveTokens: 4096,
};

// Generic profile for every catalog model. The bridge receives a model id from
// the Hub only after the model's Chat Completions route has been resolved. A
// conservative fixed budget keeps compaction deterministic without coupling
// the runtime to vendor-specific tokenizer metadata.
const GENERIC_CATALOG_PROFILE: CapabilityProfile = {
  family: 'catalog-model',
  contextWindow: 131_072,
  usablePercent: 0.85,
  outputReserveTokens: 4096,
  toolReserveTokens: 4096,
  compactionOutputReserveTokens: 4096,
};

/**
 * Deterministic conservative UTF-8 token estimate. CJK often tokenizes to a
 * single token per character (~3 bytes), so `ceil(bytes/2)` intentionally
 * overcounts long CJK runs. This is an operator-owned approximation used for
 * the compaction gate; it is not a vendor tokenizer.
 */
export function estimateTokenCounts(content: string): { tokens: number; bytes: number } {
  const bytes = Buffer.byteLength(content, 'utf8');
  return { tokens: Math.ceil(bytes / 2), bytes };
}

/**
 * Estimate model-facing text/image content. Text keeps the conservative
 * UTF-8-byte policy; each image uses Pi's documented 4800-character
 * conservative estimate, which is approximately 1200 tokens. This keeps the
 * context gate aligned with the SDK without counting base64 bytes as text.
 */
export function estimateContentTokenCounts(
  content: string | ReadonlyArray<
    { type: 'text'; text: string } | { type: 'image'; data: string } | string
  >,
): { tokens: number; bytes: number } {
  if (typeof content === 'string') return estimateTokenCounts(content);
  let textBytes = 0;
  let imageCount = 0;
  for (const part of content) {
    if (typeof part === 'string') textBytes += Buffer.byteLength(part, 'utf8');
    else if (part.type === 'text') textBytes += Buffer.byteLength(part.text, 'utf8');
    else imageCount += 1;
  }
  return {
    tokens: Math.ceil(textBytes / 2) + imageCount * 1200,
    bytes: textBytes,
  };
}

/** Resolve the capability profile for an exact catalog model id. */
export function capabilityProfileForModel(model: string, contextWindow?: number): CapabilityProfile | null {
  const id = model.toLowerCase();
  if (id.trim().length === 0) return null;
  const profile = /qwen3[.]?8/i.test(id) ? QWEN38_PROFILE
    : /deepseek/.test(id) && /v4|4[.]/.test(id) ? DEEPSEEK_V4_PROFILE : GENERIC_CATALOG_PROFILE;
  if (contextWindow === undefined) return profile;
  const reserveCap = Math.max(1, Math.floor(contextWindow * 0.1));
  return { ...profile, contextWindow,
    outputReserveTokens: Math.min(profile.outputReserveTokens, reserveCap),
    toolReserveTokens: Math.min(profile.toolReserveTokens, reserveCap),
    compactionOutputReserveTokens: Math.min(profile.compactionOutputReserveTokens, reserveCap),
  };
}

export interface BudgetPlan {
  usableInputBudgetTokens: number;
  summaryCapTokens: number;
  targetRetainedTailTokens: number;
  maxRetainedMessages: number;
  postCompactRetainedTokens: number;
}

/**
 * Compute the usable input budget and retained-tail target for a profile.
 * `compactableMessages` is the number of oldest complete user/assistant pairs
 * available for compaction. Returns the deterministic plan used by the turn
 * driver to decide whether and how much to compact.
 */
export function buildBudgetPlan(profile: CapabilityProfile, compactablePairs: number): BudgetPlan {
  const usableInputBudgetTokens = Math.floor(
    profile.contextWindow * profile.usablePercent
      - profile.outputReserveTokens
      - profile.toolReserveTokens
      - profile.compactionOutputReserveTokens,
  );
  const summaryCapTokens = Math.min(4096, Math.floor(usableInputBudgetTokens * 0.15));
  const targetRetainedTailTokens = Math.min(20_000, Math.floor(usableInputBudgetTokens * 0.25));
  // 198 hard maximum so the current successful pair still fits in the next
  // request (200-message limit), minus the 2 messages the current turn adds.
  const maxRetainedMessages = Math.min(198, Math.max(2, compactablePairs * 2));
  // The retained-tail token budget: trim the oldest complete pairs until the
  // retained tail fits this target. It is a token budget, never a message or
  // pair count.
  const postCompactRetainedTokens = targetRetainedTailTokens;
  return {
    usableInputBudgetTokens,
    summaryCapTokens,
    targetRetainedTailTokens,
    maxRetainedMessages,
    postCompactRetainedTokens,
  };
}
