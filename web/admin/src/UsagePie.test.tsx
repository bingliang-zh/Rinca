// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UsagePie, type PieRow } from '@hub/shared';

const rows: PieRow[] = [
  { model: 'gpt-a', requests: 10, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 100, costUsd: 1.2345 },
  { model: 'gpt-b', requests: 3, inputTokens: 300, outputTokens: 150, cacheReadTokens: 0, costUsd: 0.9 },
];

describe('shared UsagePie instant hover pop-out', () => {
  afterEach(() => cleanup());

  const tipFor = (row: PieRow) => [row.model, `Requests: ${row.requests}`, `Input: ${row.inputTokens}`, `Output: ${row.outputTokens}`, `Cache read: ${row.cacheReadTokens}`, `Cost: $${row.costUsd.toFixed(4)}`];

  it('uses no native SVG <title> tooltips', () => {
    const { container } = render(<UsagePie rows={rows} metric="cost" emptyLabel="none" tip={tipFor} />);
    expect(container.querySelectorAll('svg title')).toHaveLength(0);
  });

  it('pops out instantly on the first hover event and follows the cursor', () => {
    const { container } = render(<UsagePie rows={rows} metric="cost" emptyLabel="none" tip={tipFor} />);
    const paths = container.querySelectorAll('svg path');
    expect(paths).toHaveLength(2);
    fireEvent.mouseOver(paths[0], { clientX: 10, clientY: 10 });
    const tip = screen.getByRole('tooltip');
    const lines = [...tip.children].map((el) => el.textContent);
    expect(lines).toEqual(['gpt-a', 'Requests: 10', 'Input: 1000', 'Output: 500', 'Cache read: 100', 'Cost: $1.2345']);
    expect(tip.style.left).toBe('24px');
    expect(tip.style.top).toBe('24px');
    fireEvent.mouseMove(paths[0], { clientX: 30, clientY: 20 });
    expect(tip.style.left).toBe('44px');
    expect(tip.style.top).toBe('34px');
    fireEvent.mouseOut(paths[0]);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('renders a single-line string tip as one row', () => {
    const { container } = render(<UsagePie rows={rows} metric="requests" emptyLabel="none" tip={(row) => `${row.model}: ${row.requests}`} />);
    fireEvent.mouseOver(container.querySelector('svg path')!, { clientX: 10, clientY: 10 });
    const tip = screen.getByRole('tooltip');
    expect(tip.children).toHaveLength(1);
    expect(tip.textContent).toBe('gpt-a: 10');
  });
});

describe('shared UsagePie geometry: a pie, not a ring', () => {
  afterEach(() => cleanup());

  it('renders filled center-anchored wedge paths, never ring circles', () => {
    const { container } = render(<UsagePie rows={rows} metric="cost" emptyLabel="none" />);
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg!.querySelector('circle')).toBeNull();
    const paths = [...svg!.querySelectorAll('path')];
    expect(paths).toHaveLength(2);
    for (const p of paths) {
      expect(p.getAttribute('d')!.startsWith('M 0 0')).toBe(true);
      expect(p.getAttribute('fill')).toBeTruthy();
      expect(p.getAttribute('stroke')).toBeFalsy();
    }
    // largest slice (gpt-a ≈ 71.4%): large-arc flag set on its arc
    expect(paths[0].getAttribute('d')).toContain('1 1');
  });

  it('renders a single model as a full filled disc', () => {
    const { container } = render(<UsagePie rows={[rows[0]]} metric="requests" emptyLabel="none" />);
    const paths = [...container.querySelectorAll('path')];
    expect(paths).toHaveLength(1);
    const d = paths[0].getAttribute('d')!;
    expect(d).not.toContain('M 0 0');
    expect((d.match(/ A /g) ?? []).length).toBe(2);
    expect(paths[0].getAttribute('fill')).toBe('#5b8def');
  });
});

describe('shared UsagePie zero-cost slices', () => {
  afterEach(() => cleanup());

  const rowsWithZero: PieRow[] = [
    { model: 'gpt-a', requests: 10, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 100, costUsd: 1.2345 },
    { model: 'qwen-selfhost', requests: 3, inputTokens: 300, outputTokens: 150, cacheReadTokens: 0, costUsd: 0 },
  ];

  it('keeps zero-cost models in the cost share view with showZeroSlices on', () => {
    const { container } = render(<UsagePie rows={rowsWithZero} metric="cost" emptyLabel="none" showZeroSlices />);
    const legend = [...container.querySelectorAll('li')];
    expect(legend.map((el) => el.textContent)).toEqual(['gpt-a$1.2345100.0%', 'qwen-selfhost$0.00000.0%']);
    // zero-area slice: the wedge path collapses to a zero-length arc
    const paths = container.querySelectorAll('svg path');
    expect(paths).toHaveLength(2);
    expect(paths[1].getAttribute('d')).toBe('M 0 0 L 0 -100 A 100 100 0 0 1 0 -100 Z');
  });

  it('still drops zero-cost models by default and shows the empty state when all are zero', () => {
    const { container } = render(<UsagePie rows={rowsWithZero} metric="cost" emptyLabel="none" />);
    expect(container.querySelectorAll('li')).toHaveLength(1);
    const { container: allZero } = render(
      <UsagePie rows={[rowsWithZero[1]]} metric="cost" emptyLabel="none" showZeroSlices />,
    );
    expect(allZero.querySelector('[data-usage-pie-empty]')).not.toBeNull();
  });
});
