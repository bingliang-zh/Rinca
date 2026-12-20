// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  PerfScatter,
  buildTimeTicks,
  scatterCellValue,
  niceIntScale,
  type PerfPoint,
} from '@hub/shared';

const H = 3_600_000;
const D = 86_400_000;

describe('scatter pure helpers', () => {
  const pt = (over: Partial<PerfPoint> = {}): PerfPoint => ({
    ts: 1_700_000_000_000,
    model: 'm1',
    ttft: 1.5,
    prefill: 420,
    decode: 30,
    e2e: 9,
    burst: false,
    ...over,
  });

  it('reads the selected metric and null for missing metrics', () => {
    expect(scatterCellValue(pt(), 'ttft')).toBe(1.5);
    expect(scatterCellValue(pt(), 'prefill')).toBe(420);
    expect(scatterCellValue(pt(), 'decode')).toBe(30);
    expect(scatterCellValue(pt(), 'e2e')).toBe(9);
    expect(scatterCellValue(pt({ ttft: null }), 'ttft')).toBeNull();
    expect(scatterCellValue(pt({ prefill: null }), 'prefill')).toBeNull();
  });
});

describe('buildTimeTicks', () => {
  it('uses ordered, in-window labels appropriate for day and week ranges', () => {
    const from = 1_700_000_000_000;
    const day = buildTimeTicks(from, from + D);
    const week = buildTimeTicks(from, from + 7 * D);
    expect(day).toHaveLength(8);
    expect(day.every((t) => t.left >= 0 && t.left < 100 && /^\d{2}:\d{2}$/.test(t.label))).toBe(true);
    expect(week.length).toBeGreaterThanOrEqual(6);
    expect(week.length).toBeLessThanOrEqual(9);
    expect(week.every((t, i) => /^\d{2}-\d{2}$/.test(t.label) && (i === 0 || t.left > week[i - 1].left))).toBe(true);
    expect(buildTimeTicks(from, from)).toEqual([]);
  });
});

