// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import {
  PerfLineChart,
  niceIntScale,
  perfCellValue,
  perfLineGeometry,
  perfMaxY,
  type DailyPerfRow,
} from '@hub/shared';

const point = (avg: number): DailyPerfRow['ttft'] => ({ avg, p95: avg * 1.2, p99: avg * 1.4 });

describe('PerfLineChart pure helpers', () => {
  it('reads the selected stat from a cell and null for missing metrics', () => {
    const r: DailyPerfRow = { date: '2026-08-26', model: 'm1', ttft: { avg: 1, p95: 2, p99: 3 }, decode: null, prefill: null, e2e: null };
    expect(perfCellValue(r, 'ttft', 'avg')).toBe(1);
    expect(perfCellValue(r, 'ttft', 'p99')).toBe(3);
    expect(perfCellValue(r, 'decode', 'avg')).toBeNull();
    expect(perfCellValue(r, 'e2e', 'p95')).toBeNull();
  });

  it('takes the max over the visible models only, null when every cell is missing', () => {
    const rows: DailyPerfRow[] = [
      { date: '2026-08-26', model: 'm1', ttft: { avg: 10, p95: 20, p99: 30 }, decode: null, prefill: null, e2e: null },
      { date: '2026-08-26', model: 'm2', ttft: { avg: 5, p95: 7, p99: 9 }, decode: { avg: 100, p95: 100, p99: 100 }, prefill: null, e2e: null },
      { date: '2026-08-26', model: 'm3', ttft: null, decode: { avg: 50, p95: 60, p99: 70 }, prefill: null, e2e: null },
    ];
    expect(perfMaxY(rows, ['m1'], 'ttft', 'p95')).toBe(20);
    expect(perfMaxY(rows, ['m1', 'm2', 'm3'], 'ttft', 'p99')).toBe(30);
    expect(perfMaxY(rows, ['m2', 'm3'], 'decode', 'avg')).toBe(100);
    expect(perfMaxY(rows, ['m2', 'm3'], 'e2e', 'avg')).toBeNull();
    expect(perfMaxY(rows, ['m1', 'm2'], 'ttft', 'avg')).toBe(10);
    expect(perfMaxY(rows, ['hidden-model'], 'ttft', 'avg')).toBeNull();
  });

  it('centers points in day slots, scales y, and breaks segments across gaps', () => {
    const g = perfLineGeometry(100, 100, 4, [null, 5, 10, null], 10, 10, 10);
    expect(g.points).toEqual([
      null,
      { x: 37.5, y: 50, value: 5 },
      { x: 62.5, y: 10, value: 10 },
      null,
    ]);
    expect(g.segments).toEqual(['M 37.5 50 L 62.5 10']);

    // Single data days: a dot without a connecting line.
    const single = perfLineGeometry(100, 100, 4, [0, null, 4, null], 4, 10, 10);
    expect(single.points).toEqual([
      { x: 12.5, y: 90, value: 0 },
      null,
      { x: 62.5, y: 10, value: 4 },
      null,
    ]);
    expect(single.segments).toEqual(['M 12.5 90', 'M 62.5 10']);

    // A fully missing series stays hollow everywhere.
    const none = perfLineGeometry(50, 80, 3, [null, null, null], 1, 8, 8);
    expect(none.points).toEqual([null, null, null]);
    expect(none.segments).toEqual([]);
  });
});

describe('PerfLineChart rendering', () => {
  afterEach(() => cleanup());

  const dates = ['2026-08-24', '2026-08-25', '2026-08-26'];

  it('renders the empty state when no visible model carries the metric', () => {
    render(
      <PerfLineChart
        dates={dates}
        rows={[{ date: '2026-08-26', model: 'm1', ttft: null, decode: null, prefill: null, e2e: null }]}
        models={['m1']}
        metric="ttft"
        stat="avg"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        emptyLabel="No ttft data in range"
        ariaLabel="ttft"
      />,
    );
    expect(screen.getByText('No ttft data in range')).toBeTruthy();
  });

  it('renders the frame, x ticks and legend for a series with a hollow day', () => {
    render(
      <PerfLineChart
        dates={dates}
        rows={[
          { date: '2026-08-24', model: 'm1', ttft: null, decode: null, prefill: null, e2e: null },
          { date: '2026-08-25', model: 'm1', ttft: point(10), decode: null, prefill: null, e2e: point(1) },
          { date: '2026-08-26', model: 'm1', ttft: point(8), decode: null, prefill: null, e2e: point(2) },
        ]}
        models={['m1']}
        metric="ttft"
        stat="avg"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        emptyLabel="No ttft data in range"
        ariaLabel="ttft"
      />,
    );
    // X-axis gutter ticks (date.slice(5)) and the legend entry.
    expect(screen.getByText('08-24')).toBeTruthy();
    expect(screen.getByText('08-25')).toBeTruthy();
    expect(screen.getByText('08-26')).toBeTruthy();
    expect(screen.getByText('m1')).toBeTruthy();
  });
});

/**
 * Regression: switching the model selector to a model with no data for the
 * metric unmounts the plot div, and the browser delivers one final
 * ResizeObserver event for that DETACHED node (width 0). With a deps-`[]`
 * measurement effect, that delivery zeroed the size and the remounted frame
 * was never measured again — permanently blank ttft/decode panels.
 */
