// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { UsagePage } from './UsagePage';
import { LangProvider } from './i18n/i18n';

const base = {
  apiKeyId: 'key_1',
  publicPath: '/api/self-host/v1/chat/completions',
  upstreamPath: '/chat/completions',
  endpoint: '/api/self-host/v1/chat/completions',
  reasoningEffort: 'high',
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 10,
  cacheWriteTokens: 0,
  costUsd: 0.01,
  durationMs: 2500,
  duration: 2.5,
  ttft: 0.2,
  decode: 2.1,
  decodeTps: 23.8,
  metricsAvailable: true,
};
const streamRow = { ...base, requestId: 'req_stream', timestamp: 1_700_000_002_000, model: 'gpt-5.5', provider: 'openai', status: 200, stream: true, error: null };
const nonStreamRow = { ...base, requestId: 'req_nonstream', timestamp: 1_700_000_001_000, model: 'deepseek-v4-flash-0731', provider: 'self-host', status: 200, stream: false, error: null };
const errorRow = { ...base, requestId: 'req_err', timestamp: 1_700_000_000_000, model: 'claude-4.5-sonnet', provider: 'anthropic', status: 502, stream: true, error: 'upstream timeout' };
const ROWS = [streamRow, nonStreamRow, errorRow];

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function mockUsageFetch(rows: typeof ROWS = ROWS) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/summary')) {
      return jsonResponse({
        summary: {
          inputTokens: 300,
          outputTokens: 150,
          cacheReadTokens: 30,
          cacheWriteTokens: 0,
          costUsd: 0.03,
          requests: rows.length,
          totalRequests: rows.length,
          successRate: rows.filter((row) => row.status >= 200 && row.status < 300 && !row.error).length / rows.length,
        },
        byModel: [],
      });
    }
    if (url.includes('/daily')) {
      return jsonResponse({
        days: 7,
        series: [],
        summary: {
          inputTokens: 300,
          outputTokens: 150,
          cacheReadTokens: 30,
          cacheWriteTokens: 0,
          costUsd: 0.03,
          requests: rows.length,
          totalRequests: rows.length,
          successRate: rows.filter((row) => row.status >= 200 && row.status < 300 && !row.error).length / rows.length,
        },
        byModel: [],
        byModelDaily: [],
      });
    }
    if (url.includes('/models')) return jsonResponse({ models: ['gpt-5.5'], providerModels: [{ provider: 'openai', model: 'gpt-5.5' }] });
    if (url.includes('/perf')) {
      return jsonResponse({
        days: 7,
        fromMs: 0,
        toMs: 1_700_000_000_000,
        dates: [],
        rows: [],
        models: ['gpt-5.5'],
        points: [{ ts: 1_700_000_001_000, model: 'gpt-5.5', ttft: 0.2, prefill: 600, decode: 23.8, e2e: 2.5 }],
        sampled: false,
        total: 1,
      });
    }
    if (url.includes('/recent')) {
      return jsonResponse({ rows, total: rows.length, limit: 20, offset: 0, days: 7 });
    }
    throw new Error(`unexpected usage fetch: ${url}`);
  }));
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/usage/llm']}>
      <LangProvider>
        <UsagePage token="test-key" />
      </LangProvider>
    </MemoryRouter>,
  );
}

function rowByModel(container: HTMLElement, model: string): HTMLTableRowElement {
  const rows = Array.from(container.querySelectorAll('tbody tr'));
  const hit = rows.find((r) => r.querySelector('td:nth-child(2)')?.textContent === model);
  if (!hit) throw new Error(`row for ${model} not found`);
  return hit as HTMLTableRowElement;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Usage stream column', () => {
  it('renders a Stream column between Status and Cost/Duration', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByRole('button', { name: /Stream/ });
    const head = Array.from(view.container.querySelectorAll('thead th')).map((h) => (h.textContent ?? '').replace(/ ?[\u00b7\u2191\u2193]\s*$/, ''));
    expect(head).toContain('Stream');
    await view.findAllByText('gpt-5.5');
    const i = head.indexOf('Stream');
    expect(head[i - 1]).toContain('Status');
    expect(head[i + 1]).toContain('Cost');
    expect(head[i + 2]).toContain('Duration');

    const row = rowByModel(view.container, 'gpt-5.5');
    const cells = Array.from(row.querySelectorAll('td'));
    expect(cells[4].textContent).toBe('200');
    expect(cells[5].className).toBe('usage-cell-stream');
    expect(cells[5].textContent).toBe('true');
    expect(cells[6].textContent).toBe('$0.01');
    expect(cells[7].textContent).toBe('2.50s');

    const row2 = rowByModel(view.container, 'deepseek-v4-flash-0731');
    expect(row2.querySelectorAll('td')[5].textContent).toBe('false');
  });
});

