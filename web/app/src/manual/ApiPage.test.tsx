// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiPage } from './ApiPage';
import { LangProvider } from '../i18n/i18n';

function renderPage(path = '/manual/api/chat') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <LangProvider>
        <Routes>
          <Route path="/manual/api/:protocol" element={<ApiPage />} />
        </Routes>
      </LangProvider>
    </MemoryRouter>,
  );
}

describe('API manual catalog', () => {
  afterEach(() => cleanup());

  it('renders three protocol tabs with route-specific links', () => {
    renderPage();

    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Chat', 'Responses', 'Image']);
    expect(tabs.map((tab) => tab.getAttribute('href'))).toEqual([
      '/manual/api/chat',
      '/manual/api/responses',
      '/manual/api/images',
    ]);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
  });

  it('keeps the base URL dynamic and renders chat content under the chat route', () => {
    renderPage('/manual/api/chat');

    const pageText = document.body.textContent ?? '';
    expect(pageText).toContain('Examples build URLs from the current site origin: http://localhost:3000');
    expect(pageText).toContain('curl http://localhost:3000/api/v1/chat/completions');
    expect(pageText).toContain('GET /api/v1/models');
    expect(pageText).toContain('reasoning_effort');
    expect(pageText).toContain('POST /api/v1/messages');
    expect(pageText).toContain('Anthropic Messages');
    expect(pageText).toContain('curl http://localhost:3000/api/v1/messages');
    expect(pageText).toContain('POST /api/v1/chat/completions');
    expect(pageText).toContain('MODEL_ID_FROM_MODELS');
    expect(pageText).not.toContain('POST /api/image/gen');
    expect(pageText).not.toContain('https://ai.matrix.example.invalid');
  });

  it('keeps Responses content isolated under the Responses route', () => {
    renderPage('/manual/api/responses');

    const pageText = document.body.textContent ?? '';
    expect(pageText).toContain('POST /api/v1/responses');
    expect(pageText).toContain('reasoning.effort');
    expect(pageText).not.toContain('POST /api/v1/chat/completions');
    expect(pageText).not.toContain('POST /api/image/gen');
  });

  it('places image generation and edit fields under the image route', () => {
    renderPage('/manual/api/images');

    const pageText = document.body.textContent ?? '';
    expect(pageText).toContain('GET /api/image');
    expect(pageText).toContain('curl http://localhost:3000/api/image/gen');
    expect(pageText).toContain('POST /api/image/gen');
    expect(pageText).toContain('IMAGE_MODEL_FROM_EXTRA');
    expect(pageText).toContain('output_compression');
    expect(pageText).toContain('POST /api/image/gen');
    expect(pageText).not.toContain('POST /api/v1/chat/completions');
  });
});
