/**
 * Integer "nice" scale for usage-chart y-axes (all of them, per spec 30):
 * every tick value must be a whole number of the axis unit — no fractional
 * axis readings like 53.25 or $1.37. The plotted data still uses full
 * precision; only the tick labels (and their gridlines) snap.
 *
 * The step snaps to the 1/2/5 mantissa family (standard axis "nice"
 * numbers) and is rounded UP to the next integer, so with `ticks`
 * divisions the labels 0, step, 2·step, …, ticks·step are all integers
 * and `top` carries a small, standard headroom above the data max.
 */
export interface IntScale {
  /** Whole-number spacing between adjacent ticks. */
  step: number;
  /** Axis maximum = step × ticks (≥ data max, whole-number ticks throughout). */
  top: number;
}

export function niceIntScale(max: number, ticks = 4): IntScale {
  if (!Number.isFinite(max) || max <= 0) return { step: 1, top: ticks };
  const raw = max / ticks;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / pow;
  const mantissa = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  // Sub-unit mantissas (e.g. a $0.3/day cost axis) ceil to 1 so the ticks
  // stay integers in the axis's natural unit.
  const step = Math.max(1, Math.ceil(mantissa * pow - 1e-9));
  return { step, top: step * ticks };
}
