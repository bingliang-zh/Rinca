// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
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

describe('app appearance top-bar control', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.cssText = '';
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
  });

  afterEach(() => cleanup());

  it('places an accessible appearance switch beside the accent cycle', () => {
    const view = render(
      <MemoryRouter initialEntries={['/chat']}>
        <LangProvider>
          <Layout token="mock-token" onLogout={vi.fn()} />
        </LangProvider>
      </MemoryRouter>,
    );

    const accent = view.container.querySelector('.theme-cycle');
    const toggle = view.getByRole('switch', { name: 'Toggle light/dark appearance' }) as HTMLInputElement;
    const wrapper = toggle.closest('.appearance-toggle');
    expect(accent?.nextElementSibling).toBe(wrapper);
    // Dark is the default here (matchMedia light = false): moon on the knob, knob on the LEFT.
    // checked = the RIGHT side of the switch (light), so dark-at-rest is unchecked.
    expect(toggle.checked).toBe(false);
    expect(view.container.querySelector('[data-icon="moon"]')).toBeTruthy();
    expect(view.container.querySelector('[data-icon="sun"]')).toBeNull();

    fireEvent.click(toggle);
    expect(localStorage.getItem('ai-proxy-hub.app.appearance')).toBe('light');
    expect(toggle.checked).toBe(true);
    // Light shows the sun and the knob moves to the RIGHT.
    expect(view.container.querySelector('[data-icon="sun"]')).toBeTruthy();
    expect(view.container.querySelector('[data-icon="moon"]')).toBeNull();
  });
});
