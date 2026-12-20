import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getPublicPricingCatalog } from '../src/pricing';
import { saveServiceConfig } from '../src/serviceConfig';

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-pricing-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
});

afterEach(async () => {
  try {
    const { closeDbForTests } = await import('../src/db');
    closeDbForTests();
  } finally {
    delete process.env.AI_PROXY_HUB_DATA_DIR;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('public pricing catalog', () => {
  it('exposes the curated token and image pricing without exposing secrets', () => {
    saveServiceConfig({
      imageModels: [
        'gpt-image-2.5-flare',
        'gpt-image-2.5-sunburst',
        'gpt-image-2',
        'gpt-image-1.5',
        'custom-image-model',
        'gpt-image-2-1',
      ],
    });
    const catalog = getPublicPricingCatalog();
    expect(catalog.currency).toBe('USD');
    // Public model order follows MODEL_PRICING: GPT family, Microsoft MAI,
    // xAI, then the self-host deployment rows and the DeepSeek rows.
    expect(catalog.llm.map((row) => row.model)).toEqual([
      'gpt-5.3-codex', 'gpt-5.4-nano', 'gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-sol-fast',
      'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra',
      'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra',
      'mai-code-1.1-flash', 'mai-code-2', 'mai-code-2-flash',
      'grok-4.7', 'qwen3.8-flash-next', 'GLM-5.3-Flash-EXL3',
      'DeepSeek-V4.1-Flash-1214',
      'deepseek-flash', 'deepseek-v4-pro',
    ]);
    // The catalog only shows served models: the unpriced avocet deployment,
    // the retired Claude family, and every historical hub row (retired GPTs,
    // retired self-host deployment ids) never appear, and nothing carries a
    // peak/off-peak billing split any more.
    for (const model of [
      'avocet', 'claude-opus-4.7', 'gpt-5.5', 'qwen3.6', 'qwen3.8', 'deepseek-v4-flash',
      'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.6-terra', 'gemini-4-neon',
      'qwen3.8-27b-fp8', 'qwen3.8-27b-nvfp4',
      'qwen3.6-27b-fp8', 'qwen3.6-27b-fp8-mtp', 'qwen3.6-27b-nvfp4',
      'DeepSeek-V4.1-Flash-1017', 'deepseek-v4-flash-0731',
    ]) {
      expect(catalog.llm.find((row) => row.model === model)).toBeUndefined();
    }
    for (const row of catalog.llm) {
      expect(row).not.toHaveProperty('offPeak');
      expect(row).not.toHaveProperty('peakWindows');
    }
    // Every row keeps the billed rates from MODEL_PRICING.
    expect(catalog.llm.find((row) => row.model === 'gpt-5.6-sol')).toMatchObject({
      input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5,
    });
    // Copilot-billed rows link the OpenRouter listing of the same model.
    expect(catalog.llm.find((row) => row.model === 'gpt-6.3-astra')).toEqual({
      model: 'gpt-6.3-astra', input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
      openrouter: 'https://openrouter.ai/openai/gpt-6.3-astra',
    });
    // The Copilot table has no Sol (Fast) row yet, so the row keeps the
    // Vercel AI Gateway listing it was priced from as a reference and has no
    // OpenRouter page of its own.
    expect(catalog.llm.find((row) => row.model === 'gpt-5.6-sol-fast')).toEqual({
      model: 'gpt-5.6-sol-fast', input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5,
      references: [{ source: 'Vercel AI Gateway', input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5 }],
    });
    // Where the Copilot rate differs from the OpenRouter listing, the row
    // keeps the OpenRouter reference visible and links the OpenRouter page.
    expect(catalog.llm.find((row) => row.model === 'gpt-5.6-sol')).toEqual({
      model: 'gpt-5.6-sol', input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5,
      openrouter: 'https://openrouter.ai/openai/gpt-5.6-sol',
      references: [{ source: 'OpenRouter · OpenAI', input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 }],
    });
    // MAI rows show the billed promotional rates without a reference listing.
    expect(catalog.llm.find((row) => row.model === 'mai-code-2-flash')).toEqual({
      model: 'mai-code-2-flash', input: 0.05, output: 0.25, cacheRead: 0.005, cacheWrite: 0,
    });
    // Self-host deployment rows cite the OpenRouter listing their rates are
    // modeled on and link that page.
    expect(catalog.llm.find((row) => row.model === 'qwen3.8-flash-next')).toEqual({
      model: 'qwen3.8-flash-next', input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2,
      openrouter: 'https://openrouter.ai/qwen/qwen3.8-flash',
      references: [{ source: 'OpenRouter · Qwen', input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite: 0.2 }],
    });
    expect(catalog.llm.find((row) => row.model === 'GLM-5.3-Flash-EXL3')).toEqual({
      model: 'GLM-5.3-Flash-EXL3', input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0,
      openrouter: 'https://openrouter.ai/z-ai/glm-5.3-flash',
      references: [{ source: 'OpenRouter · Z.ai', input: 0.042, output: 0.184, cacheRead: 0.041, cacheWrite: 0 }],
    });
    expect(catalog.llm.find((row) => row.model === 'deepseek-flash')).toEqual({
      model: 'deepseek-flash',
      input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0,
      openrouter: 'https://openrouter.ai/deepseek/deepseek-flash-latest',
      references: [{ source: 'OpenRouter · DeepSeek', input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0 }],
    });
    expect(catalog.image).toEqual({
      models: [
        'gpt-image-2.5-flare',
        'gpt-image-2.5-sunburst',
        'gpt-image-2',
        'gpt-image-1.5',
        'custom-image-model',
      ],
      prices: {
        'gpt-image-2.5-flare': null,
        'gpt-image-2.5-sunburst': null,
        'gpt-image-2': {
          inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: null, outputImage: 30,
        },
        'gpt-image-1.5': {
          inputText: 5, cachedInputText: 1.25, inputImage: 8, cachedInputImage: 2, outputText: 10, outputImage: 32,
        },
        'custom-image-model': null,
      },
    });
    expect(catalog.image).not.toHaveProperty('legacyFallback');
    expect(catalog.image).not.toHaveProperty('unit');
    expect(catalog.image).not.toHaveProperty('autoQuality');
    expect(JSON.stringify(catalog.image)).not.toContain('gpt-image-2-1');
    expect(catalog.comfyui).toEqual({ available: false, model: 'comfyui' });
    expect(JSON.stringify(catalog)).not.toMatch(/secret|password|apiKey/i);
  });
});
