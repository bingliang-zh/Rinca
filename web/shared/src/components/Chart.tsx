import styles from './ChartFrame.module.css';
import { memo, type ReactElement } from 'react';
import { ChartTipLayer, useChartTip } from './ChartTip';
import { niceIntScale } from './chartScale';

/**
 * Catppuccin Mocha accents — assigned in caller-provided order so adjacent
 * stack segments stay distinct. Same key always lands in the same slot if
 * the caller's ordering is stable.
 */
export const KEY_PALETTE = [
  '#89b4fa', // blue
  '#94e2d5', // teal
  '#a6e3a1', // green
  '#f9e2af', // yellow
  '#fab387', // peach
  '#f38ba8', // red
  '#cba6f7', // mauve
  '#f5c2e7', // pink
];

export interface DailyRow {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
}
export interface DailyByKeyRow extends DailyRow {
  apiKeyId: string | null;
}
export interface DailyByModelRow extends DailyRow {
  provider?: string | null;
  model: string;
}

export type ChartMetric = 'costUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'requests';

/** Fixed-point string without trailing zeros: '1.50' → '1.5', '1.00' → '1'. */
function trimFixed(value: string): string {
  if (!value.includes('.')) return value;
  return value.replace(/0+$/, '').replace(/\.$/, '');
}

export function fmtNum(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n >= 1_000_000) return trimFixed((n / 1_000_000).toFixed(2)) + 'M';
  if (n >= 1_000) return trimFixed((n / 1_000).toFixed(1)) + 'K';
  return n.toLocaleString();
}
export function fmtCost(v: number | null | undefined): string {
  return v != null ? '$' + v.toFixed(4) : '-';
}

interface DailyChartProps {
  series: DailyRow[];
  byKey?: DailyByKeyRow[] | null;
  /** Optional model breakdown. When present, bars are stacked by model. */
  byModel?: DailyByModelRow[] | null;
  metric: ChartMetric;
  /** Optional id → label map; falls back to id slice if missing. */
  keyLabel?: (id: string | null) => string;
  /** Optional model label/color hooks for the model breakdown. */
  modelLabel?: (model: string) => string;
  modelColor?: (model: string, index: number) => string;
  /** Default chart fill color (used when not stacked). */
  defaultFill?: string;
  /** Optional consumer-localized x-axis tick label hook. Defaults to `date.slice(5)`. */
  dateLabel?: (isoDate: string) => string;
  /** Optional consumer-localized empty-state caption. Defaults to 'No data in range'. */
  emptyLabel?: string;
}

