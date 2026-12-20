// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { UsageView } from '@hub/shared';
import type { DailyByKeyRow, DailyByModelRow, DailyRow, UsageDailyBundle, UsageLoaders, UsageRecentRow, UsageScope, UsageStrings, UsageSurfaceSpec, UsageTotals } from '@hub/shared';

/**
 * Regression: with the global key selector on "all keys" (keyId === ''), the
 * MUI Select control must still display the "All keys" label. `value=""`
 * used to render an empty control box (MUI skips the empty-string child).
 */

const ZERO_TOTALS: UsageTotals = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0,
  totalRequests: 0, successRate: null,
};

const daily = vi.fn<(scope: UsageScope) => Promise<UsageDailyBundle>>(async () => ({ summary: ZERO_TOTALS, byModel: [], series: [], byModelDaily: [], byKeyDaily: [] }));
const loaders: UsageLoaders = {
  daily,
  models: vi.fn(async () => []),
  recent: vi.fn(async () => ({ rows: [], total: 0 })),
  perf: vi.fn(async (_scope: UsageScope) => null),
};

const spec: UsageSurfaceSpec = {
  id: 'llm',
  cardLayout: 'llm',
  costAvailable: true,
  labels: { requests: 'Requests', input: 'Input', output: 'Output', cacheRead: 'Cache read', cost: 'Est. Cost' },
};

const perfStrings = {
  title: 'Request performance',
  loading: 'Loading perf',
  sampled: 'Showing {shown} of {total} (sampled)',
  burstLabel: 'burst — no resolved decode window',
  ttft: { title: 'TTFT', caption: 'TTFT caption', empty: 'No TTFT data' },
  prefill: { title: 'Prefill', caption: 'Prefill caption', empty: 'No prefill data' },
  decode: { title: 'Decode', caption: 'Decode caption', empty: 'No decode data' },
  e2e: { title: 'E2E', caption: 'E2E caption', empty: 'No e2e data' },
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
  perf: perfStrings,
};

function renderView() {
  return render(
    <UsageView
      surface="llm"
      surfaceSpec={spec}
      loaders={loaders}
      keys={[{ id: 'key_1', label: 'bl-test' }]}
      strings={strings}
      formatDateTime={(ts) => String(ts)}
      formatDay={(iso) => iso}
      storagePrefix="p3"
    />,
  );
}

function keyCombobox(container: HTMLElement): HTMLElement {
  const combos = Array.from(container.querySelectorAll('[role="combobox"]'));
  const key = combos.find((el) => el.closest('.usage-filter-key') ?? `${el.className}`.includes('usage-filter-key'));
  if (!key) throw new Error('key selector not found');
  return key as HTMLElement;
}

describe('usage global key selector', () => {
  afterEach(() => cleanup());

  it('shows the "All keys" label in the control when no key is selected', async () => {
    const view = renderView();
    await waitFor(() => expect(loaders.daily).toHaveBeenCalled());
    const box = keyCombobox(view.container);
    expect(box.textContent).toContain('All keys');
    expect(box.textContent).not.toBe('\u200b');
  });

  it('shows the key name after selecting a key, and keeps the all-keys scope visible when cleared', async () => {
    const view = renderView();
    await waitFor(() => expect(loaders.daily).toHaveBeenCalled());
    const box = keyCombobox(view.container);
    fireEvent.mouseDown(box);
    fireEvent.click(view.getByText('bl-test', { exact: true }));
    await waitFor(() => expect(box.textContent).toBe('bl-test'));
    // Scope sent back to the loaders is the real key id…
    expect(daily.mock.calls.at(-1)?.[0]).toMatchObject({ keyId: 'key_1' });
    // …and choosing "All keys" again maps to the empty scope (restored label).
    fireEvent.mouseDown(box);
    fireEvent.click(view.getByText('All keys', { exact: true }));
    await waitFor(() => expect(box.textContent).toBe('All keys'));
    expect(daily.mock.calls.at(-1)?.[0]).toMatchObject({ keyId: '' });
  });

  it('switches the daily chart from per-model to per-key stacks and shares the metric choices', async () => {
    const summary: UsageTotals = {
      ...ZERO_TOTALS,
      inputTokens: 300,
      outputTokens: 30,
      requests: 3,
      totalRequests: 3,
      successRate: 1,
    };
    const series: DailyRow[] = [{
      date: '2026-09-13',
      inputTokens: 300,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.03,
      requests: 3,
    }];
    const byModel: DailyByModelRow[] = [{
      ...series[0],
      model: 'model-a',
    }];
    const byKey: DailyByKeyRow[] = [
      { ...series[0], apiKeyId: 'key_1', requests: 2, inputTokens: 200, outputTokens: 20 },
      { ...series[0], apiKeyId: 'key_2', requests: 1, inputTokens: 100, outputTokens: 10 },
    ];
    daily.mockResolvedValueOnce({
      summary,
      byModel: [{ model: 'model-a', ...series[0] }],
      series,
      byModelDaily: byModel,
      byKeyDaily: byKey,
    });

    const view = renderView();
    await waitFor(() => expect(view.container.querySelectorAll('rect[data-chart-bar]').length).toBeGreaterThan(0));
    const breakdown = view.container.querySelector('.usage-daily-breakdown [role="combobox"]');
    if (!breakdown) throw new Error('daily breakdown selector not found');
    expect(breakdown.textContent).toContain('Per model');

    fireEvent.mouseDown(breakdown);
    fireEvent.click(view.getByText('Per key', { exact: true }));
    await waitFor(() => expect(breakdown.textContent).toContain('Per key'));
    expect(view.container.querySelector('[data-chart-legend]')?.textContent).toContain('bl-test');

    const dailyMetric = view.container.querySelector('.usage-daily-metric [role="combobox"]');
    if (!dailyMetric) throw new Error('daily metric selector not found');
    fireEvent.mouseDown(dailyMetric);
    const metricOptions = Array.from(view.getAllByRole('option')).map((option) => option.textContent);
    expect(metricOptions).toContain('input');
    expect(metricOptions).toContain('cost');
  });
});

