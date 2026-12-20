import controlStyles from '../styles/theme.module.css';
import { useMemo, useState } from 'react';
import { useT } from '../../i18n/i18n';
import boardStyles from '../styles/board.module.css';
import sharedStyles from '../styles/shared.module.css';
import { ago, moveCard } from '../data';
import { useSessions } from '../sessions';
import { DeviceSort, useSortableDevice } from '../DeviceSort';
import useBoardDevices from '../useBoardDevices';
import DragIcon from '../DragIcon';
import { agentApi } from '../../harness/api';
import { authToken } from '../api';
import type { AgentState, DeviceLane, DeviceOrderStore, SessionsContextValue } from '../types';

/* The device gateway resolves every session to a board column (spec 66):
 * running is a live lease mirror and read-only, todo/done are stored verdicts
 * the user may drag between. The browser never judges, only maps. */
const COLUMNS = ['todo', 'running', 'done'] as const;
type Column = typeof COLUMNS[number];
const TITLE_KEYS: Record<Column, 'fleet.idle' | 'fleet.active' | 'fleet.finished'> = { todo: 'fleet.idle', running: 'fleet.active', done: 'fleet.finished' };
const columnOf = (session: AgentState): Column => session.kanban ?? 'todo';

/* Kanban cards move between columns in real time, so paging would hide or
   jump cards. A column with more than PREVIEW sessions shows the newest
   ones and a bare chevron toggles the full list. */
const PREVIEW = 6;

type KanbanViewProps = { paneId?: string };

type LaneProps = {
  device: DeviceLane;
  collapsed: boolean;
  toggle: (id: string) => void;
  openDeviceSession: SessionsContextValue['openDeviceSession'];
  order: DeviceOrderStore;
  reload: () => void;
  paneId: string;
};

export default function KanbanView({ paneId }: KanbanViewProps) {
  const t = useT();
  const { lanes, loaded, error, reload, order } = useBoardDevices();
  const { openDeviceSession } = useSessions();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  return <div data-kanban data-testid="fleet-board" className={boardStyles.kb}>
    <div data-kanban-heading className={boardStyles.kanbanHeading}><div className={boardStyles.board}>{COLUMNS.map(col => <h2 key={col} className={`${boardStyles.cellHeading} ${boardStyles[col]}`}>{t(TITLE_KEYS[col])}</h2>)}</div></div>
    {order?.error && <div className={sharedStyles.staticNotice} role="alert">{t('fleet.device_order_error')} <button onClick={order.retry} className={controlStyles.controlButton}>{t('fleet.retry')}</button></div>}
    {error && <div className={sharedStyles.staticNotice} role="alert">{t(error)} <button onClick={reload} className={controlStyles.controlButton}>{t('fleet.retry')}</button></div>}
    {!loaded && !error && <div className={sharedStyles.empty}>{t('fleet.loading_workspace')}</div>}
    {loaded && !error && !lanes.length && <div className={sharedStyles.empty}>{t('fleet.no_devices_yet_connect_a_device_to_get_started')}</div>}
    <DeviceSort devices={lanes} order={order}>
      {lanes.map(device => <Lane key={device.id} device={device} collapsed={!!collapsed[device.id]}
        toggle={id => setCollapsed(state => ({ ...state, [id]: !state[id] }))} openDeviceSession={openDeviceSession} order={order} reload={reload} paneId={paneId ?? ''} />)}
    </DeviceSort>
  </div>;
}