describe('Usage request-list expansion', () => {
  it('lets multiple detail rows expand independently', async () => {
    mockUsageFetch();
    const view = renderPage();

    // 'gpt-5.5' also appears in the perf panels' legends — wait on the table
    // header instead, then take the row from the table only.
    await view.findByRole('button', { name: /Stream/ });
    const row1 = rowByModel(view.container, 'gpt-5.5');
    const row2 = rowByModel(view.container, 'deepseek-v4-flash-0731');

    fireEvent.click(row1);
    expect(row1.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(row2);
    expect(row1.getAttribute('aria-expanded')).toBe('true');
    expect(row2.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelectorAll('.usage-detail')).toHaveLength(2);

    fireEvent.click(row1);
    expect(row1.getAttribute('aria-expanded')).toBe('false');
    expect(row2.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelectorAll('.usage-detail')).toHaveLength(1);
  });

  it('shows an error group in the detail of failed requests', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByText('claude-4.5-sonnet');
    const row = rowByModel(view.container, 'claude-4.5-sonnet');
    expect(row.className).toContain('usage-row-err');
    expect(row.querySelector('td.usage-cell-stream')?.textContent).toBe('true');

    fireEvent.click(row);
    const grid = row.nextElementSibling?.querySelector('.usage-detail');
    expect(grid).not.toBeNull();
    expect(grid?.querySelectorAll('.usage-detail-group')).toHaveLength(5);
    expect(grid?.textContent).toContain('Error');
    expect(grid?.textContent).toContain('upstream timeout');
  });
});

describe('Usage page scope', () => {
  it('has no global key selector (the page is scoped to its own key)', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findAllByText('gpt-5.5');
    expect(view.container.querySelector('.usage-filter-key')).toBeNull();
    expect(view.container.textContent).not.toContain('All keys');
  });

  it('renders the recent-request time with a 24-hour clock', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByRole('button', { name: /Stream/ });
    const row = rowByModel(view.container, 'gpt-5.5');
    const time = row.querySelector('time');
    expect(time).not.toBeNull();
    expect(time?.textContent).toMatch(/\d{1,2}:\d{2}/);
    expect(time?.textContent).not.toMatch(/[AP]M/i);
  });

  it('offers a rolling 24-hour range and colors the request success rate', async () => {
    mockUsageFetch();
    const view = renderPage();

    const rate = await view.findByText('66.7%');
    expect(view.container.querySelector('.usage-card .label')?.textContent).toBe('REQ / SR');
    expect(view.container.querySelector('.usage-card .value')?.textContent).toBe('3 / 66.7%');
    expect(rate.className).toContain('usage-card-success-error');
    expect(rate.parentElement?.className).toContain('usage-card-value-inline');

    const period = view.container.querySelector('.usage-filter-period [role="combobox"]');
    expect(period).not.toBeNull();
    fireEvent.mouseDown(period!);
    expect(await view.findByText('Last 24 hours', { exact: true })).toBeTruthy();
  });

  it('loads the shared-template endpoints (daily, models, recent, perf) and no separate aggregates', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByRole('button', { name: /Stream/ });
    const urls = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url.includes('/summary'))).toBe(false);
    expect(urls.some((url) => url.includes('/daily-by-model'))).toBe(false);
    expect(urls.filter((url) => url.includes('/api/usage/')).length).toBe(4);
  });
});

