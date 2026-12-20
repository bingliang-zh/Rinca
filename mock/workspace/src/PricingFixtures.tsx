import { useLayoutEffect, useRef, type ReactNode } from 'react';

const rateRow = (model: string, input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  model, input, output, cacheRead, cacheWrite,
});

/* Deterministic catalog mirroring the curated MODEL_PRICING order: GPT
   family, Microsoft MAI, xAI, self-host deployment rows, then DeepSeek.
   Reference listings and OpenRouter links stay on the rows the server's
   pricing.ts attaches today, so the story exercises the tag and reference
   variants of the model cell too. */
const catalog = {
  currency: 'USD' as const,
  tokenUnit: '1M tokens',
  llm: [
    rateRow('gpt-5.3-codex', 1.75, 14, 0.175, 0),
    rateRow('gpt-5.4-nano', 0.2, 1.25, 0.02, 0),
    rateRow('gpt-5.6-luna', 0.2, 1.2, 0.02, 0.25),
    { ...rateRow('gpt-5.6-sol', 4, 20, 0.4, 5),
      openrouter: 'https://openrouter.ai/openai/gpt-5.6-sol',
      references: [{ source: 'OpenRouter · OpenAI', input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 }] },
    { ...rateRow('gpt-5.6-sol-fast', 10, 60, 1, 12.5),
      references: [{ source: 'Vercel AI Gateway', input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5 }] },
    rateRow('gpt-6-luna', 0.1, 0.5, 0.01, 0.125),
    rateRow('gpt-6-sol', 2, 10, 0.2, 2.5),
    rateRow('gpt-6-astra', 10, 50, 1, 12.5),
    rateRow('gpt-6.1-sol', 2, 10, 0.1, 2.5),
    rateRow('gpt-6.1-terra', 1, 5, 0.05, 1.25),
    rateRow('gpt-6.2-sol', 2, 10, 0.1, 2.5),
    rateRow('gpt-6.2-astra', 8, 40, 0.4, 10),
    { ...rateRow('gpt-6.3-astra', 8, 40, 0.4, 10), openrouter: 'https://openrouter.ai/openai/gpt-6.3-astra' },
    rateRow('mai-code-1.1-flash', 0.2, 1.2, 0.02, 0),
    rateRow('mai-code-2', 0.5, 2.5, 0.025, 0),
    rateRow('mai-code-2-flash', 0.05, 0.25, 0.005, 0),
    { ...rateRow('grok-4.7', 2, 6, 0.5, 0), openrouter: 'https://openrouter.ai/x-ai/grok-4.7' },
    { ...rateRow('qwen3.8-flash-next', 0.15, 0.47, 0.016, 0.2),
      openrouter: 'https://openrouter.ai/qwen/qwen3.8-flash',
      references: [{ source: 'OpenRouter · Qwen', input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 }] },
    { ...rateRow('GLM-5.3-Flash-EXL3', 0.042, 0.184, 0.041, 0),
      openrouter: 'https://openrouter.ai/z-ai/glm-5.3-flash',
      references: [{ source: 'OpenRouter · Z.ai', input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0 }] },
    { ...rateRow('deepseek-flash', 0.034, 0.46, 0.009, 0),
      openrouter: 'https://openrouter.ai/deepseek/deepseek-flash-latest',
      references: [{ source: 'OpenRouter · DeepSeek', input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0 }] },
    { ...rateRow('deepseek-v4-pro', 0.8882, 1.5082, 0.2, 0), openrouter: 'https://openrouter.ai/deepseek/deepseek-v4-pro' },
  ],
  image: {
    models: ['gpt-image-2', 'gpt-image-1.5'],
    prices: {
      'gpt-image-2': { inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: null, outputImage: 30 },
      'gpt-image-1.5': { inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: 10, outputImage: 32 },
    },
  },
  comfyui: { available: false as const, model: 'comfyui' },
};

const originalFetch = window.fetch;
const fixtureFetch: typeof fetch = async (input) => {
  const url = String(input);
  // Inline data/blob URLs belong to the browser, not the mocked Hub API.
  if (url.startsWith('data:') || url.startsWith('blob:')) return originalFetch.call(window, input);
  if (url.includes('/api/pricing')) return Response.json(catalog);
  throw new Error(`Unexpected Pricing fixture request: ${url}`);
};

/** Install deterministic endpoints before the page's data effects and restore on story unmount. */
export function PricingFetchFixtures({ children }: { children: ReactNode }) {
  const original = useRef(window.fetch);
  useLayoutEffect(() => {
    window.fetch = fixtureFetch;
    return () => { window.fetch = original.current; };
  }, []);
  return children;
}
