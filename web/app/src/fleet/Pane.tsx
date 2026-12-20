import controlStyles from './styles/theme.module.css';
import { useT } from '../i18n/i18n';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DropTarget, PaneComponentProps, PaneEdge, PaneNode, PaneTree, PaneView } from './types';
import { VIEWS, isChat } from './data';
import { dropZone } from './tree';
import KanbanView from './views/Kanban';
import SessionsView from './views/Sessions';
import DevicesView from './views/Devices';
import ChatPane from './views/ChatSession';
import DragIcon from './DragIcon';
import PaneViewPicker from './views/PaneViewPicker';
import { PaneState } from './views/PaneTitle';
import usePaneHistory from './usePaneHistory';
import { FleetConnectionLost } from './FleetStatusOverlay';
import { useFloatingTip } from './views/useFloatingTip';
import styles from './styles/shell.module.css';
import { ReplyBorder } from '../ReplyAttention';
import { PaneReplyContext } from './useFleetReplies';

export const label = (pane: PaneNode, t: (key: string, vars?: Record<string, string | number>) => string): string =>
  t(VIEWS[pane.view].label) + (isChat(pane.view) && pane.session ? ` · ${pane.session}` : '');
export const PANE_DRAG = 'text/pane-id';

// Two split controls, not four: each box is one pane outline with a divider,
// and the half you click is the half the new pane takes. Halves stay separate
// buttons so keyboard and screen-reader users get the same four actions.
const SPLIT_GROUPS: Array<{ axis: 'v' | 'h'; edges: PaneEdge[] }> = [
  { axis: 'v', edges: ['left', 'right'] },
  { axis: 'h', edges: ['top', 'bottom'] },
];

