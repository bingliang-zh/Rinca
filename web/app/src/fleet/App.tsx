import { useT } from '../i18n/i18n';
import { applySavedAccent } from '../theme';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { collectPanes, replaceNode, defaultTree, normalize, strip, navigatePane } from './tree';
import { isChat } from './data';
import type { AgentState, PanePrepare, PaneTree } from './types';
import useSyncedLayout from './useSyncedLayout';
import { DoubleConfirmDialog } from '@hub/shared';
import appStyles from './styles/theme.module.css';
import shellStyles from './styles/shell.module.css';
import sharedStyles from './styles/shared.module.css';
import { agentApi } from '../harness/api';
import { layoutUrl, useWorkspaceToken } from './api';
import SplitWorkspace from './SplitWorkspace';
import FleetStatusOverlay, { FleetConnectionLost } from './FleetStatusOverlay';
import { SessionsProvider, useSessions } from './sessions';
import DevicesView from './views/Devices';
import { DeviceOrderProvider } from './DeviceOrder';
import { DeviceNamesProvider } from './DeviceNames';
import useRuntimeSelection from './useRuntimeSelection';
import type { WorkspaceBindings } from './replyTargets';

const encode = (tree: PaneTree) => ({ root: strip(tree) });

/* The agent workspace (spec 64).

   The workspace is a canvas inside the app shell, not a page in the viewport,
   so it measures its own box with a ResizeObserver: the app sidebar can
   collapse, and on a phone the shell is narrower than the viewport. Reading
   innerWidth would size panes to a box the workspace does not have, and the
   <700px single-pane policy would trigger at the wrong moment.

   The pane tree is the whole surface. Sessions are a pane like any other, so
   there is no permanent rail to reserve width for, and nothing to reflow when
   it opens. */
