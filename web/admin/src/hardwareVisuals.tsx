/**
 * Display-only visual encoding for the Hardware Monitor Realtime view:
 * pie gauges, three-tone fill bars, and the temperature gauge.
 *
 * Every threshold here is a presentation convention, never a health
 * verdict: sensors keep reporting raw values, collection/availability
 * semantics are unchanged, and the same data renders identically without
 * the visuals. The contract is documented in
 * docs/spec/24-hardware-monitor.md (Admin UI / Realtime).
 */
import type { CSSProperties } from 'react';

export type HardwareTone = 'ok' | 'warn' | 'error';

export interface ToneBreaks {
  warn: number;
  error: number;
}

/** Capacity usage (system/unified memory, storage, filesystems):
 *    ok below 70, warn 70-89.99, error at 90 and above. */
export const CAPACITY_TONE_BREAKS: ToneBreaks = { warn: 70, error: 90 };
/** Activity load (CPU/GPU utilization, power against a reported limit):
 *    ok below 60, warn 60-84.99, error at 85 and above. */
export const ACTIVITY_TONE_BREAKS: ToneBreaks = { warn: 60, error: 85 };
/** Display-only temperature bands used only when a sensor reports no
 *    warning/critical limits of its own. */
export const TEMPERATURE_FALLBACK_BANDS: ToneBreaks = { warn: 70, error: 90 };