describe('Usage request performance (shared-layer parity with the admin)', () => {
  const pairs = [{ provider: 'one / region', model: 'shared/model' }, { provider: 'two', model: 'shared/model' }, { provider: null, model: 'shared/model' }];
  async function mountProviderFilter() {
    mockUsageFetch();
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/models')
      ? jsonResponse({ models: ['shared/model'], providerModels: pairs })
      : original(input, init)));
    const view = renderPage();
    await vi.waitFor(() => {
      expect(view.container.querySelector('.usage-filter-model [role="combobox"]')).not.toBeNull();
      expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/models'))).toBe(true);
    }, { interval: 5 });
    const combo = view.container.querySelector('.usage-filter-model [role="combobox"]')!;
    const selectModel = async (name: string) => {
      fireEvent.mouseDown(combo);
      // Scope option lookup to the menu, not the whole chart-heavy page.
      const option = await vi.waitFor(() => {
        const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
        expect(listbox).not.toBeNull();
        return within(listbox!).getByText(name, { exact: true });
      }, { interval: 5 });
      expect(option.getAttribute('role')).toBe('option');
      fireEvent.click(option);
    };
    const assertScope = async (pair: typeof pairs[number]) => vi.waitFor(() => {
      for (const endpoint of ['daily', 'recent', 'perf']) {
        const call = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes(`/${endpoint}?`)).at(-1)!;
        const params = new URL(call, 'http://localhost').searchParams;
        expect(params.get('model')).toBe(pair.model);
        expect(params.get('provider')).toBe(pair.provider);
        expect(params.get('providerIsNull')).toBe(pair.provider === null ? '1' : null);
      }
    }, { interval: 5 });
    return { selectModel, assertScope };
  }
  it.each(pairs)('selects duplicate model ids for provider $provider and resets the filter', async (pair) => {
    const { selectModel, assertScope } = await mountProviderFilter();
    await selectModel(`${pair.provider ?? 'Unknown provider'} / ${pair.model}`);
    await assertScope(pair);
    await selectModel('All models');
    await vi.waitFor(() => {
      const call = vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/daily?')).at(-1)!;
      expect(new URL(call, 'http://localhost').searchParams.has('providerIsNull')).toBe(false);
      expect(new URL(call, 'http://localhost').searchParams.has('model')).toBe(false);
    }, { interval: 5 });
  });
  it.each([
    { from: pairs[0], to: pairs[1] },
    { from: pairs[1], to: pairs[2] },
  ])('refetches the same model when provider changes from $from.provider to $to.provider', async ({ from, to }) => {
    const { selectModel, assertScope } = await mountProviderFilter();
    await selectModel(`${from.provider ?? 'Unknown provider'} / ${from.model}`);
    await assertScope(from);
    // No reset or remount: model stays identical while provider identity changes.
    vi.mocked(fetch).mockClear();
    await selectModel(`${to.provider ?? 'Unknown provider'} / ${to.model}`);
    await assertScope(to);
  });
  it('renders the performance section with four scatter panels and no perf-local model selector', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByText('Request performance');
    for (const title of ['Time to first token', 'Prefill rate (estimated)', 'Decode throughput (estimated)', 'End-to-end time']) {
      await view.findByText(title);
    }
    expect(view.container.querySelectorAll('.usage-perf-panel')).toHaveLength(4);
    // The two estimated panels carry an info affordance explaining why the
    // rate is inferred; ttft/e2e do not.
    const helpButtons = Array.from(view.container.querySelectorAll('.usage-perf-panel .usage-card-help'));
    expect(helpButtons).toHaveLength(2);
    expect(helpButtons.every((b) => b.getAttribute('aria-label'))).toBe(true);
    // The section must not carry its own model selector — it reuses the
    // page-level one exactly once.
    expect(view.container.querySelector('.usage-filter-perf-model')).toBeNull();
    expect(view.container.querySelectorAll('.usage-filter-model')).toHaveLength(1);
  });

  it('ships the decode panel burst switch off by default and toggles it', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByText('Decode throughput (estimated)');
    // Exactly one burst switch on the page — in the decode panel header.
    const decodePanel = Array.from(view.container.querySelectorAll('.usage-perf-panel'))
      .find((panel) => panel.textContent?.includes('Decode throughput (estimated)'))!;
    expect(view.container.querySelectorAll('.usage-perf-panel [data-knob-switch]')).toHaveLength(1);
    expect(decodePanel.querySelector('.usage-panel-burst-switch')).toBeTruthy();
    const toggle = view.getByRole('switch', { name: 'Show burst samples' }) as HTMLInputElement;
    // Default off: burst samples stay out of the decode plot.
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(true));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.checked).toBe(false));
  });

  it('renders the section subtitles (daily/model-share/perf captions)', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByText('Request performance');
    const captions = Array.from(view.container.querySelectorAll('.usage-section-caption')).map((el) => el.textContent);
    expect(captions).toContain('The active range and model filters apply here and to the summary cards.');
    expect(captions).toContain('Share within the same filtered usage range.');
    expect(captions).toContain('Each dot is one request in the selected range; no aggregation. Use the model selector to focus one model.');
  });

  it('requests scatter points with the daily bundle scope', async () => {
    mockUsageFetch();
    const view = renderPage();

    await view.findByText('Request performance');
    const urls = vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    const daily = urls.find((url) => url.includes('/daily?'));
    const perf = urls.find((url) => url.includes('/perf?'));
    expect(daily).toBeTruthy();
    expect(perf).toBeTruthy();
    const query = new URL(perf!, 'http://localhost');
    expect(query.searchParams.get('view')).toBe('points');
    query.searchParams.delete('view');
    expect(query.search).toBe(new URL(daily!, 'http://localhost').search);
  });
});
