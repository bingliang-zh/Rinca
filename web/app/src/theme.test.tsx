// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { useAccent, useAppearance, ACCENT_PRESETS, APPEARANCE_KEY } from './theme';

function mockSystemAppearance(light: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(prefers-color-scheme: light)' ? light : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

function AppearanceProbe() {
  const { appearance, toggle } = useAppearance();
  return <button type="button" onClick={toggle}>{appearance}</button>;
}

describe('app appearance', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-app-appearance');
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.style.cssText = '';
  });

  afterEach(() => cleanup());

  it('uses the system preference as the initial fallback', () => {
    mockSystemAppearance(true);
    const view = render(<AppearanceProbe />);

    expect(view.getByRole('button').textContent).toBe('light');
    expect(document.documentElement.dataset.appAppearance).toBe('light');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--bg')).not.toBe('#0c0c0c');
  });

  it('persists an explicit toggle and restores it on remount', () => {
    mockSystemAppearance(false);
    const view = render(<AppearanceProbe />);
    expect(view.getByRole('button').textContent).toBe('dark');

    fireEvent.click(view.getByRole('button'));
    expect(view.getByRole('button').textContent).toBe('light');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');

    view.unmount();
    const remounted = render(<AppearanceProbe />);
    expect(remounted.getByRole('button').textContent).toBe('light');
  });

  it('lets a persisted explicit choice override the system preference', () => {
    localStorage.setItem(APPEARANCE_KEY, 'dark');
    mockSystemAppearance(true);
    const view = render(<AppearanceProbe />);

    expect(view.getByRole('button').textContent).toBe('dark');
    expect(document.documentElement.dataset.appAppearance).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#0c0c0c');
  });

  it('keeps every useAppearance reader in sync when one of them toggles', () => {
    // Regression: the topbar toggle and the Fleet ThemeProvider each held a
    // private useState copy, so switching light -> dark left the workspace
    // wrapper on data-theme="light" and the slash-command palette kept light
    // tokens on a dark app. Two independently mounted readers must agree.
    mockSystemAppearance(true);
    const a = render(<AppearanceProbe />);
    const b = render(<AppearanceProbe />);
    const buttonA = () => within(a.container).getByRole('button');
    const buttonB = () => within(b.container).getByRole('button');
    expect(buttonA().textContent).toBe('light');
    expect(buttonB().textContent).toBe('light');

    fireEvent.click(buttonA());

    expect(buttonA().textContent).toBe('dark');
    expect(buttonB().textContent).toBe('dark');
    expect(document.documentElement.dataset.appAppearance).toBe('dark');

    fireEvent.click(buttonB());
    expect(buttonA().textContent).toBe('light');
    expect(document.documentElement.dataset.appAppearance).toBe('light');
  });

  it('applies the complete app palette and color scheme to the document', () => {
    mockSystemAppearance(true);
    const view = render(<AppearanceProbe />);
    const lightBg = document.documentElement.style.getPropertyValue('--bg');
    const lightUserBg = document.documentElement.style.getPropertyValue('--chat-user-message-bg');

    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('light');
    expect(lightUserBg).not.toBe('#ffffff');

    fireEvent.click(view.getByRole('button'));
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--bg')).not.toBe(lightBg);
    expect(document.documentElement.style.getPropertyValue('--chat-user-message-bg')).not.toBe(lightUserBg);
  });
});

describe('app accent presets', () => {
  const ACCENT_KEY = 'ai-proxy-hub.app.accent';

  function AccentProbe() {
    const { preset } = useAccent();
    return <span data-testid="accent-id">{preset.id}</span>;
  }

  it('exposes exactly five presets and no mono', () => {
    expect(ACCENT_PRESETS).toHaveLength(5);
    expect(ACCENT_PRESETS.some((preset) => preset.id === 'mono')).toBe(false);
  });

  it('self-heals a stored accent that no longer exists (removed mono) to the first preset', () => {
    localStorage.setItem(ACCENT_KEY, 'mono');
    const view = render(<AccentProbe />);
    expect(view.getByTestId('accent-id').textContent).toBe(ACCENT_PRESETS[0].id);
    expect(localStorage.getItem(ACCENT_KEY)).toBe(ACCENT_PRESETS[0].id);
    cleanup();
  });
});
