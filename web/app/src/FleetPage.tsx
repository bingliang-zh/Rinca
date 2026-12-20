import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { PageBody } from '@hub/shared';
import { useT } from './i18n/i18n';
import WorkspaceApp from './fleet/App';
import FleetStatusOverlay, { FleetConnectionLost } from './fleet/FleetStatusOverlay';
import { ThemeProvider } from './fleet/Theme';
import WorkspaceSwitcher, { type WorkspaceInfo } from './fleet/WorkspaceSwitcher';
import { WorkspaceEmpty } from './fleet/WorkspaceEmpty';
import { DoubleConfirmDialog } from '@hub/shared';
import { Typography } from '@mui/material';
import { deleteJSON, getJSON, layoutUrl, patchJSON, postJSON, useWorkspaceToken, watchWorkspace } from './fleet/api';
import styles from './fleet/styles/workspaces.module.css';
import { PaneReplyContext, useFleetReplies } from './fleet/useFleetReplies';

type WorkspaceList = { workspaces: WorkspaceInfo[]; defaultId: string };
type StagedMutation = { id: string; apply: (state: WorkspaceList) => WorkspaceList };
const base = layoutUrl('workspaces');

export function FleetPage({ token }: { token: string }) {
  return <FleetPageContent key={token} token={token} />;
}

