// @vitest-environment jsdom
import { act, cleanup, render, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageLoadingProvider, UsageView, usePageLoading } from '@hub/shared';
import type { UsageDailyBundle, UsageLoaders, UsageScope, UsageStrings, UsageSurfaceSpec, UsageTotals } from '@hub/shared';
import { Layout } from './Layout';

/**
 * The page-loading state is a GLOBAL context (no per-view prop chain):
 * `UsageView` reports its scoped-bundle fetch, the shared Layout's title bar
 * renders ONE standard MUI spinner right of the page title/tag, and the flag
 * resets when the reporting view unmounts (DESIGN.md section 8, loading
 * state).
 */

const ZERO_TOTALS: UsageTotals = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0,
  totalRequests: 0, successRate: null,
};

const spec: UsageSurfaceSpec = {
  id: 'llm',
  cardLayout: 'llm',
  costAvailable: true,
  labels: { requests: 'Requests', input: 'Input', output: 'Output', cacheRead: 'Cache read', cost: 'Est. Cost' },
};

const strings: UsageStrings = {
  unknownProvider: 'Unknown provider',
  empty: 'No usage',
  chartEmpty: 'No data',
  notAvailable: 'N/A',
  cardHelp: (label) => `${label} info`,
  filters: { key: 'Key', allKeys: 'All keys', breakdown: 'Breakdown', perModel: 'Per model', perKey: 'Per key', period: 'Range', model: 'Model', allModels: 'All models', metric: 'Metric' },
  periods: { 1: 'D1', 7: 'D7', 14: 'D14', 30: 'D30', 90: 'D90' },
  sections: { daily: 'Daily', byModel: 'Models', allRequests: 'Requests' },
  sectionCaptions: { daily: 'Daily caption', byModel: 'Model caption', perf: 'Perf caption' },
  metrics: { requests: 'requests', requestsRate: 'REQ / SR', input: 'input', output: 'output', cacheRead: 'cacheRead', cost: 'cost' },
  table: { time: 'Time', model: 'Model', endpoint: 'Endpoint', reasoning: 'Reasoning', status: 'Status', stream: 'Stream', cost: 'Cost', duration: 'Duration' },
  detail: {
    time: 'Time', status: 'Status', stream: 'Stream', duration: 'Duration', provider: 'Provider', model: 'Model',
    endpoint: 'Endpoint', reasoning: 'Reasoning', in: 'In', out: 'Out', cacheRead: 'Cache read', cost: 'Cost',
    ttft: 'TTFT', prefillTps: 'Prefill', decode: 'Decode', decodeTps: 'Decode rate', error: 'Error',
  },
  pager: { prev: 'Prev', next: 'Next' },
  perf: {
    title: 'Request performance',
    loading: 'Loading perf',
    sampled: 'Showing {shown} of {total} (sampled)',
    burstLabel: 'burst — no resolved decode window',
    ttft: { title: 'TTFT', caption: 'TTFT caption', empty: 'No TTFT data' },
    prefill: { title: 'Prefill', caption: 'Prefill caption', empty: 'No prefill data' },
    decode: { title: 'Decode', caption: 'Decode caption', empty: 'No decode data' },
    e2e: { title: 'E2E', caption: 'E2E caption', empty: 'No e2e data' },
  },
};

/** Mirrors what the consumer title bar computes from the shared context. */
function FlagOut() {
  const { loading } = usePageLoading();
  return <span data-testid="flag">{loading ? 'loading' : 'idle'}</span>;
}

function flagOf(container: HTMLElement): string {
  return container.querySelector('[data-testid="flag"]')?.textContent ?? '<missing>';
}

function makeLoaders(daily: (scope: UsageScope) => Promise<UsageDailyBundle>): UsageLoaders {
  return {
    daily,
    models: () => Promise.resolve([]),
    recent: () => Promise.resolve({ rows: [], total: 0 }),
    perf: () => Promise.resolve(null),
  };
}

