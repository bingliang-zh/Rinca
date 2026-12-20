import styles from './SortableTable.module.css';

export type SortDir = 'asc' | 'desc';
export type SortState = { column: string | null; direction: SortDir | null };

export function nextSort(prev: SortState, column: string): SortState {
  if (prev.column !== column) return { column, direction: 'desc' };
  if (prev.direction === 'desc') return { column, direction: 'asc' };
  if (prev.direction === 'asc') return { column: null, direction: null };
  return { column, direction: 'desc' };
}

// `null`/`undefined`/empty-string/0 all sort to the bottom regardless of direction.
function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'number') return v === 0;
  if (typeof v === 'string') return v.length === 0;
  return false;
}

export function compare(a: unknown, b: unknown, dir: SortDir): number {
  const aEmpty = isEmpty(a);
  const bEmpty = isEmpty(b);
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  let cmp: number;
  if (typeof a === 'string' && typeof b === 'string') {
    cmp = a.localeCompare(b);
  } else {
    cmp = (a as number) < (b as number) ? -1 : (a as number) > (b as number) ? 1 : 0;
  }
  return dir === 'asc' ? cmp : -cmp;
}

export function SortableTh({
  column, label, sort, onSort,
}: { column: string; label: string; sort: SortState; onSort: (c: string) => void }) {
  const active = sort.column === column && sort.direction !== null;
  const caret = active ? (sort.direction === 'asc' ? ' ↑' : ' ↓') : '';
  return (
    <th
      role="button"
      tabIndex={0}
      onClick={() => onSort(column)}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSort(column); } }}
      className={styles.header}
      aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      {label}<span className={[styles.caret, active && styles.active].filter(Boolean).join(' ')}>{caret || ' ·'}</span>
    </th>
  );
}

export interface ModelUsageRow {
  provider?: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
  reasoning?: ReasoningUsageRow[];
}

export interface ReasoningUsageRow {
  effort: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
}

export function DetailToggle({
  expanded,
  onClick,
  label = 'Detail',
}: {
  expanded: boolean;
  onClick: () => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      className={`${styles.detail} detail-toggle`}
      onClick={onClick}
      aria-label={label || (expanded ? 'Collapse details' : 'Expand details')}
    >
      {expanded ? '▾' : '▸'}{label ? ` ${label}` : ''}
    </button>
  );
}
