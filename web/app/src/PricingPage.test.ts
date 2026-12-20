// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement } from 'react';
import { formatTokenRate, PricingPage } from './PricingPage';
import { LangProvider } from './i18n/i18n';

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function pricingCatalog(imagePrices: Record<string, unknown>) {
  return {
    currency: 'USD',
    tokenUnit: '1M tokens',
    llm: [],
    image: {
      models: ['gpt-image-known', 'gpt-image-unknown'],
      prices: imagePrices,
    },
    comfyui: { available: false, model: 'comfyui' },
  };
}

function renderImagePricing(catalog: ReturnType<typeof pricingCatalog>, language: 'en' | 'zh' = 'en') {
  localStorage.setItem('ai-proxy-hub.app.lang', language);
  vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(catalog)));
  render(createElement(
    LangProvider,
    null,
    createElement(PricingPage, { token: 'test-key' }),
  ));
  fireEvent.click(screen.getByRole('tab', { name: 'IMG-GEN' }));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('LLM pricing display', () => {
  it('renders a zero token rate as Free', () => {
    expect(formatTokenRate(0)).toBe('Free');
    expect(formatTokenRate(0, 'Localized free')).toBe('Localized free');
  });

  it('keeps non-zero token rates numeric and formatted', () => {
    expect(formatTokenRate(0.0028)).toBe('$0.0028');
    expect(formatTokenRate(5)).toBe('$5');
  });
});

describe('image token pricing display', () => {
  const unavailableInChinese = '\u4e0d\u53ef\u7528';

  it('renders model-by-model modality rates and the localized unit/note', async () => {
    renderImagePricing(pricingCatalog({
      'gpt-image-known': {
        inputText: 0.1,
        cachedInputText: 0.02,
        inputImage: 0.3,
        cachedInputImage: 0.04,
        outputText: 0.5,
        outputImage: 0.6,
      },
      'gpt-image-unknown': null,
    }));

    const table = await screen.findByRole('table');
    const headers = within(table).getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual([
      'Model',
      'Input text',
      'Cached input text',
      'Input image',
      'Cached input image',
      'Output text',
      'Output image',
    ]);

    const knownRow = within(table).getByRole('row', { name: /gpt-image-known/ });
    expect(within(knownRow).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      'gpt-image-known',
      '$0.1',
      '$0.02',
      '$0.3',
      '$0.04',
      '$0.5',
      '$0.6',
    ]);
    expect(screen.getByText('USD / 1M tokens')).toBeTruthy();
    expect(screen.getByText(/Azure global.*USD per 1M modality tokens/)).toBeTruthy();
  });

  it('renders a nullable category as localized N/A while preserving a numeric zero rate', async () => {
    renderImagePricing(pricingCatalog({
      'gpt-image-known': {
        inputText: 0,
        cachedInputText: 0.02,
        inputImage: 0.3,
        cachedInputImage: 0.04,
        outputText: null,
        outputImage: 0.6,
      },
      'gpt-image-unknown': null,
    }), 'zh');

    const table = await screen.findByRole('table');
    const knownRow = within(table).getByRole('row', { name: /gpt-image-known/ });
    expect(within(knownRow).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      'gpt-image-known',
      '$0',
      '$0.02',
      '$0.3',
      '$0.04',
      unavailableInChinese,
      '$0.6',
    ]);
    expect(knownRow.textContent).not.toContain('Free');
  });

  it('renders a null model price as localized N/A instead of Free or $0', async () => {
    renderImagePricing(pricingCatalog({ 'gpt-image-unknown': null }), 'zh');

    const table = await screen.findByRole('table');
    const unknownRow = within(table).getByRole('row', { name: /gpt-image-unknown/ });
    const cells = within(unknownRow).getAllByRole('cell').map((cell) => cell.textContent);
    expect(cells).toEqual([
      'gpt-image-unknown',
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
    ]);
    expect(unknownRow.textContent).not.toMatch(/Free|\$0/);
    const missingPriceRow = within(table).getByRole('row', { name: /gpt-image-known/ });
    expect(within(missingPriceRow).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      'gpt-image-known',
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
      unavailableInChinese,
    ]);
  });
});