// Only the measured dimensions are relevant to these scatter tests.
class MockResizeObserver {
  observe() {}
  disconnect() {}
  unobserve() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.isConnected ? 522 : 0;
  });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.isConnected ? 198 : 0;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('PerfScatter rendering', () => {
  const from = 1_700_000_000_000;
  const to = from + 3 * D;
  const points: PerfPoint[] = [
    { ts: from + 1 * H, model: 'm1', ttft: 1, prefill: 500, decode: 40, e2e: 6 },
    { ts: from + 2 * H, model: 'm1', ttft: 2, prefill: 300, decode: null, e2e: 12 },
    { ts: from + 1 * D, model: 'm2', ttft: 4, prefill: null, decode: 25, e2e: 20 },
    // Non-streaming request: only e2e is derivable.
    { ts: from + 2 * D, model: 'm2', ttft: null, prefill: null, decode: null, e2e: 3 },
  ];

  const renderScatter = (over: { models?: string[]; metric?: 'ttft' | 'prefill' | 'decode' | 'e2e' } = {}) =>
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={points}
        models={over.models ?? ['m1', 'm2']}
        metric={over.metric ?? 'ttft'}
        colorFor={(m) => (m === 'm1' ? '#f38ba8' : '#7aa2f7')}
        yFormat={(v) => `${v} s`}
        timeLabel={(ts) => new Date(ts).toISOString()}
        emptyLabel="No data"
        ariaLabel="test scatter"
      />,
    );

  it('plots one dot per visible request (dot + hover halo each)', () => {
    renderScatter({ metric: 'ttft' });
    // m1:2 + m2:1 rows carry ttft, each drawn as dot + hover circle.
    expect(document.querySelectorAll('svg[role="img"]').length).toBe(1);
    expect(document.querySelectorAll('circle').length).toBe(6);
  });

  it('drops requests whose metric is missing but keeps the rest of the window', () => {
    renderScatter({ metric: 'prefill' });
    // Only m1's first row (500) and second row (300) carry prefill.
    expect(document.querySelectorAll('circle').length).toBe(4);
  });

  it('keeps every model-filtered-out request off the canvas', () => {
    renderScatter({ models: ['m1'], metric: 'e2e' });
    // m1 rows: 2 (6s, 12s) — m2's e2e rows are filtered by the caller's models.
    expect(document.querySelectorAll('circle').length).toBe(4);
    const legend = screen.getAllByText('m1').length;
    expect(screen.queryByText('m2')).toBeNull();
    expect(legend).toBe(1);
  });

  it('renders the full integer tick column (TICKS+1 labels) and both model swatches', () => {
    renderScatter({ metric: 'e2e' });
    // 20s max → nice 5-step integer scale: 20/15/10/5/0 → 5 labels.
    expect(document.querySelectorAll('[data-chart-yaxis] span').length).toBe(5);
    expect(screen.getByText('m1')).toBeTruthy();
    expect(screen.getByText('m2')).toBeTruthy();
  });

  it('renders the empty state when no visible model carries the metric', () => {
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={points}
        models={['m3']}
        metric="ttft"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}`}
        timeLabel={(ts) => `${ts}`}
        emptyLabel="No data"
        ariaLabel="test scatter"
      />,
    );
    expect(screen.getByText('No data')).toBeTruthy();
    expect(document.querySelector('[data-chart-plot]')).toBeNull();
  });
});

describe('PerfScatter burst drawing (spec 30, uncapped)', () => {
  // Mixed window: one normal decode row (30 t/s), one delivery burst
  // (35 t/s measured in a 1 ms window -> flagged by the server), one
  // genuinely fast non-burst row (300 t/s raw).
  const from = 1_700_000_000_000;
  const to = from + D;
  const points: PerfPoint[] = [
    { ts: from + 1 * H, model: 'm1', ttft: 1, prefill: null, decode: 30, e2e: 6, burst: false },
    { ts: from + 2 * H, model: 'm1', ttft: 2, prefill: null, decode: 35, e2e: 2, burst: true },
    { ts: from + 3 * H, model: 'm1', ttft: 0.4, prefill: null, decode: 300, e2e: 1, burst: false },
  ];

  const renderScatter = () =>
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={points}
        models={['m1']}
        metric="decode"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        timeLabel={(ts) => `${ts - from}`}
        emptyLabel="No data"
        ariaLabel="burst test"
        burstLabel="burst — no resolved decode window"
      />,
    );

  // The hover halo (sibling of the data dot) carries the tip lines.
  const labelOf = (c: Element) =>
    c.nextElementSibling?.getAttribute('aria-label') ?? (c.parentElement?.getAttribute('aria-label') ?? '');

  it('draws burst points hollow at their literal rate with the raw rate on the hover only', () => {
    renderScatter();
    const circles = [...document.querySelectorAll('circle')];
    // 3 data dots + 3 hover halos.
    expect(circles.length).toBe(6);
    const hollow = circles.filter((c) => c.getAttribute('fill') === 'none');
    // Exactly one hollow ring — the flagged burst dot — stroked in the
    // model color, radius matching its solid siblings.
    expect(hollow.length).toBe(1);
    expect(hollow[0].getAttribute('stroke')).toBe('#f38ba8');
    expect(Number(hollow[0].getAttribute('r'))).toBe(2.5);
    // The burst dot's hover line carries the localized burst copy.
    const dataDots = circles.filter((c) => Number(c.getAttribute('r')) === 2.5);
    const labels = dataDots.map(labelOf);
    expect(labels.filter((l) => l.includes('no resolved decode window'))).toHaveLength(1);
    expect(labels.some((l) => l.includes('no resolved decode window') && l.includes('35/s'))).toBe(true);
  });

  it('draws every decode point at its literal rate — no display cap on positions or the scale basis', () => {
    renderScatter();
    // Scale basis = {30, 35, 300}: every point contributes its raw value;
    // the former 500 t/s decode display cap is gone.
    const scaleTop = niceIntScale(300, 4).top;
    expect([...document.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent)).toEqual(
      Array.from({ length: 5 }, (_, i) => `${scaleTop * (1 - i / 4)}/s`),
    );
    const dataDots = [...document.querySelectorAll('circle')].filter((c) => Number(c.getAttribute('r')) === 2.5);
    expect(dataDots.length).toBe(3);
    const ys = dataDots.map((c) => Number(c.getAttribute('cy')));
    const plotH = 198 - 10 - 10;
    const yFor = (v: number) => Number((10 + (1 - v / scaleTop) * plotH).toFixed(2));
    // 30, 35 (burst) and 300 t/s all draw literally at their raw values.
    expect(ys).toContain(yFor(35));
    expect(ys).toContain(yFor(30));
    expect(ys).toContain(yFor(300));
    expect(ys.filter((y) => Math.abs(y - yFor(35)) < 0.01).length).toBe(1);
    // No dot orbits above the axis top (PAD_TOP) under its raw value.
    expect(ys.every((y) => y >= 10 - 0.01 && y <= 198 - 10 + 0.01)).toBe(true);
    // Hover reports the RAW reading plainly — no cap marker exists anymore.
    const burstLabel = dataDots
      .filter((c) => Math.abs(Number(c.getAttribute('cy')) - yFor(35)) < 0.01)
      .map(labelOf);
    expect(burstLabel.some((l) => l.includes('35/s'))).toBe(true);
    expect(burstLabel.some((l) => l.includes('(capped)'))).toBe(false);
    // Measured dots keep plain labels too.
    const rawLabel = dataDots.find((c) => Math.abs(Number(c.getAttribute('cy')) - yFor(30)) < 0.01);
    expect(labelOf(rawLabel!)).toBe('3600000 · m1 30/s');
    expect(dataDots.some((c) => labelOf(c).includes('(capped)'))).toBe(false);
  });

  it('keeps prefill bursts literal, uncapped, and solid with a raw-value axis and hover', () => {
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={[
          { ts: from + H, model: 'm1', ttft: 1, prefill: 900, decode: null, e2e: 1, burst: true },
          { ts: from + 2 * H, model: 'm1', ttft: 1, prefill: 120, decode: null, e2e: 1, burst: false },
        ]}
        models={['m1']}
        metric="prefill"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        timeLabel={(ts) => `${ts - from}`}
        emptyLabel="No data"
        ariaLabel="uncapped prefill"
        burstLabel="burst"
      />,
    );
    const dots = [...document.querySelectorAll('circle')].filter((c) => Number(c.getAttribute('r')) === 2.5);
    expect(dots).toHaveLength(2);
    expect(dots.every((dot) => dot.getAttribute('fill') !== 'none')).toBe(true);
    const scaleTop = niceIntScale(900, 4).top;
    const expectedY = 10 + (1 - 900 / scaleTop) * (198 - 10 - 10);
    expect(Number(dots[0].getAttribute('cy'))).toBeCloseTo(expectedY, 2);
    expect(labelOf(dots[0]!)).toBe('3600000 · m1 900/s');
    expect([...document.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent)).toEqual(
      Array.from({ length: 5 }, (_, i) => `${scaleTop * (1 - i / 4)}/s`),
    );
  });

  it('drops burst points and re-derives the scale when showBurst is false (decode)', () => {
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={points}
        models={['m1']}
        metric="decode"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        timeLabel={(ts) => `${ts - from}`}
        emptyLabel="No data"
        ariaLabel="burst off"
        burstLabel="burst — no resolved decode window"
        showBurst={false}
      />,
    );
    const circles = [...document.querySelectorAll('circle')];
    // 2 visible dots + 2 hover halos — the flagged burst point is gone.
    expect(circles.length).toBe(4);
    expect(circles.filter((c) => c.getAttribute('fill') === 'none').length).toBe(0);
    // Scale re-derives from the remaining {30, 300}.
    const scaleTop = niceIntScale(300, 4).top;
    expect([...document.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent)).toEqual(
      Array.from({ length: 5 }, (_, i) => `${scaleTop * (1 - i / 4)}/s`),
    );
  });

  it('shrinks the y scale when hiding bursts removes the scale-dominating point', () => {
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={[
          { ts: from + H, model: 'm1', ttft: 1, prefill: null, decode: 30, e2e: 6, burst: false },
          { ts: from + 2 * H, model: 'm1', ttft: 2, prefill: null, decode: 900, e2e: 2, burst: true },
        ]}
        models={['m1']}
        metric="decode"
        colorFor={() => '#f38ba8'}
        yFormat={(v) => `${v}/s`}
        timeLabel={(ts) => `${ts - from}`}
        emptyLabel="No data"
        ariaLabel="burst rescale"
        showBurst={false}
      />,
    );
    // Burst (900) hidden: the scale basis is {30}, not {30, 900}.
    const scaleTop = niceIntScale(30, 4).top;
    expect([...document.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent)).toEqual(
      Array.from({ length: 5 }, (_, i) => `${scaleTop * (1 - i / 4)}/s`),
    );
  });

  it('leaves non-rate metrics untouched (no hollowing, no capping)', () => {
    render(
      <PerfScatter
        fromMs={from}
        toMs={to}
        points={[{ ts: from + H, model: 'm1', ttft: 1, prefill: null, decode: null, e2e: 6, burst: true }]}
        models={['m1']}
        metric="e2e"
        colorFor={() => '#7aa2f7'}
        yFormat={(v) => `${v} s`}
        timeLabel={(ts) => `${ts - from}`}
        emptyLabel="No data"
        ariaLabel="non-rate"
      />,
    );
    const circles = [...document.querySelectorAll('circle')];
    expect(circles.length).toBe(2);
    expect(circles.filter((c) => c.getAttribute('fill') === 'none').length).toBe(0);
    expect([...document.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent)).toEqual(
      ['8 s', '6 s', '4 s', '2 s', '0 s'],
    );
  });
});
