// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { IndexPage } from './IndexPage';
import { LangProvider } from '../i18n/i18n';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/manual']}>
      <LangProvider>
        <IndexPage />
      </LangProvider>
    </MemoryRouter>,
  );
}

describe('Manual API reference', () => {
  afterEach(() => cleanup());

  it('links each listed protocol to its official documentation', () => {
    renderPage();

    const links = screen.getAllByRole('link', { name: 'Official docs' });
    expect(links).toHaveLength(4);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://docs.anthropic.com/en/api/messages',
      'https://platform.openai.com/docs/api-reference/chat',
      'https://platform.openai.com/docs/api-reference/responses',
      'https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/dall-e?tabs=dalle-3',
    ]);
    expect(links.every((link) => link.getAttribute('target') === '_blank')).toBe(true);
  });

  it('keeps protocol reference content under the API catalog', () => {
    renderPage();

    const pageText = document.body.textContent ?? '';
    expect(pageText).not.toContain('Direct HTTP requests');
    expect(pageText).not.toContain('reasoning_effort');
    expect(pageText).not.toContain('client.chat.completions.create');
    expect(pageText).not.toContain('curl https://ai.matrix.example.invalid/api/v1/messages');
  });
});