describe('PerfLineChart frame remount rebind', () => {
  class MockResizeObserver {
    static instances: MockResizeObserver[] = [];
    target: Element | null = null;
    disconnected = false;
    private cb: (entries: Array<{ target: Element }>) => void;
    constructor(cb: (entries: Array<{ target: Element }>) => void) {
      this.cb = cb;
      MockResizeObserver.instances.push(this);
    }
    observe(el: Element) {
      this.target = el;
      this.disconnected = false;
    }
    disconnect() {
      this.target = null;
      this.disconnected = true;
    }
    unobserve() {
      this.target = null;
      this.disconnected = true;
    }
    /** The browser fails a removed node's final geometry delivery at 0. */
    deliverStale() {
      if (!this.disconnected && this.target) this.cb([{ target: this.target }]);
    }
  }

  beforeEach(() => {
    MockResizeObserver.instances = [];
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.isConnected ? 522 : 0;
    });
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return this.isConnected ? 198 : 0;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    MockResizeObserver.instances = [];
  });

  it('re-measures the remounted plot node after an empty-state detour', () => {
    const dates = ['2026-08-24', '2026-08-25', '2026-08-26'];
    const view = (rows: DailyPerfRow[], model: string) => (
      <PerfLineChart
        dates={dates}
        rows={rows}
        models={[model]}
        metric="ttft"
        stat="avg"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        emptyLabel="No ttft data in range"
        ariaLabel="ttft"
      />
    );

    const { rerender, container } = render(
      view(
        [
          { date: '2026-08-24', model: 'rich', ttft: point(10), decode: null, prefill: null, e2e: null },
          { date: '2026-08-25', model: 'rich', ttft: point(8), decode: null, prefill: null, e2e: null },
          { date: '2026-08-26', model: 'rich', ttft: point(12), decode: null, prefill: null, e2e: null },
        ],
        'rich',
      ),
    );
    // Initial frame measured: the viewBox equals the measured CSS size.
    expect(container.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 522 198');

    // Switch to a model without ttft data: the plot node unmounts...
    rerender(
      view(
        [
          { date: '2026-08-24', model: 'bare', ttft: null, decode: null, prefill: null, e2e: point(3) },
          { date: '2026-08-25', model: 'bare', ttft: null, decode: null, prefill: null, e2e: point(4) },
          { date: '2026-08-26', model: 'bare', ttft: null, decode: null, prefill: null, e2e: point(5) },
        ],
        'bare',
      ),
    );
    expect(screen.getByText('No ttft data in range')).toBeTruthy();
    // ...and the browser delivers the detached node's final event (width 0).
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.deliverStale();
    });

    // Back to a model with data: the fresh plot node must be measured again.
    rerender(
      view(
        [
          { date: '2026-08-24', model: 'rich', ttft: point(10), decode: null, prefill: null, e2e: null },
          { date: '2026-08-25', model: 'rich', ttft: point(8), decode: null, prefill: null, e2e: null },
          { date: '2026-08-26', model: 'rich', ttft: point(12), decode: null, prefill: null, e2e: null },
        ],
        'rich',
      ),
    );
    const svg = container.querySelector('svg');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 522 198');
  });
});

describe('niceIntScale (spec 30: whole-number y ticks)', () => {
  it('snaps 1/2/5 mantissa steps and rounds up to whole numbers', () => {
    expect(niceIntScale(71)).toEqual({ step: 20, top: 80 });
    expect(niceIntScale(666.4)).toEqual({ step: 200, top: 800 });
    expect(niceIntScale(166.8)).toEqual({ step: 50, top: 200 });
    expect(niceIntScale(1_413_000)).toEqual({ step: 500_000, top: 2_000_000 });
    expect(niceIntScale(80)).toEqual({ step: 20, top: 80 });
  });

  it('keeps ticks integral even when the data max is a sub-unit fraction', () => {
    // A $0.3/day cost axis must not render $0.08/$0.16/$0.24/$0.32.
    expect(niceIntScale(0.28)).toEqual({ step: 1, top: 4 });
    expect(niceIntScale(1)).toEqual({ step: 1, top: 4 });
  });

  it('degrades to a 0..ticks integer ladder for empty/invalid input', () => {
    expect(niceIntScale(0)).toEqual({ step: 1, top: 4 });
    expect(niceIntScale(Number.NaN)).toEqual({ step: 1, top: 4 });
  });
});

describe('PerfLineChart integer axis labels', () => {
  afterEach(() => cleanup());

  it('labels every y gutter with a whole-number reading of the unit', () => {
    const dates = ['2026-08-24', '2026-08-25', '2026-08-26'];
    const rows: DailyPerfRow[] = [
      { date: '2026-08-24', model: 'm1', ttft: { avg: 19, p95: 22, p99: 24 }, prefill: null, decode: null, e2e: null },
      { date: '2026-08-25', model: 'm1', ttft: null, prefill: null, decode: null, e2e: null },
      { date: '2026-08-26', model: 'm1', ttft: { avg: 3, p95: 4, p99: 5 }, prefill: { avg: 45, p95: 60, p99: 80 }, decode: null, e2e: null },
    ];
    const { container } = render(
      <PerfLineChart
        dates={dates}
        rows={rows}
        models={['m1']}
        metric="ttft"
        stat="avg"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v} s`}
        emptyLabel="No ttft data in range"
        ariaLabel="ttft"
      />,
    );
    // avg stat: max 19 → raw 4.75 → mantissa 5 → step 5, top 20 — labels
    // from the whole-number ceiling, never fractional data values.
    const yLabels = [...container.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent);
    expect(yLabels).toEqual(['20 s', '15 s', '10 s', '5 s', '0 s']);
  });
});