export default function App({ token, children = null, workspaceId, pendingRef, onPaneBindings }: {
  token: string; children?: ReactNode; workspaceId?: string; pendingRef?: { current: () => boolean };
  onPaneBindings?: (workspace: string, panes: WorkspaceBindings) => void;
}) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  // The workspace can render without the app shell, so it applies the saved
  // accent itself; the shell re-applies the same vars, which is idempotent.
  useEffect(() => { applySavedAccent(); }, []);
  useWorkspaceToken(token);
  const [runtime, setRuntime] = useRuntimeSelection(token);
  const decode = (raw: unknown): PaneTree => (raw as { root?: unknown } | null)?.root ? normalize((raw as { root: unknown }).root, 'legacy-default') : { ...defaultTree(), id: 'legacy-root' };
  const { value: tree, setValue: setTree, error, errorStatus, disconnected, retry, discard, hasPending } = useSyncedLayout(layoutUrl(`workspaces/${encodeURIComponent(workspaceId ?? '')}/pane-tree`), decode, encode, workspaceId);
  if (pendingRef) pendingRef.current = hasPending;
  useLayoutEffect(() => {
    if (!workspaceId || !tree || !onPaneBindings) return;
    const panes = new Map(collectPanes(tree).flatMap(pane => isChat(pane.view) && pane.session
      ? [[pane.id, { device: pane.runtime || runtime || 'legacy-default', session: pane.session }] as const] : []));
    onPaneBindings(workspaceId, panes);
  }, [tree, runtime, workspaceId, onPaneBindings]);
  const [discardAnchor, setDiscardAnchor] = useState<HTMLElement | null>(null);
  useEffect(() => { if (connectionLost) setDiscardAnchor(null); }, [connectionLost]);
  const forgetSession = useCallback((id: string, device: string) => setTree(current => {
    if (!current) return current;
    return collectPanes(current).reduce<PaneTree>((next, pane) =>
      pane.session === id && (pane.runtime || runtime || 'legacy-default') === device ? replaceNode(next, pane.id, p => p.type === 'pane' ? navigatePane(p, { session: null, view: isChat(p.view) ? 'sessions' : p.view }) : p) : next, current);
  }), [setTree, runtime]);
  const chooseRuntime = useCallback((value: string) => setRuntime(value), [setRuntime]);
  // A row already carries its own title and status, so the header can name the
  // session it is about to show instead of an id, even while the new runtime's
  // list is still loading. The runtime is set first so a pane that renders this
  // tree reads the session's own runtime rather than the previous one.
  const known = useRef(new Map<string, AgentState>());
  const openDeviceSession = useCallback((deviceId: string, session: AgentState, paneId: string) => {
    const sessionId = session.id;
    known.current.set(`${deviceId}|${sessionId}`, { ...known.current.get(`${deviceId}|${sessionId}`), ...session });
    if (deviceId !== runtime) setRuntime(deviceId);
    setTree(tree => {
      const current = tree || defaultTree(), panes = collectPanes(current);
      const target = panes.some(p => p.id === paneId) ? paneId : panes[0].id;
      return replaceNode(current, target, p => p.type === 'pane' ? navigatePane(p, { view: 'rich', session: sessionId, runtime: deviceId }) : p);
    });
  }, [runtime, setRuntime, setTree]);
  const [preparing, setPreparing] = useState<Record<string, PanePrepare>>({});
  const cancelled = useRef(new Set<string>());
  const cancelPrepare = useCallback((paneId: string) => {
    cancelled.current.add(paneId);
    setPreparing(({ [paneId]: _prepare, ...rest }) => rest);
  }, []);
  const startSession = useCallback(async (deviceId: string, paneId: string) => {
    const target = paneId || collectPanes(tree || defaultTree())[0]?.id || '';
    if (!target) return;
    setPreparing(current => ({ ...current, [target]: { runtime: deviceId } }));
    try {
      cancelled.current.delete(target);
      const created = await agentApi(token, deviceId).create();
      if (cancelled.current.has(target)) { void agentApi(token, deviceId).closeTemporary(created.state.id).catch(() => {}); return; }
      openDeviceSession(deviceId, created.state, target);
      setPreparing(({ [target]: _prepared, ...rest }) => rest);
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      setPreparing(current => ({ ...current, [target]: { runtime: deviceId, error } }));
      throw cause;
    }
  }, [openDeviceSession, token, tree]);
  const frame = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const measure = () => {
      const box = frame.current?.getBoundingClientRect();
      if (box) setSize({ width: Math.round(box.width), height: Math.round(box.height) });
    };
    const observer = new ResizeObserver(measure);
    measure();
    if (frame.current) observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);

  const layoutStatus = !error && !connectionLost && (disconnected ? t('fleet.layout_disconnected') : !tree ? t('fleet.loading_workspace') : '');
  return <div className={`${appStyles.canvas} ws`}>
    {children}
    <div className={shellStyles.canvasMain} ref={frame}>
      <DeviceOrderProvider key={token}>
        <DeviceNamesProvider>
        <SessionsProvider runtime={runtime} selectRuntime={chooseRuntime} startSession={startSession} openDeviceSession={openDeviceSession}
          knownSessions={known.current} onRemoved={forgetSession}>
          <Canvas tree={tree} setTree={setTree} preparing={preparing} onPaneClose={cancelPrepare} {...size}
            notice={error && <div data-notice className={sharedStyles.notice} role="alert">
              {errorStatus === 413 ? t('fleet.layout_too_large') : errorStatus === 409 ? t('fleet.layout_conflict') : error}
              {' '}<button onClick={retry} className={appStyles.controlButton}>{t('fleet.retry')}</button>
              {[409, 413].includes(errorStatus ?? 0) && <button onClick={event => setDiscardAnchor(event.currentTarget)} className={appStyles.controlButton}>{t('fleet.layout_discard')}</button>}
            </div>} />
          {!connectionLost && <DoubleConfirmDialog anchor={discardAnchor} title={t('fleet.layout_discard_confirm')}
            confirmLabel={t('fleet.layout_discard')} destructive onClose={() => setDiscardAnchor(null)}
            onConfirm={() => { setDiscardAnchor(null); void discard(); }} />}
        </SessionsProvider>
        </DeviceNamesProvider>
      </DeviceOrderProvider>
      {layoutStatus && <FleetStatusOverlay label={layoutStatus} scope="workspace" />}
    </div>
  </div>;
}

/* With no runtime bound to the key there is nothing for a pane to show, so the
   workspace is the devices page rather than a frame around an empty layout. The
   stored tree is left alone, so binding a device brings the layout back. */
type CanvasProps = {
  tree: PaneTree | null;
  setTree: (value: PaneTree | null | ((old: PaneTree | null) => PaneTree | null)) => void;
  width: number;
  height: number;
  notice?: ReactNode;
  preparing?: Record<string, PanePrepare>;
  onPaneClose?: (paneId: string) => void;
};

const treeHasSession = (tree: PaneTree | null) => !!tree && collectPanes(tree).some(pane => !!pane.session);

function Canvas({ tree, setTree, width, height, notice, preparing, onPaneClose }: CanvasProps) {
  const { connected } = useSessions();
  if (connected === false && !treeHasSession(tree)) return <>{notice}<DevicesView /></>;
  return <SplitWorkspace tree={tree} setTree={setTree} width={width} height={height}
    compact={width > 0 && width < 700} notice={notice} preparing={preparing} onPaneClose={onPaneClose} />;
}
