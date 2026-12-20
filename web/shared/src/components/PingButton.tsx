import type { LedTone } from './LedIndicator';
import styles from './PingButton.module.css';

export type PingTone = Extract<LedTone, 'ok' | 'fail'> | undefined;

/** Connection-check action: a background-less icon-only button plus the
 *  result LED to its right (green on success, red on failure, dark until a
 *  check has run). Meets the provider-settings action-row standard: it sits
 *  left-aligned inside the modal actions flex, opposite Close/Apply. */
export function PingButton({ onPing, busy = false, tone, label = 'Ping', detail }: {
  onPing: () => void;
  busy?: boolean;
  tone?: PingTone;
  label?: string;
  detail?: string;
}) {
  return <span className={styles.root} data-ping-action="">
    <button type="button" className={styles.button} aria-label={label} data-tooltip={detail ?? label} disabled={busy} onClick={onPing}>
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
        <path d="M11.81 8.46A5.5 5.5 0 0 1 11.81 15.54" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M14.95 6.46A9.2 9.2 0 0 1 14.95 17.54" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M18.29 4.79A12.9 12.9 0 0 1 18.29 19.21" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="7.6" cy="12" r="1.9" fill="currentColor" />
      </svg>
    </button>
    <span className={[styles.led, tone ? styles[tone] : styles.idle].join(' ')} role="img" data-tone={tone ?? 'idle'}
      aria-label={tone === 'ok' ? `${label} succeeded` : tone === 'fail' ? `${label} failed` : `${label} not run`} />
  </span>;
}
