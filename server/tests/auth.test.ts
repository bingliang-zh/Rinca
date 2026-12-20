import { describe, it, expect } from 'vitest';
import { calcCost, MODEL_PRICING } from '../src/auth';

const imageUsage = (
  inputText: unknown = 1_000_000,
  inputImage: unknown = 1_000_000,
  outputText: unknown = 1_000_000,
  outputImage: unknown = 1_000_000,
) => ({
  image_pricing_mode: 'azure_token_usage',
  usage: {
    input_tokens_details: { text_tokens: inputText, image_tokens: inputImage },
    output_tokens_details: { text_tokens: outputText, image_tokens: outputImage },
  },
});

describe('calcCost (token models)', () => {
  it('prices nothing for family-prefixed or unknown ids (exact-match table only)', () => {
    // No family fallback: a deployment variant is never billed at another
    // model's rate, and retired Claude rows are gone from the table.
    // Historical deployment ids bill on their own rows, not via a family:
    // the bare family name and unknown suffixes stay unpriced.
    expect(calcCost('qwen3.8', 1_000_000, 0, 0, 0)).toBe(0);
    expect(calcCost('qwen3.8-27b-fp8-mtp', 1_000_000, 0, 0, 0)).toBe(0);
    expect(calcCost('qwen3.8-flash', 1_000_000, 0, 0, 0)).toBe(0);
    expect(calcCost('qwen3.6', 1_000_000, 0, 0, 0)).toBe(0);
    expect(calcCost('deepseek-v4-flash', 1_000_000, 0, 0, 0)).toBe(0);
    expect(calcCost('claude-opus-4.7', 1_000_000, 0, 0, 0)).toBe(0);
  });

  it('bills historical hub models on their own retired rows', () => {
    // Every model id seen in the 365-day prod usage list has an exact row,
    // so logged history keeps its estimate after the model is unserved.
    expect(calcCost('gpt-5.4', 100_000, 100_000, 100_000, 0)).toBeCloseTo((2.50 + 15 + 0.25) * 0.1, 5);
    expect(calcCost('gpt-5.4-mini', 100_000, 100_000, 100_000, 0)).toBeCloseTo((0.75 + 4.50 + 0.075) * 0.1, 5);
    expect(calcCost('gpt-5.5', 100_000, 100_000, 100_000, 0)).toBeCloseTo((5 + 30 + 0.50) * 0.1, 5);
    expect(calcCost('gpt-5.6-terra', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((2 + 12 + 0.20 + 2.50) * 0.05, 5);
    expect(calcCost('gemini-4-neon', 100_000, 100_000, 100_000, 0)).toBeCloseTo((3 + 15 + 0.15) * 0.1, 5);
    // The 27b Qwen 3.8 deployments cite OpenRouter qwen/qwen3.8-27b and
    // must NOT equal the flash-next rate (the original conflation bug).
    const qwen27b = calcCost('qwen3.8-27b-nvfp4', 1_000_000, 1_000_000, 1_000_000, 0);
    expect(qwen27b).toBeCloseTo(0.04 + 1.35 + 0.018, 5);
    expect(calcCost('qwen3.8-27b-fp8', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(qwen27b, 5);
    expect(calcCost('qwen3.8-flash-next', 1_000_000, 1_000_000, 1_000_000, 0)).not.toBeCloseTo(qwen27b, 5);
    // Qwen 3.6 deployments were intentionally self-hosted free.
    expect(calcCost('qwen3.6-27b-fp8', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBe(0);
    expect(calcCost('qwen3.6-27b-fp8-mtp', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBe(0);
    expect(calcCost('qwen3.6-27b-nvfp4', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBe(0);
    // Retired DeepSeek builds each bill at their own listing, not a shared
    // v4-flash family row.
    expect(calcCost('DeepSeek-V4.1-Flash-1017', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.10 + 0.40 + 0.002, 5);
    expect(calcCost('deepseek-v4-flash-0731', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.06 + 0.18 + 0.015, 5);
  });

  it('does not invent pricing for unknown model variants', () => {
    expect(calcCost('gpt-6.4-astra', 1_000_000, 0, 0, 0)).toBe(0);
  });

  it('uses the Copilot GPT-5.x table including cache writes', () => {
    // GitHub Copilot per-token rates, verified 2026-12-18. The 50K token
    // counts keep the input side (input + cache-read + cache-write) under the
    // smallest long-context threshold (200K) so every bucket bills at base.
    expect(calcCost('gpt-5.3-codex', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((1.75 + 14 + 0.175 + 0) * 0.05, 5);
    expect(calcCost('gpt-5.4-nano', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((0.20 + 1.25 + 0.02 + 0) * 0.05, 5);
    expect(calcCost('gpt-5.6-sol', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((4 + 20 + 0.40 + 5) * 0.05, 5);
    expect(calcCost('gpt-5.6-sol-fast', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((10 + 60 + 1 + 12.50) * 0.05, 5);
    expect(calcCost('gpt-5.6-luna', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((0.20 + 1.20 + 0.02 + 0.25) * 0.05, 5);
  });

  it('uses GPT-6 family pricing including the explicit cache-write line', () => {
    expect(calcCost('gpt-6-astra', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((10 + 50 + 1 + 12.50) * 0.05, 5);
    expect(calcCost('gpt-6-sol', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((2 + 10 + 0.20 + 2.50) * 0.05, 5);
    expect(calcCost('gpt-6.1-sol', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((2 + 10 + 0.10 + 2.50) * 0.05, 5);
    expect(calcCost('gpt-6.1-terra', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((1 + 5 + 0.05 + 1.25) * 0.05, 5);
    expect(calcCost('gpt-6.2-sol', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((2 + 10 + 0.10 + 2.50) * 0.05, 5);
    expect(calcCost('gpt-6.2-astra', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((8 + 40 + 0.40 + 10) * 0.05, 5);
    expect(calcCost('gpt-6.3-astra', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((8 + 40 + 0.40 + 10) * 0.05, 5);
    expect(calcCost('gpt-6-luna', 50_000, 50_000, 50_000, 50_000)).toBeCloseTo((0.10 + 0.50 + 0.01 + 0.125) * 0.05, 5);
  });

  it('applies long-context multipliers above each model\'s threshold', () => {
    // GPT-6.1 Sol: >272K input tier doubles input-side and x1.5 output.
    expect(calcCost('gpt-6.1-sol', 100_000, 1_000_000, 100_000, 100_000))
      .toBeCloseTo(15 + (0.2 + 0.01 + 0.25) * 2, 5);
    // GPT-5.6 Luna uses the Copilot 200K threshold.
    expect(calcCost('gpt-5.6-luna', 100_000, 0, 50_000, 0)).toBeCloseTo(0.20 * 100_000 / 1e6 + 0.02 * 50_000 / 1e6, 5);
    expect(calcCost('gpt-5.6-luna', 250_000, 0, 0, 0)).toBeCloseTo(0.40 * 250_000 / 1e6, 5);
    // Grok 4.7 also tiers at 200K.
    expect(calcCost('grok-4.7', 300_000, 0, 0, 0)).toBeCloseTo(4 * 300_000 / 1e6, 5);
  });

  it('bills Microsoft MAI coding models at the Copilot promotional rates', () => {
    expect(calcCost('mai-code-1.1-flash', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.20 + 1.20 + 0.02, 5);
    expect(calcCost('mai-code-2', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.50 + 2.50 + 0.025, 5);
    expect(calcCost('mai-code-2-flash', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.05 + 0.25 + 0.005, 5);
  });

  it('bills long-context GPT requests at the tiered rates', () => {
    // Above 272K input-side tokens: input side doubles, output x1.5.
    expect(calcCost('gpt-6-astra', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBeCloseTo(20 + 75 + 2 + 25, 5);
  });

  it('bills each self-host deployment on its own row', () => {
    // qwen3.8-flash-next cites OpenRouter qwen/qwen3.8-flash and is NOT
    // conflated with any qwen3.8-27b deployment.
    expect(calcCost('qwen3.8-flash-next', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBeCloseTo(0.15 + 0.47 + 0.016 + 0.20, 5);
    expect(calcCost('GLM-5.3-Flash-EXL3', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.042 + 0.184 + 0.041, 5);
  });

  it('bills DeepSeek rows flat at the official rates', () => {
    const mondayPeak = Date.UTC(2026, 7, 17, 2, 0);
    const tuesdayAfternoon = Date.UTC(2026, 7, 18, 14, 0);
    const expected = 0.034 + 0.46 + 0.009;
    // Flat pricing: no peak/off-peak split any more.
    expect(calcCost('deepseek-flash', 1_000_000, 1_000_000, 1_000_000, 0, undefined, mondayPeak)).toBeCloseTo(expected, 5);
    expect(calcCost('deepseek-flash', 1_000_000, 1_000_000, 1_000_000, 0, undefined, tuesdayAfternoon)).toBeCloseTo(expected, 5);
    expect(calcCost('deepseek-v4-pro', 1_000_000, 1_000_000, 1_000_000, 0)).toBeCloseTo(0.8882 + 1.5082 + 0.20, 5);
    // The old build-suffixed variants bill on their own rows now; the bare
    // family name is unpriced.
    expect(calcCost('deepseek-v4-flash-0731', 1_000_000, 0, 0, 0)).toBeCloseTo(0.06, 5);
    expect(calcCost('deepseek-v4-flash', 1_000_000, 0, 0, 0)).toBe(0);
  });
});

describe('calcCost (Azure GPT-Image token pricing)', () => {
  it.each([
    ['gpt-image-2', 5, 8, 0, 30],
    ['gpt-image-1.5', 5, 8, 10, 32],
  ])('prices %s from complete numeric usage details', (model, inputText, inputImage, outputText, outputImage) => {
    expect(calcCost(model, 0, 7, 0, 0, imageUsage())).toBeCloseTo(
      inputText + inputImage + outputText + outputImage,
      6,
    );
  });

  it('fails closed for missing, incomplete, or invalid usage in token-pricing mode', () => {
    expect(calcCost('gpt-image-1.5', 0, 5, 0, 0, { image_pricing_mode: 'azure_token_usage' })).toBe(0);
    expect(calcCost('gpt-image-1.5', 0, 5, 0, 0, imageUsage(1_000_000, null, 1_000_000, 1_000_000))).toBe(0);
    expect(calcCost('gpt-image-1.5', 0, 5, 0, 0, imageUsage(-1, 1_000_000, 1_000_000, 1_000_000))).toBe(0);
    expect(calcCost('gpt-image-1.5', 0, 5, 0, 0, imageUsage(0.5, 1_000_000, 1_000_000, 1_000_000))).toBe(0);
    expect(calcCost('gpt-image-1.5', 0, 5, 0, 0, {
      image_pricing_mode: 'unknown',
      quality: 'high',
      size: '1024x1536',
    })).toBe(0);
  });

  it('returns zero for unknown image models even when usage details are complete', () => {
    expect(calcCost('gpt-image-2.5-flare', 0, 9, 0, 0, imageUsage())).toBe(0);
    expect(calcCost('gpt-image-future', 0, 9, 0, 0, imageUsage())).toBe(0);
  });

  it('does not guess a price for retired or incomplete historical image rows', () => {
    expect(calcCost('gpt-image-2-1', 0, 2, 0, 0, { quality: 'medium', size: '1024x1024' })).toBe(0);
    expect(calcCost('gpt-image-2-1', 0, 1, 0, 0, null)).toBe(0);
    expect(calcCost('gpt-image-1.5', 0, 1, 0, 0, { quality: 'high', size: '1024x1536' })).toBe(0);
    expect(calcCost('gpt-image-2-1', 0, 2, 0, 0, {
      ...imageUsage(null, null, null, null),
    })).toBe(0);
    expect(MODEL_PRICING['gpt-image-2-1']).toBeUndefined();
    expect(MODEL_PRICING['gpt-image-1.5']).toBeUndefined();
  });
});

describe('pricing table shape', () => {
  it('keeps every row flat with exact model-id keys', () => {
    // No peak/off-peak machinery survived the table refresh.
    for (const [model, pricing] of Object.entries(MODEL_PRICING)) {
      expect(pricing, model).not.toHaveProperty('offPeak');
      expect(pricing, model).not.toHaveProperty('peakWindows');
      expect(Number.isFinite(pricing.input), model).toBe(true);
      expect(Number.isFinite(pricing.output), model).toBe(true);
    }
  });
});

describe('DeepSeek official provider cost isolation', () => {
  it('uses the official rows without changing self-host estimates', async () => {
    const { DEEPSEEK_OFFICIAL_PRICING } = await import('../src/auth');
    const peak = Date.parse('2026-10-28T02:00:00Z');
    expect(calcCost('deepseek-flash', 1e6, 1e6, 1e6, 0, null, peak, 'deepseek')).toBeCloseTo(0.034 + 0.46 + 0.009);
    expect(calcCost('deepseek-v4-pro', 1e6, 1e6, 1e6, 0, null, peak, 'deepseek')).toBeCloseTo(0.8882 + 1.5082 + 0.20);
    expect(calcCost('deepseek-v4-pro', 1e6, 1e6, 1e6, 0, null, peak, 'self-host')).toBeCloseTo(0.8882 + 1.5082 + 0.20);
    expect(calcCost('future-unknown', 1e6, 1e6, 0, 0, null, peak, 'deepseek')).toBe(0);
    // The provider table stays an exact-match list of the same rows.
    expect(Object.keys(DEEPSEEK_OFFICIAL_PRICING).sort()).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });
});
