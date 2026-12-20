// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageLoadingProvider, usePageLoading } from '@hub/shared';
import { LangProvider } from './i18n/i18n';
import { Layout } from './Layout';

vi.mock('./config', () => ({
  useConfig: () => ({ comfyui: { enabled: false } }),
}));

/**
 * The user app reuses the SAME global page-loading contract as the admin:
 * one standard MUI spinner in the title row (DESIGN.md section 8, loading
 * state), driven by the shared `PageLoadingProvider` context.
 */
function FlagSetter({ handle }: { handle: { current: ((v: boolean) => void) | null } }) {
  const { setLoading } = usePageLoading();
  useEffect(() => {
    handle.current = setLoading;
    return () => { handle.current = null; };
  }, [setLoading, handle]);
  return null;
}

describe('app title-bar page-loading indicator', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.cssText = '';
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the spinner next to the usage title while data is refreshing', async () => {
    const handle: { current: ((v: boolean) => void) | null } = { current: null };
    const view = render(
      <PageLoadingProvider>
        <MemoryRouter initialEntries={['/usage']}>
          <LangProvider>
            <Layout token="test-key" onLogout={() => undefined} />
            <FlagSetter handle={handle} />
          </LangProvider>
        </MemoryRouter>
      </PageLoadingProvider>,
    );
    expect(view.container.querySelector('[data-topbar-loading]')).toBeNull();

    await act(async () => { handle.current!(true); });
    const spinner = view.container.querySelector('[data-topbar-loading]');
    expect(spinner).toBeTruthy();
    expect(view.container.querySelectorAll('[data-topbar-loading]')).toHaveLength(1);
    // Spans the same title row as the page title, directly after the h1
    // (the app topbar has no area tag).
    const titleRow = spinner!.parentElement;
    expect(titleRow?.querySelector('h1')).toBeTruthy();
    expect(spinner!.previousElementSibling?.tagName).toBe('H1');
    expect(spinner!.getAttribute('aria-label')).toBeTruthy();

    await act(async () => { handle.current!(false); });
    expect(view.container.querySelector('[data-topbar-loading]')).toBeNull();
  });
});
