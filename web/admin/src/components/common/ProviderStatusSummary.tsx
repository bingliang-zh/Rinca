import type { ProviderStatusEntry } from '../../dashboardModel';
import adminUI from '../../adminUI.module.css';
import type { ReactNode } from 'react';
import { LedIndicator } from '@hub/shared';
import styles from './ProviderStatusSummary.module.css';

interface BaseProps {
  entries: ProviderStatusEntry[];
  loading?: boolean;
  enabled?: boolean;
  childrenByProvider?: Record<string, ReactNode>;
}

type ProviderStatusSummaryProps = BaseProps & (
  { mode?: 'status'; access?: never; onAccessChange?: never } |
  { mode: 'access'; access: Record<string, boolean>; onAccessChange: (id: string, enabled: boolean) => void }
);

/** Shared provider cards; source status and API-key access are independent. */
export function ProviderStatusSummary({ entries, loading = false, enabled = true, access, onAccessChange, childrenByProvider }: ProviderStatusSummaryProps) {
  if (loading && entries.length === 0) return <div className={styles.empty}><span className={adminUI.adminLoading}>Loading provider status…</span></div>;
  if (entries.length === 0) return <div className={styles.empty}>No providers detected.</div>;
  return (
    <div className={`${styles.summary} ${styles.compact}${access ? ` ${styles.access}` : ''}`} data-provider-summary data-provider-summary-access={access ? '' : undefined}>
      {entries.map((entry) => (
        <div className={styles.item} data-enabled={enabled && (!access || access[entry.key] !== false)} key={entry.key}>
          <div className={styles.main}>
          <span className={styles.name} data-tooltip={entry.label}>{entry.label}</span>
          {!access && <LedIndicator tone={entry.tone} label={`${entry.label}: ${entry.stateLabel}${entry.detail ? ` - ${entry.detail}` : ''}`} detail={entry.detail ? `${entry.stateLabel}. ${entry.detail}` : entry.stateLabel} />}
          {access && onAccessChange && <label className={styles.control}>
            <input type="checkbox" role="switch" aria-label={`${entry.label} access`} checked={access[entry.key] !== false} disabled={!enabled}
              onChange={(event) => onAccessChange(entry.key, event.target.checked)} />
          </label>}
          </div>
          {childrenByProvider?.[entry.key]}
        </div>
      ))}
    </div>
  );
}