function FleetPageContent({ token }: { token: string }) {
  useWorkspaceToken(token);
  const t = useT(), location = useLocation(), navigate = useNavigate();
  const requested = new URLSearchParams(location.search).get('workspace');
  const historyEntry = useRef({ url: window.location.href, path: window.location.pathname, state: window.history.state });
  const restoring = useRef(false);
  useEffect(() => { historyEntry.current = { url: window.location.href, path: window.location.pathname, state: window.history.state }; }, [location]);
  const [list, setList] = useState<WorkspaceList | null>(null), [active, setActive] = useState<string | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [error, setError] = useState('');
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLButtonElement | null>(null);
  const pendingRef = useRef<() => boolean>(() => false), activeRef = useRef<string | null>(null);
  const retryRef = useRef<() => void>(() => {}), refreshSequence = useRef(0);
  const authoritative = useRef<WorkspaceList | null>(null), staged = useRef<StagedMutation[]>([]);
  const listRef = useRef<WorkspaceList | null>(null); listRef.current = list;
  activeRef.current = active;
  const { attention, register, acknowledge, retain } = useFleetReplies(token);
  useEffect(() => { if (list) retain(new Set(list.workspaces.map(item => item.id))); }, [list, retain]);
  const workspaceReplies = new Map([...attention].map(([id, panes]) =>
    [id, [...panes.values()].reduce((a, b) => a.at > b.at ? a : b)] as const));
  const project = () => {
    if (authoritative.current) setList(staged.current.reduce((state, mutation) => mutation.apply(state), authoritative.current));
  };
  const retire = (id: string) => {
    staged.current = staged.current.filter(mutation => mutation.id !== id);
    project();
  };
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try { const next = await getJSON<WorkspaceList>(base); if (sequence === refreshSequence.current) { authoritative.current = next; project(); } }
    catch { if (sequence === refreshSequence.current) { retryRef.current = () => { setError(''); void refresh(); }; setError(t('fleet.workspace_request_failed')); } }
  }, [t]);
  useEffect(() => {
    void refresh();
    return watchWorkspace(() => { void refresh(); }, cause => {
      if (cause.code === 'connection_lost') { setConnectionLost(true); setDeleteAnchor(null); }
    }, () => setConnectionLost(false));
  }, [refresh, token]);
  const setUrl = useCallback((id: string, replace = false) => {
    const next = new URLSearchParams(location.search);
    if (id) next.set('workspace', id); else next.delete('workspace');
    navigate(next.size ? `${location.pathname}?${next}` : location.pathname, { replace });
  }, [location.pathname, location.search, navigate]);
  useEffect(() => {
    if (!list) return;
    if (!list.workspaces.length) { setActive(null); if (requested) setUrl('', true); return; }
    const next = requested || list.defaultId;
    if (activeRef.current && activeRef.current !== next && pendingRef.current()
      && !window.confirm(t('fleet.workspace_unsaved_confirm'))) {
      setUrl(activeRef.current, true); return;
    }
    if (!requested) setUrl(next, true);
    if (activeRef.current !== next) { pendingRef.current = () => false; setActive(next); }
  }, [list, requested, setUrl, t]);
  useEffect(() => {
    const guard = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target === '_blank' || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !pendingRef.current()) return;
      if (!window.confirm(t('fleet.workspace_unsaved_confirm'))) { event.preventDefault(); event.stopPropagation(); }
    };
    document.addEventListener('click', guard, true);
    return () => document.removeEventListener('click', guard, true);
  }, [t]);
  useEffect(() => {
    const guardBack = (event: PopStateEvent) => {
      if (restoring.current) { restoring.current = false; event.stopImmediatePropagation(); return; }
      const previous = historyEntry.current;
      if (window.location.pathname === previous.path || !pendingRef.current()
        || window.confirm(t('fleet.workspace_unsaved_confirm'))) return;
      event.stopImmediatePropagation();
      const delta = Number(previous.state?.idx) - Number(event.state?.idx);
      if (Number.isInteger(delta) && delta !== 0) { restoring.current = true; window.history.go(delta); }
      else window.history.replaceState(previous.state, '', previous.url);
    };
    window.addEventListener('popstate', guardBack, true);
    return () => window.removeEventListener('popstate', guardBack, true);
  }, [t]);
  const mayLeave = () => !pendingRef.current() || window.confirm(t('fleet.workspace_unsaved_confirm'));
  const run = async (mutation: StagedMutation, action: () => Promise<void>, afterSuccess?: () => void,
    duplicateName = false, afterFailure?: () => void) => {
    if (connectionLost) return;
    retryRef.current = () => { setError(''); void run(mutation, action, afterSuccess, duplicateName, afterFailure); };
    staged.current = [...staged.current, mutation];
    const previousActive = activeRef.current;
    setList(current => mutation.apply(current ?? authoritative.current ?? { workspaces: [], defaultId: '' }));
    setError('');
    try { await action(); await refresh(); retire(mutation.id); afterSuccess?.(); }
    catch (cause) {
      retire(mutation.id); setActive(previousActive); afterFailure?.();
      setError(duplicateName && (cause as { status?: number }).status === 409 ? t('fleet.workspace_name_exists') : t('fleet.workspace_request_failed'));
    }
  };
  const reorder = (source: string, target: string, after: boolean) => {
    if (!list) return;
    const order = (state: WorkspaceList) => {
      const ordered = [...state.workspaces], from = ordered.findIndex(item => item.id === source), to = ordered.findIndex(item => item.id === target);
      if (from < 0 || to < 0 || from === to) return state;
      const [moved] = ordered.splice(from, 1), targetIndex = ordered.findIndex(item => item.id === target);
      ordered.splice(targetIndex + Number(after), 0, moved);
      return { ...state, workspaces: ordered };
    };
    void run({ id: crypto.randomUUID(), apply: order },
      async () => { await postJSON(`${base}/${encodeURIComponent(source)}/reorder`, { targetId: target, after }); });
  };
  const create = (copy: boolean) => {
    if (!mayLeave()) return;
    const id = `pending:${crypto.randomUUID()}`;
    const insert = (state: WorkspaceList) => ({ ...state,
      workspaces: [...state.workspaces, { id, name: t('fleet.workspace_pending') }],
      defaultId: state.defaultId || id });
    let createdId = '';
    void run({ id: crypto.randomUUID(), apply: insert }, async () => {
      const created = await postJSON<WorkspaceInfo>(base, copy ? { copyFrom: activeRef.current } : {});
      createdId = created.id;
      pendingRef.current = () => false; setUrl(created.id);
    }, () => { setActive(createdId); setUrl(createdId); });
  };
  const rename = (name: string) => {
    const target = activeRef.current;
    if (!target) return;
    const apply = (state: WorkspaceList) => ({ ...state,
      workspaces: state.workspaces.map(item => item.id === target ? { ...item, name } : item) });
    void run({ id: crypto.randomUUID(), apply },
      async () => { await patchJSON(`${base}/${encodeURIComponent(target)}`, { name }); await refresh(); }, undefined, true);
  };
  const remove = (anchor: HTMLButtonElement) => {
    if (!active || !mayLeave()) return;
    setDeleteAnchor(anchor);
  };
  const removeConfirmed = () => {
    const target = activeRef.current;
    setDeleteAnchor(null);
    if (!target) return;
    const index = listRef.current?.workspaces.findIndex(item => item.id === target) ?? -1;
    const adjacent = listRef.current?.workspaces.filter(item => item.id !== target)[Math.max(index, 0)]?.id ?? '';
    setActive(adjacent || null); setUrl(adjacent);
    const remove = (state: WorkspaceList) => {
      const index = state.workspaces.findIndex(item => item.id === target);
      if (index < 0) return state;
      const workspaces = state.workspaces.filter(item => item.id !== target);
      return { workspaces, defaultId: state.defaultId === target ? workspaces[Math.min(index, workspaces.length - 1)]?.id ?? '' : state.defaultId };
    };
    void run({ id: crypto.randomUUID(), apply: remove }, async () => {
      await deleteJSON(`${base}/${encodeURIComponent(target)}`);
      pendingRef.current = () => false;
    }, undefined, false, () => { setActive(target); setUrl(target); });
  };
  const available = !!active && !!list?.workspaces.some(item => item.id === active);
  const statusLabel = connectionLost ? t('fleet.connection_lost') : !list && !error ? t('fleet.workspace_loading') : '';
  if (!available) pendingRef.current = () => false;
  return <PageBody isDocument={false} variant="canvas"><ThemeProvider>
    <div className={styles.surface}>
      <FleetConnectionLost.Provider value={connectionLost}>
        <div className={styles.surfaceContent} inert={connectionLost}>
          {list && !!list.workspaces.length && active && <WorkspaceSwitcher items={list.workspaces} current={active}
            onSelect={id => { if (id !== active) setUrl(id); }} onDuplicate={() => create(true)}
            onCreate={() => create(false)} onReorder={reorder} onRename={rename} onDelete={remove}
            replies={workspaceReplies} onDismissReply={acknowledge} />}
          {error && <div role="alert" className={styles.notice}>{error} <button onClick={() => retryRef.current()}>{t('fleet.retry')}</button></div>}
          {active && !available && <div role="alert" className={styles.notice}>{t('fleet.workspace_missing')}</div>}
          <div className={styles.canvas}>
            {list && !list.workspaces.length && <WorkspaceEmpty onCreate={() => create(false)} />}
            {active && available && <PaneReplyContext.Provider value={{ replies: attention.get(active), acknowledge: pane => acknowledge(active, pane) }}>
              <WorkspaceApp key={active} token={token} workspaceId={active} pendingRef={pendingRef} onPaneBindings={register} />
            </PaneReplyContext.Provider>}
          </div>
        </div>
        {statusLabel && <FleetStatusOverlay label={statusLabel} scope="workspace" blocking={connectionLost} />}
      </FleetConnectionLost.Provider>
    </div>
    {!connectionLost && <DoubleConfirmDialog anchor={deleteAnchor} title={t('fleet.workspace_delete')} destructive
      confirmLabel={t('common.delete')} onConfirm={removeConfirmed} onClose={() => setDeleteAnchor(null)}>
      <Typography variant="body2">{t('fleet.workspace_delete_confirm')}</Typography>
    </DoubleConfirmDialog>}
  </ThemeProvider></PageBody>;
}