export function clampUnit(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

export function percentTone(
  percent: number | null | undefined,
  breaks: ToneBreaks = CAPACITY_TONE_BREAKS,
): HardwareTone | null {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return null;
  if (percent >= breaks.error) return 'error';
  if (percent >= breaks.warn) return 'warn';
  return 'ok';
}

export interface TemperatureBands {
  tone: HardwareTone | null;
  /** Scale end, always above the current reading and the error band. */
  domainMax: number;
  /** Band start positions as fractions of the scale, 0-1. */
  warnFrac: number;
  errorFrac: number;
}

/**
 * Three-band scale for a temperature reading. Sensor-provided
 * warning/critical limits win; the flat fallback bands only apply where a
 * limit is missing, and the scale always extends past both the reading and
 * the error band so the gauge never clips.
 */
export function temperatureBands(
  temperatureC: number | null | undefined,
  warningC: number | null | undefined,
  criticalC: number | null | undefined,
): TemperatureBands {
  const error = criticalC ?? TEMPERATURE_FALLBACK_BANDS.error;
  const domainMax = Math.max(error, temperatureC ?? 0) + 10;
  let warn = warningC ?? Math.round(TEMPERATURE_FALLBACK_BANDS.warn);
  if (warn >= error) warn = Math.round(error * 0.75);
  const tone: HardwareTone | null =
    temperatureC === null || temperatureC === undefined
      ? null
      : temperatureC >= error
        ? 'error'
        : temperatureC >= warn
          ? 'warn'
          : 'ok';
  return {
    tone,
    domainMax,
    warnFrac: Math.min(0.999, Math.max(0.001, warn / domainMax)),
    errorFrac: Math.min(0.999, Math.max(0.002, error / domainMax)),
  };
}

/** Polar point for fraction-of-turn `frac` (0 = 12 o'clock, clockwise);
 *    same convention as the shared UsagePie geometry. */
function piePoint(frac: number, r: number): [number, number] {
  const a = (frac - 0.25) * 2 * Math.PI;
  return [Math.round(r * Math.cos(a) * 100) / 100, Math.round(r * Math.sin(a) * 100) / 100];
}

/** Filled wedge `d`: center -> arc -> center. A full turn renders as a disc
 *    (two half arcs) because a single 360-degree arc collapses. */
export function wedgePath(frac: number, r: number): string {
  if (frac >= 1 - 1e-9) {
    return `M 0 ${-r} A ${r} ${r} 0 1 1 0 ${r} A ${r} ${r} 0 1 1 0 ${-r} Z`;
  }
  const [x0, y0] = piePoint(0, r);
  const [x1, y1] = piePoint(frac, r);
  return `M 0 0 L ${x0} ${y0} A ${r} ${r} 0 ${frac > 0.5 ? 1 : 0} 1 ${x1} ${y1} Z`;
}

export interface PieGaugeProps {
  /** 0-100; null renders the muted track with no invented value. */
  percent: number | null;
  /** Activity ramp (CPU/GPU/power) vs the capacity ramp (memory/storage). */
  activity?: boolean;
  size?: number;
  /** Accessible name, e.g. "CPU utilization". */
  label: string;
}

export function PieGauge({ percent, activity = false, size = 16, label }: PieGaugeProps) {
  const breaks = activity ? ACTIVITY_TONE_BREAKS : CAPACITY_TONE_BREAKS;
  const tone = percentTone(percent, breaks);
  const value = percent === null || percent === undefined || !Number.isFinite(percent)
    ? null
    : Math.min(100, Math.max(0, percent));
  const frac = value === null ? null : value / 100;
  return (
    <svg
      className={`hardware-pie${tone ? ` is-${tone}` : ' is-unknown'}`}
      style={{ width: size, height: size }}
      viewBox="-12 -12 24 24"
      role="img"
      aria-label={value === null ? `${label}: no data` : `${label} ${Math.round(value)}%`}
    >
      <circle className="hardware-pie-track" r={10} />
      {frac !== null && frac > 0 && <path className="hardware-pie-wedge" d={wedgePath(frac, 10)} />}
    </svg>
  );
}

export interface ToneBarProps {
  /** 0-100 fill; null renders the empty scale with no invented value. */
  percent: number | null;
  /** Scale band positions in percent of the bar (burns same vars). */
  warnPercent: number;
  errorPercent: number;
  /** Tone of the fill; null renders an empty scale. */
  tone: HardwareTone | null;
  /** Accessible name, e.g. "System memory". */
  label: string;
  /** Shared instant tooltip text (consumer-localized). */
  title?: string;
}

function ToneBar({ percent, warnPercent, errorPercent, tone, label, title }: ToneBarProps) {
  const value = percent === null || percent === undefined || !Number.isFinite(percent)
    ? null
    : Math.min(100, Math.max(0, percent));
  const style = {
    '--hw-break-warn': `${Math.min(99, Math.max(1, warnPercent))}%`,
    '--hw-break-error': `${Math.min(99, Math.max(2, errorPercent))}%`,
  } as CSSProperties & Record<string, string>;
  return (
    <span
      className={`hardware-bar${tone ? ` is-${tone}` : ' is-unknown'}`}
      style={style}
      role="img"
      aria-label={label}
      data-tooltip={title}
    >
      <span className="hardware-bar-scale" aria-hidden="true" />
      {value !== null && value > 0 && (
        <span className="hardware-bar-fill" style={{ width: `${value}%` }} />
      )}
    </span>
  );
}

export interface UsageBarProps {
  percent: number | null;
  activity?: boolean;
  label: string;
  title?: string;
}

export function UsageBar({ percent, activity = false, label, title }: UsageBarProps) {
  const breaks = activity ? ACTIVITY_TONE_BREAKS : CAPACITY_TONE_BREAKS;
  return (
    <ToneBar
      percent={percent}
      warnPercent={breaks.warn}
      errorPercent={breaks.error}
      tone={percentTone(percent, breaks)}
      label={label}
      title={title}
    />
  );
}

export interface TemperatureBarProps {
  temperatureC: number | null;
  warningC: number | null;
  criticalC: number | null;
  label: string;
  title?: string;
}

export function TemperatureBar({ temperatureC, warningC, criticalC, label, title }: TemperatureBarProps) {
  const bands = temperatureBands(temperatureC, warningC, criticalC);
  const value = temperatureC === null || !Number.isFinite(temperatureC)
    ? null
    : (temperatureC / bands.domainMax) * 100;
  return (
    <ToneBar
      percent={value}
      warnPercent={bands.warnFrac * 100}
      errorPercent={bands.errorFrac * 100}
      tone={bands.tone}
      label={label}
      title={title}
    />
  );
}

export interface MemoryPoolStats {
  usedBytes: number | null;
  totalBytes: number | null;
  utilizationPercent: number | null;
}

export interface MemoryPoolsProps {
  /** System (host-only) pool; null hides the row. Never merged with unified. */
  system: MemoryPoolStats | null;
  /** Unified pool; null hides the row. Never merged with system. */
  unified: MemoryPoolStats | null;
  /** Dedicated accelerator pool; null or no usable data hides the row. */
  gpu: MemoryPoolStats | null;
  /** Single combined pool (no split available), rendered as one row. */
  fallback?: MemoryPoolStats | null;
  /** Renders one line per pool from the caller (used / total / percent). */
  caption: (pool: MemoryPoolStats) => string;
  compact?: boolean;
}

const EMPTY_POOL: MemoryPoolStats = { usedBytes: null, totalBytes: null, utilizationPercent: null };

/**
 * Memory is rendered as one horizontal three-tone bar per physical pool,
 * in fixed order Sys / Uni / GPU with abbreviated labels. Pools are never
 * merged: a scope that reports both host-only and unified memory shows two
 * rows, and a scope with no split data at all falls back to one combined
 * row (or a single empty Sys row when there is no data anywhere).
 */
export function MemoryPools({
  system,
  unified,
  gpu,
  fallback = null,
  caption,
  compact = false,
}: MemoryPoolsProps) {
  const gpuUsable = gpu !== null && (gpu.utilizationPercent !== null || gpu.usedBytes !== null);
  const rows: Array<{ id: string; label: string; pool: MemoryPoolStats }> = [];
  if (system !== null) rows.push({ id: 'system', label: 'Sys', pool: system });
  if (unified !== null) rows.push({ id: 'unified', label: 'Uni', pool: unified });
  if (rows.length === 0) {
    rows.push({
      id: 'combined',
      label: fallback !== null ? 'Sys + Uni' : 'Sys',
      pool: fallback ?? EMPTY_POOL,
    });
  }
  if (gpuUsable) rows.push({ id: 'gpu', label: 'GPU', pool: gpu as MemoryPoolStats });
  return (
    <div className={`hardware-pools${compact ? ' is-compact' : ''}`}>
      {rows.map((row) => (
        <div className="hardware-pool-row" key={row.id}>
          <span className="hardware-pool-label">{row.label}</span>
          <UsageBar
            percent={row.pool.utilizationPercent}
            label={`${row.label} memory`}
            title={row.pool.utilizationPercent === null ? `${row.label} memory: no data` : undefined}
          />
          <span className="hardware-pool-value">{caption(row.pool)}</span>
        </div>
      ))}
    </div>
  );
}
