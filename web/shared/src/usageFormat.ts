/**
 * Shared usage-surface quantity formatting (app usage tab + pie, available to
 * admin). Distinct from Chart.fmtNum: this is the COMPACT form (1.2k / 3.4M,
 * no thousand separators) used in dense data views.
 */
export function num(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

/** Compact token/quantity formatter: 1.2k / 3.4M. */
export function fmtCompact(n: number | null | undefined): string {
  const value = num(n);
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + 'M';
  if (value >= 1_000) return (value / 1_000).toFixed(1) + 'k';
  return String(value);
}

/**
 * Dense decoded-tokens/s formatter for usage views (rate dot hover + detail
 * rows). Rates are always literal measured values — the former 500 t/s
 * display cap was removed (spec 30). '–' for missing.
 */
export function fmtTps(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '–';
  return n.toFixed(1) + ' tok/s';
}
