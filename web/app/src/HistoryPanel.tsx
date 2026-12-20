/**
 * Shared history base — the ONLY history surface for every catalog
 * (web/shared/DESIGN.md, section 12). Frame, empty state and list shell
 * live here and must not be re-implemented
 * per catalog. A catalog renders its own item content via <HistoryItem>:
 * `leading` (thumbs or another side element), `body`
 * (title + meta, using HistoryTypography.module.css) and `actions` (the item's button row).
 */
import type { HTMLAttributes, ReactNode } from 'react';
import styles from './HistoryPanel.module.css';

export function HistoryPanel({
  count,
  emptyText,
  className,
  children,
}: {
  count: number;
  emptyText: string;
  className?: string;
  /** One <HistoryItem> per entry. */
  children: ReactNode;
}) {
  const cls = className ?? '';
  if (count === 0) {
    return (
      <section data-history-panel className={[cls, styles.emptyPanel].filter(Boolean).join(' ')}>
        <div className={`chat-empty ${styles.emptyMessage}`}>{emptyText}</div>
      </section>
    );
  }
  return (
    <section data-history-panel className={cls}>
      <ul className={styles.list}>{children}</ul>
    </section>
  );
}

export function HistoryItem({
  leading,
  body,
  actions,
  className,
  ...rest
}: {
  /** Catalog side element: image thumbnails or another side element */
  leading?: ReactNode;
  /** Prompt/title and metadata, using the shared history typography. */
  body: ReactNode;
  /** The item's button row. */
  actions: ReactNode;
  className?: string;
} & Omit<HTMLAttributes<HTMLLIElement>, 'className'>) {
  return (
    <li data-history-item className={[styles.item, className].filter(Boolean).join(' ')} {...rest}>
      {leading}
      <div className={styles.body}>
        {body}
        <div data-history-actions className={styles.actions}>{actions}</div>
      </div>
    </li>
  );
}
