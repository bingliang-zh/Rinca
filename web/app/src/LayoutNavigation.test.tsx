// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Layout } from './Layout';
import { LangProvider } from './i18n/i18n';

vi.mock('./config', () => ({ useConfig: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps Workspace in the App sidebar without linking to Agent', () => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })));
  const view = render(
    <MemoryRouter basename="/app" initialEntries={['/app/chat']}>
      <LangProvider>
        <Layout token="mock-token" onLogout={vi.fn()} />
      </LangProvider>
    </MemoryRouter>,
  );

  const hrefs = within(view.getByRole('navigation')).getAllByRole('link')
    .map(link => link.getAttribute('href'));
  expect(hrefs).toContain('/app/fleet');
  expect(hrefs).not.toContain('/app/agent');
});
