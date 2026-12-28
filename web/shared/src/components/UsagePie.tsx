import { memo } from 'react';
import { fmtCompact } from '../usageFormat';
import { ChartTipLayer, useChartTip } from './ChartTip';
import styles from './UsagePie.module.css';

/** Fixed categorical palette (stable order = stable colors per model slot). */
export const PIE_PALETTE = [
  '#5b8def', '#e8a33d', '#43b58c', '#d9636c',
  '#9a7bd8', '#4fb3c9', '#c2845a', '#8f9bb3',
];

export type PieMetric = 'requests' | 'input' | 'output' | 'cacheRead' | 'cost';

export interface PieRow {
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
}

export interface UsagePieProps {
  modelLabel?: (model: string) => string;
  rows: PieRow[];
  metric: PieMetric;
  /**
   * Keep slices whose value is exactly 0 (e.g. a self-hosted model billed
   * at $0 when the pie metric is cost). Such models would otherwise vanish
   * from the share view entirely; with this flag they render as zero-area
   * slices that stay listable in the legend, where they show their 0.0%
   * share. Values are still sorted descending, so zero slices list last.
   */
  showZeroSlices?: boolean;
  /**
   * Optional shared model-color map (kept in sync with the stacked daily
   * chart). When omitted, colors fall back to the palette's rank order.
   */
  colorFor?: (model: string) => string;
  /** Caption for the empty state (consumer-localized). */
  emptyLabel: string;
  /** Accessible name of the chart (consumer-localized). */
  ariaLabel?: string;
  /**
   * Per-slice hover pop-out rows (consumer-localized). Row-based: the full
   * metric row is provided so the tip can list every metric regardless of
   * the selected pie-share metric. Return a single string, or an array of
   * lines rendered as the multi-line pop-out rows (shared ChartTipLayer,
   * instant on the first hover event). When omitted, slices carry no hover
   * pop-out.
   */
  tip?: (row: PieRow) => string | string[];
  /**
   * Formatter for token-metric values. Defaults to the shared compact form
   * (1.2k / 3.4M); pass a consumer formatter to change density.
   */
  format?: (n: number) => string;
}

/** Polar point for fraction-of-turn `frac` (0 = 12 o'clock, clockwise). */
function piePoint(frac: number, r: number): [number, number] {
  const a = (frac - 0.25) * 2 * Math.PI;
  return [Math.round(r * Math.cos(a) * 100) / 100, Math.round(r * Math.sin(a) * 100) / 100];
}

/** Filled wedge `d`: center → arc → center. A full turn renders as a disc
    (two half arcs) because a single 360° arc collapses. */
function wedgePath(startFrac: number, frac: number, r: number): string {
  if (frac >= 1 - 1e-9) {
    return `M 0 ${-r} A ${r} ${r} 0 1 1 0 ${r} A ${r} ${r} 0 1 1 0 ${-r} Z`;
  }
  const [x1, y1] = piePoint(startFrac, r);
  const [x2, y2] = piePoint(startFrac + frac, r);
  return `M 0 0 L ${x1} ${y1} A ${r} ${r} 0 ${frac > 0.5 ? 1 : 0} 1 ${x2} ${y2} Z`;
}

/** Pure-SVG pie of per-model share for one metric. */
export const UsagePie = memo(function UsagePie({ rows, metric, colorFor, emptyLabel, ariaLabel, tip, showZeroSlices = false, format = fmtCompact, modelLabel = (model) => model }: UsagePieProps) {
  const { tip: chartTip, handlers } = useChartTip();
  const valueOf = (r: PieRow): number => {
    switch (metric) {
      case 'requests': return r.requests;
      case 'input': return r.inputTokens;
      case 'output': return r.outputTokens;
      case 'cacheRead': return r.cacheReadTokens;
      case 'cost': return r.costUsd;
    }
  };

  const visible = rows
    .map((r) => ({ ...r, value: valueOf(r) }))
    .filter((r) => (showZeroSlices ? r.value >= 0 : r.value > 0))
    .sort((a, b) => b.value - a.value);
  const total = visible.reduce((acc, r) => acc + r.value, 0);

  // Zero-value rows are only kept when showZeroSlices is on, but a total of
  // 0 means nothing can be shared at all, so the empty state still wins.
  if (visible.length === 0 || total <= 0) {
    return <div className={styles.empty} data-usage-pie-empty>{emptyLabel}</div>;
  }

  const R = 100;
  let offsetAcc = 0;
  const slices = visible.map((r, i) => {
    const frac = r.value / total;
    const slice = { ...r, frac, startFrac: offsetAcc };
    offsetAcc += frac;
    return { ...slice, color: colorFor ? colorFor(r.model) : PIE_PALETTE[i % PIE_PALETTE.length] };
  });

  const fmt = (r: PieRow): string =>
    metric === 'cost' ? '$' + r.costUsd.toFixed(4) : metric === 'requests' ? String(r.requests) : format(viewValue(r, metric));

  return (
    <div className={styles.pie}>
      <svg viewBox="0 0 260 260" className={styles.svg} role="img" aria-label={ariaLabel}>
        <g transform="translate(130,130)">
          {slices.map((slice) => {
            const rawTip = tip ? tip(slice) : null;
            const tipLines = rawTip == null ? null : Array.isArray(rawTip) ? rawTip : [rawTip];
            return tipLines ? (
              <path
                key={slice.model}
                d={wedgePath(slice.startFrac, slice.frac, R)}
                fill={slice.color}
                aria-label={tipLines.join(' ')}
                {...handlers(tipLines)}
              />
            ) : (
              <path key={slice.model} d={wedgePath(slice.startFrac, slice.frac, R)} fill={slice.color} />
            );
          })}
        </g>
      </svg>
      <ul className={styles.legend}>
        {slices.map((s) => (
          <li key={s.model} className={styles.legendRow}>
            <span className={styles.swatch} style={{ background: s.color }} aria-hidden="true" />
            <span className={styles.model} data-tooltip={modelLabel(s.model)}>{modelLabel(s.model)}</span>
            <span className={styles.value}>{fmt(s)}</span>
            <span className={styles.share}>{(s.frac * 100).toFixed(1)}%</span>
          </li>
        ))}
      </ul>
      <ChartTipLayer tip={chartTip} />
    </div>
  );
});

function viewValue(r: PieRow, metric: Exclude<PieMetric, 'cost' | 'requests'>): number {
  switch (metric) {
    case 'input': return r.inputTokens;
    case 'output': return r.outputTokens;
    case 'cacheRead': return r.cacheReadTokens;
  }
}
