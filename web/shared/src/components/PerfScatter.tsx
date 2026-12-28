import { memo } from 'react';
import styles from './ChartFrame.module.css';
import { ChartTipLayer, useChartTip } from './ChartTip';
import { PERF_PAD_BOTTOM, PERF_PAD_TOP, PERF_TICKS, PerfChartLegend, usePerfPlotSize } from './PerfChartShared';
import { niceIntScale } from './chartScale';
import type { PerfMetric } from './PerfLineChart';

/**
 * Request-performance SCATTER chart: one dot per request, x = the request's
 * own wall-clock time on a continuous axis, y = the raw metric value — no
 * daily aggregation of any kind (spec 30: the admin usage tab plots each
 * request; the daily cell summaries stay on the wire for other consumers).
 *
 * Frame conventions match `DailyChart`/`PerfLineChart`: `chart box` →
 * `chart grid` (y gutter | plot | x row) + HTML legend. The plot is
 * PIXEL-EXACT (ResizeObserver measured viewBox). Y ticks are whole numbers
 * (spec 30); hover values keep full precision.
 *
 * Rate display rules (spec 30): every rate dot draws at its literal measured
 * value — the former 500 t/s decode display cap was removed. Decode burst
 * dots stay hollow because their decode window cannot represent engine
 * throughput. Hover always reports the raw measured value.
 * Hover uses the instant shared `ChartTipLayer` pop-out.
 */

export interface PerfPoint {
  provider?: string | null;
  /** Request start, ms epoch (server clock). */
  ts: number;
  model: string;
  /** seconds — start → first output token; streaming rows only. */
  ttft: number | null;
  /** tokens/s — (input + cache-read) ÷ ttft; streaming rows only. */
  prefill: number | null;
  /** tokens/s — output ÷ first→last-token window; streaming rows only. */
  decode: number | null;
  /**
   * Delivery burst (server flag, spec 30): output tokens arrived inside an
   * unresolvable decode window. Decode chart draws it hollow at its literal
   * rate; prefill chart treats it like any other measured prefill value.
   */
  burst?: boolean;
  /** seconds — end − start; every successful row. */
  e2e: number | null;
}

export interface PerfScatterData {
  days: number;
  /** Rolling window edges, ms epoch. */
  fromMs: number;
  toMs: number;
  /** One point per successful request, time-sorted. */
  points: PerfPoint[];
  /** Distinct scoped models, sorted. */
  models: string[];
}

/** The selected metric's raw value for this request; null = not derivable. */
export function scatterCellValue(pt: PerfPoint, metric: PerfMetric): number | null {
  return pt[metric];
}

export interface TimeTick {
  /** Percent position across the x row (0..100). */
  left: number;
  label: string;
}
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * X-axis ticks for a time window: the step snaps to the
 * 15m/30m/1h/2h/3h/6h/12h/1d/2d/3d/7d ladder sized so ≤ 8 labels fit.
 * Sub-day steps align on epoch multiples (every ladder step divides the
 * epoch) and label HH:MM in the BROWSER's local time; day steps align on
 * local midnight and label MM-DD.
 */
export function buildTimeTicks(fromMs: number, toMs: number): TimeTick[] {
  const span = toMs - fromMs;
  if (!(span > 0)) return [];
  const MIN = 60_000;
  const H = 3_600_000;
  const D = 86_400_000;
  const ladder = [15 * MIN, 30 * MIN, H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 3 * D, 7 * D];
  const step = ladder.find((c) => span / c <= 8) ?? ladder[ladder.length - 1];
  const dayTicks = step >= D;
  const ticks: TimeTick[] = [];
  let first: number;
  if (dayTicks) {
    const d = new Date(fromMs);
    d.setHours(0, 0, 0, 0);
    first = d.getTime();
    if (first < fromMs) first += step;
    for (let t = first; t <= toMs; t += step) {
      const dd = new Date(t);
      ticks.push({ left: ((t - fromMs) / span) * 100, label: `${pad2(dd.getMonth() + 1)}-${pad2(dd.getDate())}` });
    }
  } else {
    first = Math.ceil(fromMs / step) * step;
    if (!(first >= fromMs)) first = fromMs;
    for (let t = first; t <= toMs; t += step) {
      const dd = new Date(t);
      ticks.push({ left: ((t - fromMs) / span) * 100, label: `${pad2(dd.getHours())}:${pad2(dd.getMinutes())}` });
    }
  }
  return ticks;
}

export interface PerfScatterProps {
  modelLabel?: (model: string) => string;
  /** Rolling window edges, ms epoch. */
  fromMs: number;
  toMs: number;
  /** All in-window points; filtered to `models` ∩ metric internally. */
  points: PerfPoint[];
  /** Visible models, in legend order (caller applies the model filter). */
  models: string[];
  metric: PerfMetric;
  colorFor: (model: string) => string;
  /** Y-axis + hover formatting. */
  yFormat: (value: number) => string;
  /** Hover timestamp formatting (consumer-localized). */
  timeLabel: (ts: number) => string;
  emptyLabel: string;
  ariaLabel: string;
  /** While true, a loading placeholder renders instead of dots or the
      empty state (the caller owns the fetch lifecycle). */
  loading?: boolean;
  /** Copy for the loading placeholder. */
  loadingLabel?: string;
  /** Hover line appended to burst dots (consumer-localized). Optional. */
  burstLabel?: string;
  /**
   * Decode panel only: when false, server-flagged burst points are dropped
   * from the plot entirely and the y scale is recomputed from the remaining
   * points (spec 30 burst-sample visibility toggle). Ignored for other
   * metrics — bursts draw normally there.
   */
  showBurst?: boolean;
}

