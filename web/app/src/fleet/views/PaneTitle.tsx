import { useT } from '../../i18n/i18n';
import styles from './PaneTitle.module.css';
import iconStyles from './ViewIcon.module.css';
import type { PaneView } from '../types';
import MarqueeText from './MarqueeText';
import { useDeviceName } from '../DeviceNames';
import { useFloatingTip } from './useFloatingTip';
import { VIEWS, isChat } from '../data';
import { metaFor, paneRuntime, useSessions } from '../sessions';

// View icons are neutral identifiers, not invented runtime health indicators.
const ICONS = {
  sessions: 'M3 4h10M3 8h10M3 12h10',
  devices: 'M2 3h12v8H2zM5 14h6M8 11v3',
  kanban: 'M2 3h3v10H2zM7 3h3v6H7zM12 3h2v8h-2z',
  rich: 'M2 2h12v9H6l-4 3V2z',
  tui: 'M2 3h12v10H2zM4 7l3 2-3 2M9 11h4',
};

export function ViewIcon({ view }: { view: PaneView }) {
  return <svg className={iconStyles.icon} viewBox="0 0 16 16" aria-hidden="true"><path d={ICONS[view] ?? ICONS.rich} /></svg>;
}
export function usePaneTitle(view: PaneView, session: string | null, runtime?: string | null) {
  const t = useT(), { byId } = useSessions();
  const chat = isChat(view);
  if (!chat) return t(VIEWS[view].label);
  const meta = metaFor(byId, session, t('fleet.new_session'), runtime ?? undefined);
  return `${meta.title} · ${t('fleet.status.' + meta.status)}`;
}
export default function PaneTitle({ view = 'devices', session }: { view?: PaneView; session?: string | null }) {
  const hint = usePaneTitle(view, session ?? null);
  return <span className={styles.heading} data-pane-heading data-tip={hint} aria-label={hint}>
    <ViewIcon view={view} /><span className={styles.label}>{hint}</span>
  </span>;
}

/** One readout shares the available header space across model and session. */
export function PaneState({ session, runtime, compact = false }: { session: string | null; runtime?: string | null; compact?: boolean }) {
  const t = useT(), { byId } = useSessions();
  const { events, tip } = useFloatingTip();
  const deviceName = useDeviceName(runtime);
  const meta = metaFor(byId, session, t('fleet.new_session'), runtime ?? undefined);
  const selection = session ? byId[`${paneRuntime(runtime)}|${session}`]?.selection : undefined;
  const title = `${meta.title}${meta.missing ? ' · ?' : ''}`;
  // The device leads so a glance at any leaf pane says which machine the session lives on.
  const text = [deviceName, selection?.modelKey, selection?.modelKey ? (selection.thinkingLevel?.trim() || '-') : '', title]
    .filter(Boolean).join(' · ');
  return <><span className={compact ? `${styles.state} ${styles.panel}` : styles.state} aria-label={text} data-pane-state {...events(text)}>
    <MarqueeText text={text} />
  </span>{tip}</>;
}
