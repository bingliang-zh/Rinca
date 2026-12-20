// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Layout } from './Layout';
import { APPEARANCE_KEY } from './theme';

vi.mock('@hub/shared', () => ({
  Layout: ({ topbarRight, children }: { topbarRight: ReactNode; children: ReactNode }) => (
    <div>
      <div data-testid="topbar-actions">{topbarRight}</div>
      {children}
    </div>
  ),
  LedIndicator: () => <span />,
  formatLocalDateTime24: (value: string) => value,
  TrustedLanBadge: () => (
    <span data-topbar-mode-tag="">[WARN]AUTH OFF · LAN ONLY</span>
  ),
  // Isolated mock: keep the AppearanceToggle fallback path (KnobSwitch
  // undefined) — the page-loading hook just needs to exist.
  usePageLoading: () => ({ loading: false, setLoading: () => undefined }),
}));

describe('admin appearance top-bar control', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.cssText = '';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ accessMode: 'trusted-lan' }),
    })));
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps an accessible switch beside the admin mode indicator and persists clicks', async () => {
    const view = render(
      <MemoryRouter initialEntries={['/']}>
        <Layout />
      </MemoryRouter>,
    );

    const toggle = view.getByRole('switch', { name: 'Toggle light/dark appearance' });
    await waitFor(() => expect(view.container.querySelector('[data-topbar-mode-tag]')).toBeTruthy());
    const badge = view.container.querySelector('[data-topbar-mode-tag]');
    const visibilityToggle = view.getByRole('switch', { name: 'Show API key names' });
    expect(toggle.nextElementSibling).toBe(visibilityToggle);
    expect(visibilityToggle.nextElementSibling).toBe(badge);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(view.container.querySelector('.appearance-knob svg path')).toBeTruthy();
    expect(view.container.querySelector('.appearance-knob svg circle')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');
    expect(view.container.querySelector('.appearance-knob svg circle')).toBeTruthy();
    expect(view.container.querySelector('.appearance-knob svg path')).toBeTruthy();
  });
});