function Lane({ device, collapsed, toggle, openDeviceSession, order, reload, paneId }: LaneProps) {
  const t = useT();
  const sort = useSortableDevice(device.id, !order?.ready);
  // Per-column expansion inside this lane; keys are column ids.
  const [openCols, setOpenCols] = useState<Record<string, boolean>>({});
  // Optimistic drag result until the device echo arrives with the reload.
  const [override, setOverride] = useState<{ session: string; column: Column; before: string | null } | null>(null);
  const columns = useMemo(() => {
    const byColumn: Record<Column, AgentState[]> = { todo: [], running: [], done: [] };
    for (const session of device.sessions) byColumn[columnOf(session)].push(session);
    for (const list of Object.values(byColumn)) list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    if (override) {
      // Replay the drop locally: lift the card out of wherever it is shown
      // now (never from running) and land it in the target column.
      const from = COLUMNS.find(col => col !== 'running' && byColumn[col].some(session => session.id === override.session));
      const moved = device.sessions.find(session => session.id === override.session);
      if (from && moved) {
        byColumn[from] = byColumn[from].filter(session => session.id !== override.session);
        const rest = byColumn[override.column].filter(session => session.id !== override.session);
        const ids = moveCard(rest.map(session => session.id), override.session, override.before);
        byColumn[override.column] = ids.map(id => id === override.session ? moved : device.sessions.find(session => session.id === id)!).filter(Boolean);
      }
    }
    return byColumn;
  }, [device.sessions, override]);
  const move = (session: AgentState, column: Column, before: string | null) => {
    setOverride({ session: session.id, column, before });
    agentApi(authToken(), device.id).kanbanMove(session.id, column as 'todo' | 'done', before).catch(reload);
  };
  return (
    <section data-device-lane ref={sort.rowRef} className={boardStyles.deviceLane} {...sort.rowProps} aria-label={device.name}>
    <header data-device-lane-heading className={boardStyles.deviceLaneHeading}>
      <button ref={sort.handleRef} className={[controlStyles.controlButton, (sharedStyles.deviceSortHandle)].filter(Boolean).join(' ')} type="button" disabled={!order?.ready} {...sort.handleProps}><DragIcon /></button>
      <button data-device-lane-toggle className={boardStyles.deviceLaneToggle} aria-label={device.name} aria-expanded={!collapsed} onClick={() => toggle(device.id)}>
        <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span>{device.name}
      </button>
      <span data-device-status={device.online ? "online" : "offline"} className={device.online ? sharedStyles.deviceOnline : sharedStyles.deviceOffline}>{t(device.online ? 'fleet.online' : 'fleet.offline')}</span>
    </header>
    {device.error && <div className={sharedStyles.staticNotice} role="alert">{t(device.error)} <button onClick={reload} className={controlStyles.controlButton}>{t('fleet.retry')}</button></div>}
    {device.loading && <div className={sharedStyles.empty} role="status">{t('fleet.loading_workspace')}</div>}
    {!collapsed && <div data-board className={boardStyles.board}>{COLUMNS.map(col => {
      const cards = columns[col];
      const overflow = cards.length > PREVIEW;
      const shown = openCols[col] || !overflow ? cards : cards.slice(0, PREVIEW);
      // In progress mirrors live leases: no drag source, target or reorder.
      const writable = col !== 'running';
      return <section data-board-column data-column={col} className={`${boardStyles.column} ${boardStyles[col]}`} key={col} aria-label={t(TITLE_KEYS[col])}
        onDragOver={writable ? event => { if (event.dataTransfer.types.includes('text/kanban-card')) event.preventDefault(); } : undefined}
        onDrop={writable ? event => {
          // Dropped past the last card: append to the column end.
          if (!event.dataTransfer.types.includes('text/kanban-card')) return;
          event.preventDefault();
          try {
            const card = JSON.parse(event.dataTransfer.getData('text/kanban-card'));
            const dragged = device.sessions.find(entry => entry.id === card.id);
            if (dragged) move(dragged, col, null);
          } catch { /* Foreign drag payloads are not trusted. */ }
        } : undefined}>
      {!cards.length && <div className={sharedStyles.empty}>—</div>}
      {shown.map((session: AgentState) => (
        <button data-board-session data-session-id={session.id} key={session.id} className={boardStyles.card} data-tooltip={session.title || undefined}
          draggable={writable}
          onDragStart={writable ? event => event.dataTransfer.setData('text/kanban-card', JSON.stringify({ id: session.id, from: col })) : undefined}
          onDrop={writable ? event => {
            if (!event.dataTransfer.types.includes('text/kanban-card')) return;
            event.preventDefault(); event.stopPropagation();
            try {
              const card = JSON.parse(event.dataTransfer.getData('text/kanban-card'));
              if (card.id === session.id) return;
              const dragged = device.sessions.find(entry => entry.id === card.id);
              if (dragged) move(dragged, col, session.id);
            } catch { /* Foreign drag payloads are not trusted. */ }
          } : undefined}
          onClick={() => openDeviceSession(device.id, session, paneId)}>
          <span className={boardStyles.title}>{session.title || t('fleet.new_session')}</span>
          <span className={boardStyles.at}>{ago(session.updatedAt)}</span>
        </button>
      ))}
      {overflow && <button data-column-toggle data-expanded={openCols[col] ? 'true' : 'false'}
        aria-label={t('fleet.kanban.toggle')} aria-expanded={!!openCols[col]}
        className={[controlStyles.controlButton, boardStyles.columnToggle].filter(Boolean).join(' ')}
        onClick={() => setOpenCols(state => ({ ...state, [col]: !state[col] }))}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>}
    </section>;
    })}
    </div>}
  </section>
  );
}