function recentRow(overrides: Partial<UsageRecentRow>): UsageRecentRow {
  return {
    requestId: 'req_1',
    timestamp: 1_700_000_000_000,
    apiKeyId: 'key_1',
    model: 'model-a',
    provider: 'bl',
    publicPath: '/v1/chat/completions',
    upstreamPath: null,
    endpoint: null,
    reasoningEffort: null,
    inputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: 0.001,
    status: 200,
    stream: false,
    error: null,
    duration: 1.5,
    ttft: null,
    prefillTps: null,
    decode: null,
    decodeTps: null,
    metricsAvailable: false,
    ...overrides,
  };
}

describe('usage request performance scoping + stream display', () => {
  afterEach(() => cleanup());

  it('reuses the page-level model selector for request performance (no perf-local selector)', async () => {
    const perf = vi.fn(async (_scope: UsageScope) => ({ days: 7, fromMs: 0, toMs: 1, dates: [], rows: [], models: ['model-a'], points: [], sampled: false, total: 0 }));
    const perfLoaders: UsageLoaders = {
      daily,
      models: vi.fn(async () => [{ provider: 'test', model: 'model-a' }]),
      recent: vi.fn(async () => ({ rows: [], total: 0 })),
      perf,
    };
    const view = render(
      <UsageView
        surface="llm"
        surfaceSpec={spec}
        loaders={perfLoaders}
        keys={[{ id: 'key_1', label: 'bl-test' }]}
        strings={strings}
        formatDateTime={(ts) => String(ts)}
        formatDay={(iso) => iso}
        storagePrefix="p3-perf"
      />,
    );
    await waitFor(() => expect(perf).toHaveBeenCalled());
    // The section renders but carries no model selector of its own…
    expect(view.container.querySelector('.usage-filter-perf-model')).toBeNull();
    // …so the initial perf call uses the unmodelled page scope…
    expect(perf.mock.calls.at(-1)?.[0]).toMatchObject({ model: '', keyId: '' });
    // …and selecting a model at the top of the page rescopes the perf refetch.
    const combo = view.container.querySelector('.usage-filter-model [role="combobox"]');
    if (!combo) throw new Error('page model selector not found');
    fireEvent.mouseDown(combo);
    fireEvent.click(view.getByText('test / model-a', { exact: true }));
    await waitFor(() => expect(perf.mock.calls.at(-1)?.[0]).toMatchObject({ model: 'model-a' }));
  });

  it('prints stream values as raw lower-case booleans in the table and detail group', async () => {
    const rowLoaders: UsageLoaders = {
      ...loaders,
      recent: vi.fn(async () => ({
        rows: [recentRow({ requestId: 'req_stream' , stream: true }), recentRow({ requestId: 'req_nostream', stream: false })],
        total: 2,
      })),
    };
    const view = render(
      <UsageView
        surface="llm"
        surfaceSpec={spec}
        loaders={rowLoaders}
        keys={[{ id: 'key_1', label: 'bl-test' }]}
        strings={strings}
        formatDateTime={(ts) => String(ts)}
        formatDay={(iso) => iso}
        storagePrefix="p3"
      />,
    );
    const streamCells = () => Array.from(view.container.querySelectorAll('.usage-cell-stream')).map((el) => el.textContent);
    await waitFor(() => expect(streamCells()).toEqual(['true', 'false']));
    // Lower-case raw values, never the capitalized "True"/"False".
    for (const cell of streamCells()) {
      expect(['true', 'false']).toContain(cell);
    }
    // Detail group (expanded row) uses the same raw values.
    const streamRow = view.container.querySelector('tr[aria-expanded="false"] td:nth-child(1)')?.closest('tr')!;
    fireEvent.click(streamRow);
    await waitFor(() => {
      const detailValues = Array.from(view.container.querySelectorAll('.usage-detail-item b')).map((el) => el.textContent);
      expect(detailValues).toContain('true');
    });
  });
});
