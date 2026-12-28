// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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

it('locks the mobile shell to the dynamic viewport so sidebar version and fleet chat stay on-screen', () => {
  const layoutCss = readFileSync(resolve(process.cwd(), '../shared/src/components/Layout.module.css'), 'utf8');
  const sharedCss = readFileSync(resolve(process.cwd(), '../shared/src/styles.module.css'), 'utf8');

  expect(sharedCss).toContain('min-height: 100dvh;');
  expect(layoutCss).toMatch(/\.layout\s*\{[^}]*height:\s*100dvh;[^}]*overflow:\s*hidden;/);
  expect(layoutCss).toMatch(/\.layout\.mobile\s*\{[^}]*height:\s*100dvh;[^}]*overflow:\s*hidden;/);
  expect(layoutCss).not.toMatch(/\.layout\.mobile\s*\{[^}]*min-height:\s*100vh/);
  expect(layoutCss).not.toMatch(/\.layout\.mobile\s*\{[^}]*overflow:\s*visible/);
  expect(layoutCss).toMatch(/\.layout\.mobile\s+\.sidebar\s*\{[^}]*top:\s*0;[^}]*bottom:\s*0;[^}]*height:\s*auto;/);
  expect(layoutCss).toMatch(/\.layout\.mobile\s+\.content\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*height:\s*100%;/);
});
