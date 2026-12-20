// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DailyChart, type DailyByModelRow, type DailyRow } from '@hub/shared';

const date = (i: number) => `2026-08-${String(i + 1).padStart(2, '0')}`;

function series(days: number): DailyRow[] {
  return Array.from({ length: days }, (_, i) => ({
    date: date(i),
    inputTokens: 1000 * (i + 1),
    outputTokens: 500 * (i + 1),
    cacheReadTokens: 10 * (i + 1),
    cacheWriteTokens: 0,
    costUsd: 0.02 * (i + 1),
    requests: 1 + i,
  }));
}

function byModel(days: number): DailyByModelRow[] {
  const rows: DailyByModelRow[] = [];
  for (let i = 0; i < days; i++) {
    rows.push({ date: date(i), model: 'gpt-a', inputTokens: 600 * (i + 1), outputTokens: 300 * (i + 1), cacheReadTokens: 10 * (i + 1), cacheWriteTokens: 0, costUsd: 0.012 * (i + 1), requests: 1 + 2 * i });
    rows.push({ date: date(i), model: 'gpt-b', inputTokens: 400 * (i + 1), outputTokens: 200 * (i + 1), cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.008 * (i + 1), requests: 1 });
  }
  return rows;
}

describe('shared DailyChart axis layout', () => {
  afterEach(() => cleanup());

  it('renders the axis labels as HTML gutter spans, never as SVG text', () => {
    const { container } = render(
      <DailyChart
        series={series(14)}
        byModel={byModel(14)}
        metric="costUsd"
        modelLabel={(model) => model}
        modelColor={(model) => (model === 'gpt-a' ? '#5b8def' : '#e8a33d')}
      />,
    );
    expect(container.querySelector('svg text')).toBeNull();
    const yLabels = [...container.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent);
    expect(yLabels).toHaveLength(5);
    expect(yLabels[0]).toContain('$');
    expect(yLabels.at(-1)).toBe('$0');
    // Spec 30: whole-dollar ticks only — the $0.28 data max scales against
    // the $4 ceiling instead of rendering $0.07/$0.14/… fractions.
    for (const label of yLabels) expect(label).toMatch(/^\$\d+$/);
    const xLabels = [...container.querySelectorAll('[data-chart-xaxis] span')].map((el) => el.textContent);
    expect(xLabels.length).toBeGreaterThan(1);
    expect(xLabels.at(-1)).toBe('08-14');
  });

  it('pops out the instant per-segment tip on hover (no native <title>)', () => {
    const { container } = render(
      <DailyChart series={series(7)} byModel={byModel(7)} metric="costUsd" modelLabel={(model) => model} modelColor={(model) => model} />,
    );
    // native SVG <title> is the slow path — banned on chart shapes
    expect(container.querySelectorAll('svg title')).toHaveLength(0);
    const bars = container.querySelectorAll('rect[data-chart-bar]');
    expect(bars.length).toBeGreaterThan(0);
    // first day, first segment = top-ranked model (gpt-a)
    fireEvent.mouseOver(bars[0], { clientX: 40, clientY: 40 });
    const tip = screen.getByRole('tooltip');
    const lines = [...tip.children].map((el) => el.textContent);
    expect(lines[0]).toBe('2026-08-01 · gpt-a');
    expect(lines[1]).toBe('$0.01 of $0.02 total');
    fireEvent.mouseMove(bars[0], { clientX: 50, clientY: 60 });
    expect(tip.style.left).toBe('64px');
    expect(tip.style.top).toBe('74px');
    fireEvent.mouseOut(bars[0]);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('renders integer tick labels for whole-number metrics (no fractions)', () => {
    const { container } = render(
      <DailyChart series={series(14)} metric="requests" />,
    );
    const yLabels = [...container.querySelectorAll('[data-chart-yaxis] span')].map((el) => el.textContent);
    // requests max 14 → step 5 → top 20.
    expect(yLabels).toEqual(['20', '15', '10', '5', '0']);
  });

  it('renders the empty state as plain centered text', () => {
    const { container } = render(<DailyChart series={[]} metric="costUsd" />);
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('[data-chart-empty]')?.textContent).toBe('No data in range');
  });
});