export const DailyChart = memo(function DailyChart({
  series,
  byKey,
  byModel,
  metric,
  keyLabel,
  modelLabel,
  modelColor,
  defaultFill = 'var(--accent)',
  dateLabel,
  emptyLabel,
}: DailyChartProps) {
  // The plot SVG is geometry-only (DESIGN §8): bars + gridlines inside a
  // per-day slot viewBox, stretched to the plot width. Axis labels live in
  // HTML gutters so the mono 11px face never ships through
  // preserveAspectRatio="none" and gets stretched.
  const { tip, handlers } = useChartTip();
  const H = 220;
  const SLOT = 24;
  const BAR = 16;
  const n = series.length;
  const totals = series.map((d) => Number(d[metric]) || 0);
  const maxV = Math.max(1e-9, ...totals);
  const isCost = metric === 'costUsd';
  const fmtAxis = (v: number) => isCost ? '$' + v.toFixed(2) : fmtNum(v);
  // Integer-tick axis scale (spec 30): bars and the gutter labels share this
  // whole-number ceiling so the tallest bar reaches a step·k gridline
  // exactly; tooltip values keep full precision via fmtAxis.
  const scale = niceIntScale(maxV, 4);

  if (!series.length || maxV <= 1e-9) {
    return (
      <div className={styles.box} data-chart-box>
        <div className={styles.empty} data-chart-empty>{emptyLabel ?? 'No data in range'}</div>
      </div>
    );
  }

  const W = Math.max(1, n) * SLOT;

  // Horizontal gridlines; y gutter labels come from `scale`.
  const ticks = 4;
  const grid: ReactElement[] = [];
  for (let i = 0; i <= ticks; i++) {
    const y = H * (i / ticks);
    grid.push(<line key={`g${i}`} className={styles.gridLine} x1={0} x2={W} y1={y} y2={y} vectorEffect="non-scaling-stroke" />);
  }

  // X-axis day ticks (~6 across, keep the last day visible).
  const labelEvery = Math.max(1, Math.floor(n / 6));
  const xLabels: { left: number; label: string }[] = [];
  for (let i = 0; i < n; i++) {
    if (i % labelEvery !== 0 && i !== n - 1) continue;
    xLabels.push({ left: ((i + 0.5) / n) * 100, label: dateLabel ? dateLabel(series[i].date) : series[i].date.slice(5) });
  }

  // Bars: stacked by model (the usage page's canonical breakdown), then by
  // key for older consumers, otherwise single color.
  const bars: ReactElement[] = [];
  const legend: { id: string; color: string; label: string }[] = [];

  if (byModel && byModel.length > 0) {
    const byDate = new Map<string, DailyByModelRow[]>();
    for (const r of byModel) {
      const list = byDate.get(r.date) ?? [];
      list.push(r);
      byDate.set(r.date, list);
    }
    const modelTotals = new Map<string, number>();
    for (const r of byModel) modelTotals.set(r.model, (modelTotals.get(r.model) ?? 0) + (Number(r[metric]) || 0));
    const orderedModels = [...modelTotals.entries()].sort((a, b) => b[1] - a[1]).map(([model]) => model);
    const colorByModel = new Map(orderedModels.map((model, i) => [
      model,
      modelColor ? modelColor(model, i) : KEY_PALETTE[i % KEY_PALETTE.length],
    ] as const));

    for (let i = 0; i < n; i++) {
      const day = series[i];
      const x = i * SLOT + (SLOT - BAR) / 2;
      const dayRows = byDate.get(day.date) ?? [];
      const rowsByModel = new Map(dayRows.map((r) => [r.model, r] as const));
      let runningTop = H;
      for (const model of orderedModels) {
        const r = rowsByModel.get(model);
        if (!r) continue;
        const v = Number(r[metric]) || 0;
        if (v <= 0) continue;
        const h = (v / scale.top) * H;
        const y = runningTop - h;
        const total = Number(day[metric]) || 0;
        const label = modelLabel ? modelLabel(model) : model;
        const tipLines = [`${day.date} · ${label}`, `${fmtAxis(v)} of ${fmtAxis(total)} total`];
        bars.push(
          <rect
            key={`b${i}-${model}`}
            className={styles.bar} data-chart-bar
            x={x} y={y} width={BAR} height={h}
            style={{ fill: colorByModel.get(model) }}
            aria-label={tipLines.join(' ')}
            {...handlers(tipLines)}
          />
        );
        runningTop = y;
      }
    }
    for (const model of orderedModels) {
      legend.push({ id: model, color: colorByModel.get(model)!, label: modelLabel ? modelLabel(model) : model });
    }
  } else if (byKey && byKey.length > 0) {
    const byDate = new Map<string, DailyByKeyRow[]>();
    for (const r of byKey) {
      const list = byDate.get(r.date) ?? [];
      list.push(r);
      byDate.set(r.date, list);
    }
    const keyTotals = new Map<string | null, number>();
    for (const r of byKey) keyTotals.set(r.apiKeyId, (keyTotals.get(r.apiKeyId) ?? 0) + (Number(r[metric]) || 0));
    const orderedKeys = [...keyTotals.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const colorByKey = new Map(orderedKeys.map((id, i) => [id, KEY_PALETTE[i % KEY_PALETTE.length]] as const));

    for (let i = 0; i < n; i++) {
      const day = series[i];
      const x = i * SLOT + (SLOT - BAR) / 2;
      const dayRows = byDate.get(day.date) ?? [];
      const rowsByKey = new Map(dayRows.map((r) => [r.apiKeyId, r] as const));
      let runningTop = H;
      for (const kid of orderedKeys) {
        const r = rowsByKey.get(kid);
        if (!r) continue;
        const v = Number(r[metric]) || 0;
        if (v <= 0) continue;
        const h = (v / scale.top) * H;
        const y = runningTop - h;
        const total = Number(day[metric]) || 0;
        const label = keyLabel ? keyLabel(kid) : (kid?.slice(0, 8) ?? 'unknown');
        const tipLines = [`${day.date} · ${label}`, `${fmtAxis(v)} of ${fmtAxis(total)} total`];
        bars.push(
          <rect
            key={`b${i}-${kid}`}
            className={styles.bar} data-chart-bar
            x={x} y={y} width={BAR} height={h}
            style={{ fill: colorByKey.get(kid) }}
            aria-label={tipLines.join(' ')}
            {...handlers(tipLines)}
          />
        );
        runningTop = y;
      }
    }
    for (const kid of orderedKeys) legend.push({
      id: kid ?? 'unknown',
      color: colorByKey.get(kid)!,
      label: keyLabel ? keyLabel(kid) : (kid?.slice(0, 8) ?? 'unknown'),
    });
  } else {
    for (let i = 0; i < n; i++) {
      const v = totals[i];
      const h = (v / scale.top) * H;
      const x = i * SLOT + (SLOT - BAR) / 2;
      const y = H - h;
      const d = series[i];
      const tipLines = [d.date, `Cost: $${(d.costUsd || 0).toFixed(4)}`, `In: ${fmtNum(d.inputTokens)} · Out: ${fmtNum(d.outputTokens)} · Cache: ${fmtNum(d.cacheReadTokens)}`, `Requests: ${fmtNum(d.requests)}`];
      bars.push(
        <rect key={`b${i}`} className={styles.bar} data-chart-bar x={x} y={y} width={BAR} height={h} style={{ fill: defaultFill }} aria-label={tipLines.join(' ')} {...handlers(tipLines)} />
      );
    }
  }

  return (
    <div className={styles.box} data-chart-box>
      <div className={styles.grid} data-chart-grid>
        <div className={styles.yAxis} data-chart-yaxis aria-hidden="true">
          {/* Integer ticks only (spec 30): top..0 in whole-number steps. */}
          {Array.from({ length: ticks + 1 }, (_, i) => (
            <span key={i} style={{ top: `${(i / ticks) * 100}%` }}>{isCost ? `$${scale.step * (ticks - i)}` : fmtNum(scale.step * (ticks - i))}</span>
          ))}
        </div>
        <div className={styles.plot} data-chart-plot>
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {grid}
            {bars}
          </svg>
        </div>
        <div aria-hidden="true" />
        <div className={styles.xAxis} data-chart-xaxis aria-hidden="true">
          {xLabels.map((t) => (
            <span key={t.left} style={{ left: `${t.left}%`, transform: `translateX(${t.left < 8 ? '0%' : t.left > 92 ? '-100%' : '-50%'})` }}>
              {t.label}
            </span>
          ))}
        </div>
      </div>
      {legend.length > 0 && (
        <div className={styles.legend} data-chart-legend>
          {legend.map((l) => (
            <span key={l.id} className={styles.item}>
              <span className={styles.swatch} style={{ background: l.color }} />
              {l.label}
            </span>
          ))}
        </div>
      )}
      <ChartTipLayer tip={tip} />
    </div>
  );
});