/** Dot radius / hover halo in plot pixels (viewBox = CSS px). */
const DOT_R = 2.5;
const HOVER_R = 8;

export const PerfScatter = memo(function PerfScatter({
  modelLabel = (model) => model,
  fromMs,
  toMs,
  points,
  models,
  metric,
  colorFor,
  yFormat,
  timeLabel,
  emptyLabel,
  ariaLabel,
  loading = false,
  loadingLabel = '',
  burstLabel,
  showBurst = true,
}: PerfScatterProps) {
  const { tip, handlers } = useChartTip();
  const modelSet = new Set(models);
  // Burst samples toggle (decode panel): hidden bursts leave the visible set
  // before the scale basis is taken, so the y scale re-derives from what
  // remains.
  const hiddenBurst = metric === 'decode' && !showBurst;
  const visible = points.filter((pt) =>
    modelSet.has(pt.model) && pt[metric] !== null && !(hiddenBurst && pt.burst === true));
  // Every dot draws at its literal measured value (no display cap).
  // Decode bursts are hollowed because their decode window cannot
  // represent engine throughput.
  const isBurstFor = (pt: PerfPoint): boolean =>
    metric === 'decode' && pt.burst === true;
  const maxV = visible.length ? Math.max(...visible.map((pt) => pt[metric] as number)) : 0;
  const frameVisible = models.length > 0 && visible.length > 0;
  const { plotRef, size } = usePerfPlotSize(frameVisible);
  const scaleTop = niceIntScale(maxV, PERF_TICKS).top;
  const span = Math.max(1, toMs - fromMs);
  const xFor = (ts: number) => Math.min(1, Math.max(0, (ts - fromMs) / span)) * (size?.w ?? 0);
  const plotH = (size?.h ?? 0) - PERF_PAD_TOP - PERF_PAD_BOTTOM;
  const yFor = (v: number) => PERF_PAD_TOP + (1 - v / scaleTop) * plotH;
  const xTicks = buildTimeTicks(fromMs, toMs);
  const fmtPos = (n: number) => Number(n.toFixed(2));

  // Loading renders before the empty branch: a pending response must never
  // read as "no data" (spec 46 loading state).
  if (loading) {
    return (
      <div className={styles.box} data-chart-box>
        <div className={styles.empty} data-chart-empty role="status">
          <span className="spinner" aria-hidden="true" />
          {loadingLabel}
        </div>
      </div>
    );
  }

  if (!frameVisible) {
    return (
      <div className={styles.box} data-chart-box>
        <div className={styles.empty} data-chart-empty>{emptyLabel}</div>
      </div>
    );
  }

  const w = size?.w ?? 0;
  const h = size?.h ?? 0;

  return (
    <div className={styles.box} data-chart-box>
      <div className={styles.grid} data-chart-grid>
        {/* Integer ticks only (spec 30): scaleTop = step·TICKS. */}
        <div className={styles.yAxis} data-chart-yaxis aria-hidden="true">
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
              {/* Dots are grouped by model so per-model color is one attribute
                  per group segment, and legend order === draw order. */}
              {models.map((model) => {
                const modelPoints = visible.filter((pt) => pt.model === model);
                if (modelPoints.length === 0) return null;
                const color = colorFor(model);
                return (
                  <g key={model} fill={color} opacity={0.8}>
                    {modelPoints.map((pt) => {
                      const x = fmtPos(xFor(pt.ts));
                      const raw = pt[metric] as number;
                      const isBurst = isBurstFor(pt);
                      // Every rate draws at its raw measured value.
                      const y = fmtPos(yFor(raw));
                      const lines = [
                        `${timeLabel(pt.ts)} · ${modelLabel(model)}`,
                        yFormat(raw),
                        isBurst && burstLabel ? burstLabel : null,
                      ].filter((line): line is string => line !== null);
                      return (
                        <g key={`${pt.ts}-${model}`}>
                          {isBurst ? (
                            // Hollow: no resolved decode window (spec 30) —
                            // visually separated from measured-rate dots.
                            <circle
                              cx={x}
                              cy={y}
                              r={DOT_R}
                              fill="none"
                              stroke={color}
                              strokeWidth={1.5}
                              vectorEffect="non-scaling-stroke"
                            />
                          ) : (
                            <circle cx={x} cy={y} r={DOT_R} />
                          )}
                          <circle
                            cx={x}
                            cy={y}
                            r={HOVER_R}
                            fill="transparent"
                            opacity={1}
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
          {xTicks.map((t) => (
            <span key={t.left + t.label} style={{ left: `${t.left}%`, transform: `translateX(${t.left < 8 ? '0%' : t.left > 92 ? '-100%' : '-50%'})` }}>
              {t.label}
            </span>
          ))}
        </div>
      </div>
      <PerfChartLegend models={models} colorFor={colorFor} labelFor={modelLabel} />
      <ChartTipLayer tip={tip} />
    </div>
  );
});
