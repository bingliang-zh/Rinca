import controlStyles from '../styles/theme.module.css';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Pager } from '@hub/shared';
import { useT } from '../../i18n/i18n';
import sessionStyles from '../styles/sessions.module.css';
import sharedStyles from '../styles/shared.module.css';
import { ago } from '../data';
import { useSessions } from '../sessions';
import { DeviceSort, useSortableDevice } from '../DeviceSort';
import { FleetConnectionLost } from '../FleetStatusOverlay';
import useBoardDevices from '../useBoardDevices';
import SessionDeleteDialog from './SessionDeleteDialog';
import DragIcon from '../DragIcon';
import type { AgentState, DeviceLane, DeviceOrderStore, PaneView, SessionsContextValue } from '../types';

type SessionsViewProps = { paneId: string; query?: string; setView?: (id: string, view: PaneView) => void };
type DeleteTarget = { session: AgentState; device: DeviceLane; anchor: HTMLButtonElement };
/* Sessions per page within one device's list. */
const PAGE_SIZE = 10;

type SessionGroupProps = {
  device: DeviceLane;
  collapsed: boolean;
  toggle: (id: string) => void;
  openDeviceSession: SessionsContextValue['openDeviceSession'];
  onTarget: (target: DeleteTarget) => void;
  order: DeviceOrderStore;
  paneId: string;
  query: string;
};

/* Sessions are grouped by the owning device; the global read is only a cache
   for the currently selected runtime. Each device's list paginates on its
   own, so a chatty device never starves the others. */
export default function SessionsView({ paneId, query = '', setView }: SessionsViewProps) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  const { openDeviceSession, remove } = useSessions();
  const { lanes, loaded, error, reload, order } = useBoardDevices();
  const [target, setTarget] = useState<DeleteTarget | null>(null), [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  useEffect(() => { if (connectionLost) setTarget(null); }, [connectionLost]);
  const list = useRef<HTMLDivElement | null>(null);

  const deleteSession = async (id: string, device: string) => {
    await remove(id, device);
    reload();
  };

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    // A filter matches the title or the session id, so an id copied from a log
    // or a pane tooltip finds the row without knowing its name.
    return lanes.map(device => ({
      ...device,
      sessions: device.sessions
        .filter(session => !needle
          || (session.title ?? '').toLowerCase().includes(needle)
          || session.id.toLowerCase().includes(needle))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    })).filter(device => device.sessions.length);
  }, [lanes, query]);

  const empty = !error && loaded && !groups.length;
  return (
    <div className={sessionStyles.ss}>
      <main>
        {error && <div className={sharedStyles.staticNotice} role="alert">{error} <button onClick={reload} className={controlStyles.controlButton}>{t('fleet.retry')}</button></div>}
        <div data-session-list data-empty={empty ? "" : undefined} className={`${sessionStyles.list} ${empty ? sessionStyles.isEmpty : ''}`} ref={list} tabIndex={-1}>
          {empty && <div className={sharedStyles.empty}>
            {lanes.length
              ? <>{t('fleet.sessions_empty_before')}{' '}
                <button type="button" className={sessionStyles.emptyLink}
                  onClick={() => setView?.(paneId, 'devices')}>{t('fleet.devices')}</button>
                {t('fleet.sessions_empty_after')}</>
              : t('fleet.no_sessions_yet_ask_the_agent_something_to_start_one')}
          </div>}
          <DeviceSort devices={groups} order={order}>
            {groups.map(device => <SessionGroup key={device.id} device={device} collapsed={!!collapsed[device.id]}
              toggle={id => setCollapsed(state => ({ ...state, [id]: !state[id] }))}
              openDeviceSession={openDeviceSession} onTarget={setTarget} order={order} paneId={paneId} query={query} />)}
          </DeviceSort>
        </div>
      </main>
      {target && !connectionLost && <SessionDeleteDialog session={target.session} anchor={target.anchor} remove={id => deleteSession(id, target.device.id)} close={() => setTarget(null)} returnFocus={list} />}
    </div>
  );
}

function SessionGroup({ device, collapsed, toggle, openDeviceSession, onTarget, order, paneId, query }: SessionGroupProps) {
  const t = useT();
  const sort = useSortableDevice(device.id, !order?.ready);
  /* Page state lives per device (the key on SessionGroup makes it so); a new
     search restarts at page 1, and a shrunk list clamps through `current`. */
  const [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [query]);
  const pageCount = Math.ceil(device.sessions.length / PAGE_SIZE);
  const current = Math.min(page, pageCount - 1);
  const visible = device.sessions.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  return (
    <section data-session-group ref={sort.rowRef} className={sessionStyles.sessionGroup} {...sort.rowProps} aria-label={device.name}>
      <header className={sessionStyles.sessionGroupHeading}>
        <button ref={sort.handleRef} className={[controlStyles.controlButton, (sharedStyles.deviceSortHandle)].filter(Boolean).join(' ')} type="button" disabled={!order?.ready} {...sort.handleProps}><DragIcon /></button>
        <button className={[controlStyles.controlButton, (sessionStyles.sessionGroupToggle)].filter(Boolean).join(' ')} aria-expanded={!collapsed} onClick={() => toggle(device.id)}>
          <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span><span className={sessionStyles.sessionDeviceName}>{device.name}</span>
        </button>
      </header>
      {device.loading && <div className={sharedStyles.empty}>{t('fleet.loading_workspace')}</div>}
      {!collapsed && visible.map(session => (
        <div data-session-row className={sessionStyles.sessionRow} key={session.id}>
          <button data-session-open className={[controlStyles.controlButton, (sessionStyles.srow)].filter(Boolean).join(' ')} onClick={() => openDeviceSession(device.id, session, paneId)}>
            <span className={sessionStyles.t}>{session.title || t('fleet.new_session')}</span>
            {/* Decorative affordance: the id is searchable and copyable from the
                row, but must not leak into the open button's accessible name. */}
            <span data-session-id aria-hidden="true" className={sessionStyles.sid}>{session.id}</span>
            <span className={sessionStyles.sessionMeta}>
              <span data-session-status={session.status} className={`${sessionStyles.st} ${sessionStyles[session.status] ?? ''}`}>{t('fleet.status.' + session.status)}</span>
              <span className={sessionStyles.at}>{ago(session.updatedAt)}</span>
            </span>
          </button>
          <button data-session-delete className={[controlStyles.controlButton, (sessionStyles.sessionDelete)].filter(Boolean).join(' ')} aria-label={t('fleet.delete_session_name', { name: session.title || t('fleet.new_session') })}
            data-tip={t('fleet.delete_session')} onClick={event => onTarget({ session, device, anchor: event.currentTarget })}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12M6 4V2h4v2M4 4l1 10h6l1-10M7 6v6M9 6v6" /></svg>
          </button>
        </div>
      ))}
      {!collapsed && <Pager current={current} pageCount={pageCount} onGo={setPage} className={sessionStyles.pager}
        prevLabel={t('fleet.pager.prev')} nextLabel={t('fleet.pager.next')} />}
    </section>
  );
}
