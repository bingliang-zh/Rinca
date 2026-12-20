import styles from './SettingsTemplates.module.css';
import adminUI from '../adminUI.module.css';
import type { ReactNode } from 'react';
import { Button } from '@hub/shared';

const BADGE_TONES: Record<string, string> = {
  ok: adminUI.statusBadgeOk,
  warning: adminUI.statusBadgeWarning,
  disabled: adminUI.statusBadgeDisabled,
  available: adminUI.statusBadgeAvailable,
};

export const SETTINGS_TEMPLATE = {
  connection: 'connection',
  subscription: 'subscription',
  endpoints: 'endpoints',
} as const;

export function ConnectionTemplate({ title, description, tools, children }: {
  title?: string; description: ReactNode; tools?: ReactNode; children: ReactNode;
}) {
  return <>
    <div className={adminUI.extraSectionHead}>
      <div>{title && <h3>{title}</h3>}<p>{description}</p></div>
      <div className={adminUI.extraSectionTools}>{tools}</div>
    </div>
    {children}
  </>;
}

export function SubscriptionTemplate({ title, description, stateLabel, tone, pending, error, connected, busy,
  onConnect, onDisconnect, onCancel, children }: {
    title: string; description: string; stateLabel: string; tone: string; pending?: { url?: string; code?: string };
    error?: string; connected: boolean; busy: boolean; onConnect: () => void; onDisconnect: () => void; onCancel: () => void;
    children?: ReactNode;
  }) {
  return <div className={styles.card}>
    <div className={styles.head}><div><div className={styles.name}>{title}</div>
      <div className={styles.id}>{description}</div></div>
      <span className={`${adminUI.statusBadge} ${BADGE_TONES[tone] ?? adminUI.statusBadgeDisabled}`}>{stateLabel}</span>
    </div>
    {pending && <div className={styles.subscriptionPending}>
      <div>Open <a href={pending.url} target="_blank" rel="noreferrer">device login</a></div>
      <div className={styles.loginPendingRow}><span>Code: <code>{pending.code}</code></span>
        <Button variant="outline" size="sm" onClick={onCancel} disabled={busy}>Cancel</Button></div>
    </div>}
    {error && <div className={styles.reason}>{error}</div>}
    <div className={styles.subscriptionActions}>{!pending && <Button variant={connected ? 'danger' : 'primary'} size="sm"
      onClick={connected ? onDisconnect : onConnect} disabled={busy}>{connected ? 'Disconnect' : 'Connect'}</Button>}{children}</div>
  </div>;
}
