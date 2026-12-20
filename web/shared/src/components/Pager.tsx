import styles from './Pager.module.css';

/**
 * Google-style pager: ‹ Prev / number window / Next ›, single-line flex row.
 *
 * Window rule (see pageItems): 7 pages or fewer render every page; above
 * that it is [first] … [current-2 … current+2] … [last]. `null` items are
 * ellipsis gaps. The current page renders as a solid accent chip
 * (`Pager.module.css`) — the shared "active face"
 * convention, which stays legible on every accent preset in both themes.
 */

export function pageItems(current: number, pageCount: number): (number | null)[] {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i);
  const items: (number | null)[] = [0];
  const lo = Math.max(1, current - 2);
  const hi = Math.min(pageCount - 1, current + 2);
  if (lo > 1) items.push(null);
  for (let i = lo; i <= hi; i++) items.push(i);
  if (hi < pageCount - 1) {
    if (hi < pageCount - 2) items.push(null);
    items.push(pageCount - 1);
  }
  return items;
}

export interface PagerProps {
  /** Zero-based active page. */
  current: number;
  /** Total number of pages. <=1 renders nothing. */
  pageCount: number;
  onGo: (page: number) => void;
  /** Consumer-localized prev/next labels (chevrons included). */
  prevLabel: string;
  nextLabel: string;
  className?: string;
}

export function Pager({ current, pageCount, onGo, prevLabel, nextLabel, className }: PagerProps) {
  if (pageCount <= 1) return null;
  return (
    <nav data-usage-pager className={[styles.usagePager, className].filter(Boolean).join(' ')}>
      <button type="button" className={styles.usagePagerBtn} disabled={current === 0} onClick={() => onGo(Math.max(0, current - 1))}>
        {prevLabel}
      </button>
      {pageItems(current, pageCount).map((it, i) =>
        it === null ? (
          <span key={`gap-${i}`} className={styles.usagePagerGap} aria-hidden="true">…</span>
        ) : (
          <button
            key={it}
            type="button"
            className={it === current ? `${styles.usagePagerNum} ${styles.isCurrent}` : styles.usagePagerNum}
            aria-current={it === current ? 'page' : undefined}
            disabled={it === current}
            onClick={() => onGo(it)}
          >
            {it + 1}
          </button>
        )
      )}
      <button type="button" className={styles.usagePagerBtn} disabled={current >= pageCount - 1} onClick={() => onGo(Math.min(pageCount - 1, current + 1))}>
        {nextLabel}
      </button>
    </nav>
  );
}
