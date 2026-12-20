import { createContext } from 'react';
import styles from './styles/statusOverlay.module.css';

export const FleetConnectionLost = createContext(false);

export default function FleetStatusOverlay({ label, scope = 'pane', spinning = true, blocking = false }: {
  label: string;
  scope?: 'pane' | 'workspace';
  spinning?: boolean;
  blocking?: boolean;
}) {
  return <div className={`${styles.overlay} ${scope === 'pane' ? styles.pane : styles.workspace}`}
    data-loading={spinning || undefined} data-blocking={blocking || undefined}>
    <span className={styles.indicator} role="status" aria-label={label} data-tooltip={label} tabIndex={0}>
      {spinning ? <svg className={styles.spinner} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2a6 6 0 1 1-6 6" />
      </svg> : <span aria-hidden="true">!</span>}
    </span>
  </div>;
}