function deferredBundle(): { promise: Promise<UsageDailyBundle>; resolve: (b: UsageDailyBundle) => void } {
  let resolve: (b: UsageDailyBundle) => void;
  const promise = new Promise<UsageDailyBundle>((r) => { resolve = r; });
  return { promise, resolve: resolve! };
}

describe('global page-loading context (admin)', () => {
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

  it('reports true while the scoped bundle is in flight, false once it lands', async () => {
    const d = deferredBundle();
    const renderView = (on: boolean) => render(
      <PageLoadingProvider>
        <FlagOut />
        {on ? (
          <UsageView
            surface="llm"
            surfaceSpec={spec}
            loaders={makeLoaders(() => d.promise)}
            keys={[{ id: 'key_1', label: 'bl-test' }]}
            strings={strings}
            formatDateTime={(ts) => String(ts)}
            formatDay={(iso) => iso}
            storagePrefix="pl1"
          />
        ) : null}
      </PageLoadingProvider>,
    );
    const view = renderView(true);
    await waitFor(() => expect(flagOf(view.container)).toBe('loading'));
    const bundle: UsageDailyBundle = { summary: ZERO_TOTALS, byModel: [], series: [], byModelDaily: [], byKeyDaily: [] };
    await act(async () => { d.resolve(bundle); });
    await waitFor(() => expect(flagOf(view.container)).toBe('idle'));
  });

  it('resets the global flag when the view unmounts, even mid-flight', async () => {
    const d = deferredBundle();
    const renderView = (on: boolean) => (
      <PageLoadingProvider>
        <FlagOut />
        {on ? (
          <UsageView
            surface="llm"
            surfaceSpec={spec}
            loaders={makeLoaders(() => d.promise)}
            keys={[{ id: 'key_1', label: 'bl-test' }]}
            strings={strings}
            formatDateTime={(ts) => String(ts)}
            formatDay={(iso) => iso}
            storagePrefix="pl2"
          />
        ) : null}
      </PageLoadingProvider>
    );
    const view = render(renderView(true));
    await waitFor(() => expect(flagOf(view.container)).toBe('loading'));
    await act(async () => { view.rerender(renderView(false)); });
    // Provider (and its flag) outlive the view; a remaining consumer sees idle.
    expect(flagOf(view.container)).toBe('idle');
  });

  it('renders the standard MUI spinner in the title bar right of the ADMIN tag', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));

    const handle: { current: ((v: boolean) => void) | null } = { current: null };
    function FlagSetter() {
      const { setLoading } = usePageLoading();
      useEffect(() => {
        handle.current = setLoading;
        return () => { handle.current = null; };
      }, [setLoading]);
      return null;
    }

    const view = render(
      <PageLoadingProvider>
        <MemoryRouter initialEntries={['/llm']}>
          <Layout />
          <FlagSetter />
        </MemoryRouter>
      </PageLoadingProvider>,
    );

    expect(view.queryByRole('progressbar', { name: 'Updating page data' })).toBeNull();
    await act(async () => { handle.current!(true); });
    const spinner = view.getByRole('progressbar', { name: 'Updating page data' });
    // One spinner, in the title row, immediately after the ADMIN tag.
    expect(view.getAllByRole('progressbar', { name: 'Updating page data' })).toHaveLength(1);
    expect(within(spinner.parentElement!).getByRole('heading', { name: 'Dashboard' })).toBeTruthy();
    expect(spinner.previousElementSibling?.textContent).toBe('ADMIN');
    await act(async () => { handle.current!(false); });
    expect(view.queryByRole('progressbar', { name: 'Updating page data' })).toBeNull();
  });

  it('stays inert (no provider crash) when UsageView renders outside a provider', async () => {
    const d = deferredBundle();
    const view = render(
      <UsageView
        surface="llm"
        surfaceSpec={spec}
        loaders={makeLoaders(() => d.promise)}
        strings={strings}
        formatDateTime={(ts) => String(ts)}
        formatDay={(iso) => iso}
        storagePrefix="pl3"
      />,
    );
    // The view still renders and fetches; the context call is a no-op.
    expect(view.container.querySelector('.usage')).toBeTruthy();
    view.unmount();
  });
});
