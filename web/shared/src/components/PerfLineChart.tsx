import styles from './ChartFrame.module.css';
import { ChartTipLayer, useChartTip } from './ChartTip';
import { PERF_PAD_BOTTOM, PERF_PAD_TOP, PERF_TICKS, PerfChartLegend, usePerfPlotSize } from './PerfChartShared';
import { niceIntScale } from './chartScale';
import type { PerfPoint } from './PerfScatter';

/**
 * Request-performance line chart (DESIGN §8): one line per model over dense
 * local dates, comparing a per-day statistic (avg/p95/p99) of time to
 * first token, decode throughput, or end-to-end time.
 *
 * Frame conventions match `DailyChart`: `chart box` → `chart grid`
 * (y gutter | plot | x row) + HTML legend. The plot is PIXEL-EXACT: a
 * ResizeObserver measures the plot div and the svg `viewBox` equals those
 * CSS pixels, so stroke widths and dot radii never stretch. Nothing renders
 * before the first measurement. The empty state unmounts the plot div; the
 * same observer is re-bound to the fresh node when the frame returns.
 *
 * Data semantics (mirrors the server): a (day, model) without a successful
 * metric-carrying request is a HOLLOW marker on the baseline (`no data`),
 * never a fake zero, and paths break across gaps instead of drawing a false
 * segment. Y-axis ticks on this and every usage chart are WHOLE numbers
 * (niceIntScale, spec 30); hover values keep full precision. Hover uses the
 * instant shared `ChartTipLayer` pop-out.
 */

export interface PerfStatsPoint {
  avg: number;
  p95: number;
  p99: number;
}

export interface DailyPerfRow {
  provider?: string | null;
  date: string;
  model: string;
  /** seconds — start -> first output token, streaming rows only. */
  ttft: PerfStatsPoint | null;
  /**
   * tokens/s — (input + cache-read) ÷ TTFT, streaming rows only.
   * Average/equivalent rate: the observed start → first-token window
   * includes upstream queue + network, so the value is always ≤ the
   * engine's true prefill speed; the UI renders it with that caveat.
   */
  prefill: PerfStatsPoint | null;
  /** tokens/s — output ÷ first→last-token window, streaming rows only. */
  decode: PerfStatsPoint | null;
  /** seconds — end − start, all rows. */
  e2e: PerfStatsPoint | null;
}

export interface PerfStatsResponse {
  days: number;
  dates: string[];
  rows: DailyPerfRow[];
  models: string[];
  /**
   * Per-request scatter series (spec 30): the raw points rendered by the
   * admin usage tab. Kept alongside the daily cell summaries — one
   * response serves both, and the old wire fields stay stable.
   */
  fromMs: number;
  toMs: number;
  points: PerfPoint[];
  /** True when points were thinned to the server cap (spec 30). */
  sampled: boolean;
  /** All in-window successful requests, before sampling. */
  total: number;
}

export type PerfMetric = 'ttft' | 'prefill' | 'decode' | 'e2e';
export type PerfStat = 'avg' | 'p95' | 'p99';

/** The selected cell value, or null when the (day, model) has no data. */
export function perfCellValue(row: DailyPerfRow, metric: PerfMetric, stat: PerfStat): number | null {
  const cell = row[metric];
  return cell === null ? null : cell[stat];
}

/** Max over the visible models for the selected stat; null when no data. */
export function perfMaxY(rows: DailyPerfRow[], models: string[], metric: PerfMetric, stat: PerfStat): number | null {
  const byModel = new Map<string, DailyPerfRow[]>();
  for (const row of rows) {
    const list = byModel.get(row.model);
    if (list) list.push(row);
    else byModel.set(row.model, [row]);
  }
  let max: number | null = null;
  for (const model of models) {
    for (const row of byModel.get(model) ?? []) {
      const v = perfCellValue(row, metric, stat);
      if (v !== null && (max === null || v > max)) max = v;
    }
  }
  return max;
}

export interface PerfLineGeometry {
  /** One entry per day — null marks a hollow (no data) baseline dot. */
  points: Array<{ x: number; y: number; value: number } | null>;
  /** Path `d` strings, one per consecutive run of data (gaps break). */
  segments: string[];
}

/**
 * Slot-centered line geometry: x = center of each day slot, y scaled into
 * the padded plot box. Values that are null break the path — the segments
 * never stretch across a missing day.
 */
export function perfLineGeometry(
  w: number,
  h: number,
  nDays: number,
  values: Array<number | null>,
  maxV: number,
  padTop: number,
  padBottom: number,
): PerfLineGeometry {
  const slot = nDays > 0 ? w / nDays : 0;
  const yFor = (v: number) => padTop + (1 - v / maxV) * (h - padTop - padBottom);
  const fmt = (n: number) => Number(n.toFixed(2));
  const points: PerfLineGeometry['points'] = new Array(nDays).fill(null);
  const segments: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) {
      segments.push(run.join(' '));
      run = [];
    }
  };
  for (let i = 0; i < nDays; i++) {
    const v = i < values.length ? values[i] : null;
    if (v === null || Number.isNaN(v)) {
      flush();
      continue;
    }
    const x = fmt((i + 0.5) * slot);
    const y = fmt(yFor(v));
    points[i] = { x, y, value: v };
    run.push(run.length === 0 ? `M ${x} ${y}` : `L ${x} ${y}`);
  }
  flush();
  return { points, segments };
}

