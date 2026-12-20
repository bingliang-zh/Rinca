import { useId } from 'react';
import styles from './LedIndicator.module.css';

export type LedTone = 'ok' | 'warning' | 'fail' | 'disabled';

/** Presentation only: callers own health, freshness, and permission semantics. */
export function LedIndicator({ tone, label, detail, className = '' }: {
  tone: LedTone;
  label: string;
  detail?: string;
  className?: string;
}) {
  const id = useId();
  return <span className={[styles.indicator, className].filter(Boolean).join(' ')} tabIndex={0} role="img"
    aria-label={label} aria-describedby={detail ? id : undefined}>
    <span className={[styles.dot, styles[tone]].join(' ')}
    data-tone={tone} aria-hidden="true" />
    {detail && <span id={id} className={styles.detail} role="tooltip">{detail}</span>}
  </span>;
}