export default function Pane({ node, ctx, rect, hidden, dragProps, setDropTarget, dragSource, move, children }: PaneComponentProps) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  const { replies, acknowledge } = useContext(PaneReplyContext);
  const reply = replies?.get(node.id);
  const acknowledgePane = () => { if (reply) acknowledge(node.id); };
  const prepare = ctx.preparing?.[node.id];
  const preparing = !!prepare;
  // Icon-only control: aria-label names it for assistive tech and data-tip shows
  // the same short text on hover, so no native title bubble appears.
  const updatePane = useCallback((id: string, update: (node: PaneTree) => PaneTree) => ctx.updatePane(id, update), [ctx]);
  const history = usePaneHistory(node, updatePane);
  const floatingTip = useFloatingTip('[data-pane-split-group]');
  const [query, setQuery] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filterInput = useRef<HTMLInputElement | null>(null);
  const header = useRef<HTMLDivElement | null>(null), [headerWidth, setHeaderWidth] = useState(0);
  useLayoutEffect(() => {
    if (!header.current) return;
    const observer = new ResizeObserver(([entry]) => setHeaderWidth(Math.floor(entry.contentRect.width)));
    observer.observe(header.current);
    return () => observer.disconnect();
  }, []);
  const paneWidth = typeof rect?.width === 'number' ? rect.width : headerWidth;
  const narrow = (limit: number) => paneWidth > 0 && paneWidth < limit;
  const chat = isChat(node.view) || preparing;
  const hideGrip = narrow(120), hidePicker = narrow(100), hideHistory = narrow(312);
  const hideState = chat && narrow(210), hideFilter = node.view === 'sessions' && narrow(145);
  const hideMode = chat && narrow(160), hideSplit = narrow(240);
  const hiddenControls = hideGrip || hidePicker || hideHistory || hideState || hideFilter || hideMode || hideSplit;
  const [headerHover, setHeaderHover] = useState(false), [pinned, setPinned] = useState(false), [panelFocus, setPanelFocus] = useState(false);
  const overflowOpen = !connectionLost && (headerHover || pinned || panelFocus);
  const panel = useRef<HTMLDivElement | null>(null), leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showPanel = () => { if (leaveTimer.current) clearTimeout(leaveTimer.current); setHeaderHover(true); };
  const leavePanel = () => { leaveTimer.current = setTimeout(() => setHeaderHover(false), 150); };
  useEffect(() => () => { if (leaveTimer.current) clearTimeout(leaveTimer.current); }, []);
  useEffect(() => {
    if (connectionLost) { setPinned(false); setHeaderHover(false); setPanelFocus(false); }
    if (!hiddenControls || !overflowOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!header.current?.contains(target) && !panel.current?.contains(target) && !target.closest('[data-pane-menu]')) { setPinned(false); setHeaderHover(false); setPanelFocus(false); }
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setPinned(false); setHeaderHover(false); setPanelFocus(false); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [hiddenControls, overflowOpen, connectionLost]);
  useEffect(() => { if (filterOpen) filterInput.current?.focus(); }, [filterOpen]);
  const nextMode = node.view === 'rich' ? 'tui' : 'rich';
  const modeLabel = nextMode === 'tui' ? t('fleet.tui_mode') : t('fleet.chat_mode');
  const accepts = (e: React.DragEvent<HTMLElement>) => !!dragSource.current && dragSource.current !== node.id && e.dataTransfer.types.includes(PANE_DRAG);
  const zone = (e: React.DragEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return dropZone(e.clientX - box.left, e.clientY - box.top, box.width, box.height);
  };
  const picker = () => <PaneViewPicker view={node.view} session={node.session} runtime={node.runtime} disabled={preparing} onChange={(view: PaneView) => ctx.setView(node.id, view)} />;
  const historyActions = () => <div className={styles.paneHistoryActions} data-pane-history>
    <button className={[controlStyles.controlButton, (styles.paneHistoryAction)].filter(Boolean).join(' ')} data-pane-history-action type="button" aria-label={t('fleet.back')} data-tip={t('fleet.back')} disabled={preparing || !history.canBack} onClick={history.back}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 4 5.5 8l5 4" /></svg></button>
    <button className={[controlStyles.controlButton, (styles.paneHistoryAction)].filter(Boolean).join(' ')} data-pane-history-action type="button" aria-label={t('fleet.forward')} data-tip={t('fleet.forward')} disabled={preparing || !history.canForward} onClick={history.forward}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5.5 4 5 4-5 4" /></svg></button>
  </div>;
  const filter = () => <div className={styles.paneFilter} data-open={filterOpen}>
    <button aria-label={t('fleet.filter_sessions')} aria-expanded={filterOpen} data-tip={t('fleet.filter_sessions')}
      onClick={() => setFilterOpen(open => !open)} disabled={preparing} className={controlStyles.controlButton}><svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4" /><path d="m10 10 4 4" /></svg></button>
    <input ref={filterInput} type="search" aria-label={t('fleet.filter_sessions')} placeholder={t('fleet.filter')} value={query}
      onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setFilterOpen(false); }}  className={controlStyles.controlField}/>
  </div>;
  const mode = () => <button className={[controlStyles.controlButton, (styles.modeAction)].filter(Boolean).join(' ')} data-pane-mode aria-label={modeLabel} data-tip={modeLabel} disabled={preparing} onClick={() => ctx.setView(node.id, nextMode)}>
    <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="1" />
      {node.view === 'rich' ? <path d="m5 7 3 3-3 3m5 0h4" /> : <path d="M5 7h10M5 10h10M5 13h6" />}</svg></button>;
  const splits = () => <div className={styles.splitActions} data-pane-split>{SPLIT_GROUPS.map(group => <span className={styles.splitGroup} key={group.axis} data-pane-split-group data-axis={group.axis}>
    {group.edges.map(edge => <button key={edge} className={[controlStyles.controlButton, (`${styles.splitAction} ${edge === 'left' ? styles.splitLeft : edge === 'right' ? styles.splitRight : edge === 'top' ? styles.splitTop : styles.splitBottom}`)].filter(Boolean).join(' ')} disabled={ctx.preview}
      aria-label={t('fleet.new_pane_' + edge)} {...(ctx.preview ? {} : floatingTip.events(t('fleet.new_pane_' + edge)))} onClick={() => ctx.split(node.id, edge)} />)}
  </span>)}</div>;
  // A lone leaf cannot be dropped beside another pane, so its handle is inert
  // rather than advertising a no-op drag gesture.
  const dragDisabled = !dragProps || ctx.count === 1;
  // Touch drag handlers arrive through dragProps; the grip itself stays a
  // passive span so keyboard and mouse behaviour never changes.
  const grip = () => <span className={styles.grip} data-tip={dragDisabled ? undefined : t('fleet.drag_to_move')}
    data-drag-disabled={dragDisabled || undefined} {...(dragDisabled ? {} : dragProps)}><DragIcon /></span>;
  const box = header.current?.getBoundingClientRect();
  const above = box && window.innerHeight - box.bottom < 160 && box.top > window.innerHeight - box.bottom;
  const blurPanel = (event: React.FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!header.current?.contains(next) && !panel.current?.contains(next)) setPanelFocus(false);
  };
  return <section data-pane data-testid="workspace-pane" className={styles.pane}
    data-pane-id={node.id} aria-label={label(node, t)} style={{ ...rect, display: hidden ? 'none' : undefined }}
    onPointerDownCapture={() => { ctx.focus(node.id); acknowledgePane(); }} onFocusCapture={() => ctx.focus(node.id)}
    onKeyDownCapture={acknowledgePane}
    onDragOver={(e: React.DragEvent<HTMLElement>) => {
      if (!accepts(e)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      const next = zone(e);
      setDropTarget((old: DropTarget | null) => old?.id === node.id && old.edge === next ? old : { id: node.id, edge: next });
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null); }}
    onDrop={(e: React.DragEvent<HTMLElement>) => {
      if (!accepts(e)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.dataTransfer.getData(PANE_DRAG) === dragSource.current) move(dragSource.current, node.id, zone(e));
      setDropTarget(null);
    }}>
    <div data-pane-header data-testid="pane-header" className={styles.hd} ref={header} onMouseEnter={showPanel} onMouseLeave={leavePanel}
      onFocusCapture={() => setPanelFocus(true)} onBlurCapture={blurPanel}>
      {!hideGrip && grip()}
      {!hidePicker && picker()}
      {!hideHistory && historyActions()}
      {chat && !hideState && <PaneState session={node.session} runtime={node.runtime} />}
      {node.view === 'sessions' && !hideFilter && filter()}
      <div className={styles.paneActions}>
        {chat && !hideMode && mode()}
        {!hideSplit && splits()}
        {hiddenControls && <button data-pane-overflow className={[controlStyles.controlButton, (styles.paneOverflow)].filter(Boolean).join(' ')} aria-label={t('fleet.more_pane_controls')}
          aria-expanded={overflowOpen} onClick={() => setPinned(value => !value)}>⋯</button>}
      </div>
      <button data-pane-close className={[controlStyles.controlButton, (styles.paneClose)].filter(Boolean).join(' ')} aria-label={t('fleet.close_pane')} data-tip={ctx.count > 1 ? t('fleet.close_pane') : undefined} disabled={ctx.count === 1} onClick={() => ctx.close(node.id)}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg></button>
    </div>
    {hiddenControls && overflowOpen && box && createPortal(<div className={styles.overflowPortal}>
      <div ref={panel} data-pane-header-panel className={styles.paneHeaderPanel} role="group" aria-label={t('fleet.more_pane_controls')}
        style={{ left: Math.max(8, Math.min(box.left, window.innerWidth - 208)),
          ...(above ? { bottom: window.innerHeight - box.top, maxHeight: Math.max(0, box.top - 8) } :
            { top: box.bottom, maxHeight: Math.max(0, window.innerHeight - box.bottom - 8) }) }}
        onClickCapture={event => { if ((event.target as Element).closest('[data-pane-view-trigger]')) setPinned(true); }}
        onMouseEnter={showPanel} onMouseLeave={leavePanel}
        onFocusCapture={() => setPanelFocus(true)} onBlurCapture={blurPanel}>
        {hideGrip && grip()}{hidePicker && picker()}{hideHistory && historyActions()}
        {hideState && <PaneState session={node.session} runtime={node.runtime} compact />}{hideFilter && filter()}
        {hideMode && mode()}{hideSplit && splits()}
      </div>
    </div>, document.body)}
    {!connectionLost && floatingTip.tip}
    {children ?? (prepare ? <div className={styles.preparingPane} data-pane-preparing={prepare.error ? 'error' : 'loading'}>
      <ChatPane paneId={node.id} session={null} runtime={prepare.runtime} mode="rich" disabled={preparing}
        preparing={prepare} adopt={ctx.adopt} onClose={() => ctx.close(node.id)} />
    </div> : <ViewOf node={node} ctx={ctx} query={query} />)}
    {!hidden && <ReplyBorder pulse={reply} />}
  </section>;
}

function ViewOf({ node, ctx, query }: { node: PaneNode; ctx: PaneComponentProps['ctx']; query: string }) {
  const [visited, setVisited] = useState<PaneView[]>([node.view]);
  useEffect(() => { setVisited((views: PaneView[]) => views.includes(node.view) ? views : [...views, node.view]); }, [node.view]);
  const views = visited.includes(node.view) ? visited : [...visited, node.view];
  // Non-chat state is pane-local. Both chat renderers share one session and draft.
  return <>
    {views.filter(view => !isChat(view)).map(view => <div data-view-slot className={styles.viewSlot} key={view} hidden={view !== node.view}>
      {view === 'kanban' && <KanbanView paneId={node.id} />}
      {view === 'sessions' && <SessionsView paneId={node.id} query={query} setView={ctx.setView} />}
      {view === 'devices' && <DevicesView embedded paneId={node.id} preparing={ctx.preparing} />}
    </div>)}
    {views.some(isChat) && <div data-view-slot className={styles.viewSlot} hidden={!isChat(node.view)}>
      <ChatPane paneId={node.id} session={node.session} runtime={node.runtime} mode={node.view} adopt={ctx.adopt} onClose={() => ctx.close(node.id)} />
    </div>}
  </>;
}
