import { useMemo, type CSSProperties } from 'react';
import styles from './replyAttention.module.css';

export type ReplyPulse = { id: string; at: number };
const duration = 2400;

function usePulseStyle(pulse?: ReplyPulse): CSSProperties {
  const at = pulse?.at, id = pulse?.id;
  return useMemo(() => ({ animationDelay: `-${Math.min(duration, Math.max(0, Date.now() - (at ?? 0)))}ms` }), [at, id]);
}

export function ReplyBorder({ pulse }: { pulse?: ReplyPulse }) {
  const style = usePulseStyle(pulse);
  if (!pulse || Date.now() - pulse.at >= duration) return null;
  return <span key={pulse.id} className={styles.border} style={style} aria-hidden="true" />;
}

export function ReplyBadge({ pulse, label, onDismiss }: { pulse: ReplyPulse; label: string; onDismiss: () => void }) {
  const style = usePulseStyle(pulse);
  return <button type="button" aria-label={label} data-tooltip={label} className={styles.badge} onClick={onDismiss}>
    <span key={pulse.id} style={style} aria-hidden="true">!</span>
  </button>;
}