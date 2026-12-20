// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import { Layout } from './Layout';
import { LangProvider } from './i18n/i18n';

vi.mock('@hub/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hub/shared')>();
  return {
    ...actual,
    Layout: ({ topbarRight, children }: { topbarRight: ReactNode; children: ReactNode }) => (
      <div>
        <div data-testid="topbar-actions">{topbarRight}</div>
        {children}
      </div>
    ),
  };
});

vi.mock('./config', () => ({
  useConfig: () => ({ comfyui: { enabled: false } }),
}));

describe('app trusted-LAN top-bar badge', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.cssText = '';
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
  });

  afterEach(() => cleanup());

  it('shows the [WARN] AUTH OFF · LAN ONLY alarm badge when auth is disabled', () => {
    const view = render(
      <MemoryRouter initialEntries={['/chat']}>
        <LangProvider>
          <Layout token="" onLogout={vi.fn()} trustedLan />
        </LangProvider>
      </MemoryRouter>,
    );
    const badge = view.container.querySelector('[data-topbar-mode-tag]');
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toBe('[WARN]AUTH OFF · LAN ONLY');
    expect(view.container.querySelector('.topbarTag:not([data-topbar-mode-tag])')).toBeNull();
  });
});
