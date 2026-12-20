// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { APPEARANCE_KEY, useAppearance } from './theme';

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

describe('admin appearance', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute('data-admin-appearance');
    document.documentElement.style.cssText = '';
  });

  afterEach(() => cleanup());

  it('uses the system preference when no admin choice is persisted', () => {
    mockSystemAppearance(true);
    const view = render(<AppearanceProbe />);

    expect(view.getByRole('button').textContent).toBe('light');
    expect(document.documentElement.dataset.adminAppearance).toBe('light');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#f7f2f5');
    expect(document.documentElement.style.getPropertyValue('--accent-soft')).toBe('#f5dce8');
  });

  it('persists a toggle and restores it when the admin remounts', () => {
    mockSystemAppearance(false);
    const view = render(<AppearanceProbe />);
    expect(view.getByRole('button').textContent).toBe('dark');

    fireEvent.click(view.getByRole('button'));
    expect(view.getByRole('button').textContent).toBe('light');
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe('light');
    expect(document.documentElement.style.getPropertyValue('color-scheme')).toBe('light');

    view.unmount();
    const remounted = render(<AppearanceProbe />);
    expect(remounted.getByRole('button').textContent).toBe('light');
  });

  it('lets an explicit admin choice override the system preference', () => {
    localStorage.setItem(APPEARANCE_KEY, 'dark');
    mockSystemAppearance(true);
    const view = render(<AppearanceProbe />);

    expect(view.getByRole('button').textContent).toBe('dark');
    expect(document.documentElement.dataset.adminAppearance).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#0c0c0c');
    expect(document.documentElement.style.getPropertyValue('--warn')).toBe('#d6a33a');
  });
});
