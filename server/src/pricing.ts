import { AZURE_IMAGE_TOKEN_PRICING, MODEL_PRICING, type AzureImageTokenRates } from './auth';
import { getImageModels } from './config';

export interface PublicRateSet {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Display-only alternative rate listing shown next to the billed rates on the
 * App pricing page (never part of billing). `source` is the human-facing
 * label for the listing, e.g. "OpenRouter · Cloudflare".
 */
export interface PublicPricingReference extends PublicRateSet {
  source: string;
}

export interface PublicPricingCatalog {
  currency: 'USD';
  tokenUnit: '1M tokens';
  llm: Array<PublicRateSet & {
    model: string;
    /** OpenRouter model page the row links to (`openrouter.ai/<slug>`). */
    openrouter?: string;
    /** Reference listings from other vendors (display only). */
    references?: PublicPricingReference[];
  }>;
  image: {
    models: string[];
    prices: Record<string, AzureImageTokenRates | null>;
  };
  comfyui: {
    available: false;
    model: 'comfyui';
  };
}

// Models kept out of the PUBLIC pricing catalog (billing keeps its own
// MODEL_PRICING table untouched). avocet has no published rate anywhere yet
// (checked OpenRouter, GitHub Copilot pricing, Azure Foundry 2026-12-18) so
// it has no MODEL_PRICING row and bills at $0; it can never appear here but
// stays listed should a $0 row be added for historical logs. The retired
// rows bill historical usage only and never show as active models, keeping
// the pricing pages to the curated served-catalog list.
const PUBLIC_CATALOG_EXCLUDED = [
  'avocet',
  'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.5', 'gpt-5.6-terra', 'gemini-4-neon',
  'qwen3.8-27b-fp8', 'qwen3.8-27b-nvfp4',
  'qwen3.6-27b-fp8', 'qwen3.6-27b-fp8-mtp', 'qwen3.6-27b-nvfp4',
  'DeepSeek-V4.1-Flash-1017', 'deepseek-v4-flash-0731',
];
const isPublicCatalogExcluded = (model: string) => PUBLIC_CATALOG_EXCLUDED.includes(model);

// Reference listings are display-only: billing always uses MODEL_PRICING.
// The billed copilot/openai-codex rows follow the GitHub Copilot per-token
// table, so a reference row is only kept where another vendor listing is the
// better public comparison (different rates, or the source the billed row was
// derived from). Route selection follows the fixed preference order
// Cloudflare -> DigitalOcean -> Alibaba (first available route), verified
// 2026-12-18 via the OpenRouter models API.
const LLM_PRICING_REFERENCES: Record<string, PublicPricingReference[]> = {
  // Copilot bills Sol at 4/20 while the OpenRouter listing is 5/30; the
  // reference keeps the OpenRouter comparison visible.
  'gpt-5.6-sol': [
    { source: 'OpenRouter · OpenAI', input: 5, output: 30, cacheRead: 0.50, cacheWrite: 6.25 },
  ],
  // The Copilot table has no Sol (Fast) row yet; the billed rates follow
  // Vercel AI Gateway's published Sol (Fast) listing (2x Sol).
  'gpt-5.6-sol-fast': [
    { source: 'Vercel AI Gateway', input: 10, output: 60, cacheRead: 1, cacheWrite: 12.50 },
  ],
  // Self-host rows cite the OpenRouter listing their deployment id is
  // modeled on.
  'qwen3.8-flash-next': [
    { source: 'OpenRouter · Qwen', input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.20 },
  ],
  'GLM-5.3-Flash-EXL3': [
    { source: 'OpenRouter · Z.ai', input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0 },
  ],
  'deepseek-flash': [
    { source: 'OpenRouter · DeepSeek', input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0 },
  ],
  'deepseek-v4-pro': [
    { source: 'OpenRouter · DeepSeek', input: 0.8882, output: 1.5082, cacheRead: 0.20, cacheWrite: 0 },
  ],
};

// OpenRouter pages the public rows link to (click a model tag -> its page).
// Rows without an OpenRouter presence (avocet, mai-code-*, gpt-5.6-sol-fast)
// stay unlinked; the self-host deployment tags link the listing their rates
// cite.
const LLM_OPENROUTER_PAGES: Record<string, string> = {
  'gpt-5.3-codex': 'https://openrouter.ai/openai/gpt-5.3-codex',
  'gpt-5.4-nano': 'https://openrouter.ai/openai/gpt-5.4-nano',
  'gpt-5.6-luna': 'https://openrouter.ai/openai/gpt-5.6-luna',
  'gpt-5.6-sol': 'https://openrouter.ai/openai/gpt-5.6-sol',
  'gpt-6-luna': 'https://openrouter.ai/openai/gpt-6-luna',
  'gpt-6-sol': 'https://openrouter.ai/openai/gpt-6-sol',
  'gpt-6-astra': 'https://openrouter.ai/openai/gpt-6-astra',
  'gpt-6.1-sol': 'https://openrouter.ai/openai/gpt-6.1-sol',
  'gpt-6.1-terra': 'https://openrouter.ai/openai/gpt-6.1-terra',
  'gpt-6.2-sol': 'https://openrouter.ai/openai/gpt-6.2-sol',
  'gpt-6.2-astra': 'https://openrouter.ai/openai/gpt-6.2-astra',
  'gpt-6.3-astra': 'https://openrouter.ai/openai/gpt-6.3-astra',
  'grok-4.7': 'https://openrouter.ai/x-ai/grok-4.7',
  'qwen3.8-flash-next': 'https://openrouter.ai/qwen/qwen3.8-flash',
  'GLM-5.3-Flash-EXL3': 'https://openrouter.ai/z-ai/glm-5.3-flash',
  'deepseek-flash': 'https://openrouter.ai/deepseek/deepseek-flash-latest',
  'deepseek-v4-pro': 'https://openrouter.ai/deepseek/deepseek-v4-pro',
};

/** Public, user-facing pricing source of truth for the pricing pages. */
export function getPublicPricingCatalog(): PublicPricingCatalog {
  const llm = Object.entries(MODEL_PRICING)
    .filter(([model]) => !model.startsWith('gpt-image'))
    .filter(([model]) => !isPublicCatalogExcluded(model))
    .map(([model, pricing]) => {
      const row: PublicPricingCatalog['llm'][number] = {
        model,
        input: pricing.input,
        output: pricing.output,
        cacheRead: pricing.cacheRead,
        cacheWrite: pricing.cacheWrite,
      };
      const page = LLM_OPENROUTER_PAGES[model];
      if (page) row.openrouter = page;
      const references = LLM_PRICING_REFERENCES[model];
      if (references) row.references = references;
      return row;
    });
  // The legacy billing row remains available for historical request logs but
  // must never appear as an active/selectable model in the public catalog.
  const imageModels = getImageModels().filter((model) => model !== 'gpt-image-2-1');
  const imagePrices = Object.fromEntries(
    imageModels.map((model) => [model, AZURE_IMAGE_TOKEN_PRICING[model] ?? null]),
  );

  return {
    currency: 'USD',
    tokenUnit: '1M tokens',
    llm,
    image: {
      models: imageModels,
      prices: imagePrices,
    },
    comfyui: { available: false, model: 'comfyui' },
  };
}