export interface PerfLineChartProps {
  /** Dense local dates, oldest → newest. */
  dates: string[];
  /** Sparse per-(date, model) rows for the same window. */
  rows: DailyPerfRow[];
  /** Visible models, in legend order. */
  models: string[];
  metric: PerfMetric;
  stat: PerfStat;
  colorFor: (model: string) => string;
  /** Y-axis + hover formatting for the selected metric. */
  yFormat: (value: number) => string;
  emptyLabel: string;
  ariaLabel: string;
}

/** Hollow no-data marker sits on the plot baseline. */
const HOLLOW_LIFT = 5;

export function PerfLineChart({
  dates,
  rows,
  models,
  metric,
  stat,
  colorFor,
  yFormat,
  emptyLabel,
  ariaLabel,
}: PerfLineChartProps) {
  const { tip, handlers } = useChartTip();
  const maxV = perfMaxY(rows, models, metric, stat);
  /** The frame (plot + svg) exists only when a visible model carries the metric. */
  const frameVisible = models.length > 0 && maxV !== null;
  const { plotRef, size } = usePerfPlotSize(frameVisible);

  if (!frameVisible) {
    return (
      <div className={styles.box} data-chart-box>
        <div className={styles.empty} data-chart-empty>{emptyLabel}</div>
      </div>
    );
  }

  const n = dates.length;
  const w = size?.w ?? 0;
  const h = size?.h ?? 0;
  const plotH = (h || 0) - PERF_PAD_TOP - PERF_PAD_BOTTOM;
  /*
   * Integer-tick axis ceiling (spec 30): gutter labels and gridlines snap
   * to whole numbers of the axis unit; the plot scales against this
   * ceiling instead of the raw data max, so data points sit on tick
   * multiples. Hover values keep full precision.
   */
  const scaleTop = niceIntScale(maxV ?? 0, PERF_TICKS).top;
  const byDateByModel = new Map<string, Map<string, DailyPerfRow>>();
  for (const row of rows) {
    const day = byDateByModel.get(row.date);
    if (day) day.set(row.model, row);
    else byDateByModel.set(row.date, new Map([[row.model, row]]));
  }
  const labelEvery = Math.max(1, Math.floor(n / 6));
  const xLabels: { left: number; label: string }[] = [];
  for (let i = 0; i < n; i++) {
    if (i % labelEvery !== 0 && i !== n - 1) continue;
    xLabels.push({ left: ((i + 0.5) / n) * 100, label: dates[i].slice(5) });
  }

  return (
    <div className={styles.box} data-chart-box>
      <div className={styles.grid} data-chart-grid>
        <div className={styles.yAxis} data-chart-yaxis aria-hidden="true">
          {/* Integer ticks only (spec 30): scaleTop = step·TICKS. */}
          {Array.from({ length: PERF_TICKS + 1 }, (_, i) => (
            <span key={i} style={{ top: `${(i / PERF_TICKS) * 100}%` }}>{yFormat(scaleTop * (1 - i / PERF_TICKS))}</span>
          ))}
        </div>
        <div className={styles.plot} data-chart-plot ref={plotRef}>
          {w > 0 && h > 0 && (
            <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel}>
              {Array.from({ length: PERF_TICKS + 1 }, (_, i) => {
                const y = PERF_PAD_TOP + (i / PERF_TICKS) * plotH;
                return <line key={i} className={styles.gridLine} x1={0} x2={w} y1={y} y2={y} vectorEffect="non-scaling-stroke" />;
              })}
              {models.map((model) => {
                const values = dates.map((date) => {
                  const row = byDateByModel.get(date)?.get(model);
                  return row ? perfCellValue(row, metric, stat) : null;
                });
                const geo = perfLineGeometry(w, h, n, values, scaleTop, PERF_PAD_TOP, PERF_PAD_BOTTOM);
                const color = colorFor(model);
                return (
                  <g key={model}>
                    {geo.segments.map((d, s) => (
                      <path key={`s${s}`} d={d} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
                    ))}
                    {geo.points.map((p, i) => {
                      const x = p ? p.x : Number(((i + 0.5) * (w / n)).toFixed(2));
                      const cy = p ? p.y : h - HOLLOW_LIFT;
                      const lines = p
                        ? [`${dates[i]} · ${model}`, `${stat}: ${yFormat(p.value)}`]
                        : [`${dates[i]} · ${model}`, 'no data'];
                      return (
                        <g key={i}>
                          {p
                            ? <circle cx={p.x} cy={p.y} r={3.5} fill={color} />
                            : <circle cx={x} cy={cy} r={3.5} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
                          <circle
                            cx={x}
                            cy={cy}
                            r={9}
                            fill="transparent"
                            pointerEvents="all"
                            aria-label={lines.join(' ')}
                            {...handlers(lines)}
                          />
                        </g>
                      );
                    })}
                  </g>
                );
              })}
            </svg>
          )}
        </div>
        <div aria-hidden="true" />
        <div className={styles.xAxis} data-chart-xaxis aria-hidden="true">
          {xLabels.map((t) => (
            <span key={t.label + t.left} style={{ left: `${t.left}%`, transform: `translateX(${t.left < 8 ? '0%' : t.left > 92 ? '-100%' : '-50%'})` }}>
              {t.label}
            </span>
          ))}
        </div>
      </div>
      <PerfChartLegend models={models} colorFor={colorFor} />
      <ChartTipLayer tip={tip} />
    </div>
  );
}
