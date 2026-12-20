import { useT } from '../i18n/i18n';
import { useContext, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { clamp, isChat, type PaneView } from './data';
import { arrange, collectPanes, dropZone, replaceNode, splitPane, removePane, movePane, reorderPanes, navigatePane } from './tree';
import MobileTabs from './MobileTabs';
import Pane, { label, PANE_DRAG } from './Pane';
import { metaFor, useSessions } from './sessions';
import { FleetConnectionLost } from './FleetStatusOverlay';
import styles from './styles/shell.module.css';
import type { DropTarget, PaneComponentProps, PaneEdge, PanePrepare, PaneRect, PaneTree, PositionedPane, SplitNode } from './types';

type SplitWorkspaceProps = {
  tree: PaneTree | null;
  setTree: Dispatch<SetStateAction<PaneTree | null>>;
  width: number;
  height: number;
  compact?: boolean;
  paneComponent?: React.ComponentType<PaneComponentProps>;
  notice?: ReactNode;
  preparing?: Record<string, PanePrepare>;
  onPaneClose?: (paneId: string) => void;
};

export default function SplitWorkspace({ tree, setTree, width, height, compact = false,
  paneComponent: PaneComponent = Pane, notice, preparing, onPaneClose }: SplitWorkspaceProps) {
  const t = useT();
  const { byId } = useSessions();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const container = useRef<HTMLDivElement | null>(null);
  const dragSource = useRef<string | null>(null);
  const touchDrag = useRef<{ id: string; pointerId: number; x: number; y: number } | null>(null);
  const panes = tree ? collectPanes(tree) : [];
  const activeId = panes.some(p => p.id === selectedId) ? selectedId : panes[0]?.id;
  const layout = tree ? arrange(tree, Math.max(0, width - 2), Math.max(0, height - 2)) : { panes: [] as PositionedPane[], dividers: [] };
  const hasMultiplePanes = panes.length > 1;
  // Selection still drives actions in a single pane, but never paints a frame.
  const focusedRect: React.CSSProperties | undefined = hasMultiplePanes && !compact && activeId
    ? layout.panes.find(p => p.node.id === activeId)?.rect
    : undefined;
  const setView = (id: string, view: PaneView) => setTree(current => replaceNode(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, id, p => p.type !== 'pane' || (isChat(view) && !p.session) ? p : navigatePane(p, { view })));
  const openSession = (session: string) => setTree(current => replaceNode(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, activeId ?? '', p => p.type === 'pane' ? navigatePane(p, { view: 'rich', session }) : p));
  const move = (source: string, target: string, edge: PaneEdge) => {
    setTree(current => movePane(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, source, target, edge)); setSelectedId(source);
    setDropTarget(null); dragSource.current = null;
  };
  // A pane that creates its first session adopts the runtime's id and binds the
  // runtime that created it, so the tree persists a real identity rather than an
  // empty draft and the header keeps resolving the session on its owning device
  // even after the page selects another runtime.
  const adopt = (paneId: string, session: string, runtime?: string) => setTree(current => replaceNode(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, paneId, p => p.type === 'pane' ? navigatePane(p, { session, runtime: runtime || p.runtime || null }) : p));
  const updatePane = (id: string, update: (node: PaneTree) => PaneTree) => setTree(current => replaceNode(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, id, node => update(node)));
  const ctx = { setView, openSession, adopt, updatePane, count: panes.length, preparing,
    split: (id: string, edge: PaneEdge) => setTree(current => splitPane(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, id, edge)),
    close: (id: string) => { onPaneClose?.(id); setTree(current => removePane(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, id)); },
    focus: setSelectedId, activeId };
  // Touch drag support: iOS and iPadOS never deliver HTML5 drag events for
  // finger input, so the grip also runs a pointer-event drag that reuses the
  // same drop zones and preview as the mouse drag.
  const paneAt = (x: number, y: number): DropTarget | null => {
    const origin = container.current?.getBoundingClientRect();
    if (!origin) return null;
    for (const { node, rect } of layout.panes) {
      const left = origin.left + rect.left, top = origin.top + rect.top;
      if (x < left || x > left + rect.width || y < top || y > top + rect.height) continue;
      return { id: node.id, edge: dropZone(x - left, y - top, rect.width, rect.height) };
    }
    return null;
  };
  const touchPreview = (current: { id: string; x: number; y: number }) => {
    const found = paneAt(current.x, current.y);
    const next = found && found.id !== current.id ? found : null;
    setDropTarget((old: DropTarget | null) => old?.id === next?.id && old?.edge === next?.edge ? old : next);
    return next;
  };
  const dragProps = (id: string) => ({ draggable: true, onDragStart: (e: React.DragEvent) => {
    if (touchDrag.current) { e.preventDefault(); return; }
    dragSource.current = id;
    e.dataTransfer.setData(PANE_DRAG, id);
    e.dataTransfer.effectAllowed = 'move';
  }, onDragEnd: () => { dragSource.current = null; setDropTarget(null); },
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      if (compact || e.pointerType !== 'touch' || !e.isPrimary || e.button !== 0 || touchDrag.current) return;
      e.preventDefault();
      touchDrag.current = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY };
      dragSource.current = id;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      const current = touchDrag.current;
      if (!current || current.pointerId !== e.pointerId) return;
      current.x = e.clientX; current.y = e.clientY;
      touchPreview(current);
    },
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => {
      const current = touchDrag.current;
      if (!current || current.pointerId !== e.pointerId) return;
      touchDrag.current = null;
      const target = touchPreview(current);
      if (target) move(current.id, target.id, target.edge);
      else { dragSource.current = null; setDropTarget(null); }
    },
    onPointerCancel: (e: React.PointerEvent<HTMLElement>) => {
      if (touchDrag.current?.pointerId !== e.pointerId) return;
      touchDrag.current = null; dragSource.current = null; setDropTarget(null);
    } });
  const preview = dropTarget ? layout.panes.find(({ node }) => node.id === dropTarget.id) : null;
  const previewRect = preview ? compact ? { left: 0, top: 0, width: Math.max(0, width - 2), height: '100%' } : preview.rect : undefined;
  const previewDirection = preview ? { left: styles.splitLeft, right: styles.splitRight, top: styles.splitTop, bottom: styles.splitBottom }[dropTarget!.edge] : null;
  return (
    <div data-workspace-shell data-compact={compact ? "" : undefined} className={`${styles.shell} ${compact ? styles.compact : ''}`}>
      {notice}
      <div data-panes className={styles.panes} ref={container}>
        {layout.panes.map(({ node, rect }) => <PaneComponent key={node.id} node={node} ctx={ctx}
          rect={compact ? { left: 0, top: 0, width: Math.max(0, width - 2), height: '100%' } : rect}
          hidden={compact && node.id !== activeId} dragProps={hasMultiplePanes ? dragProps(node.id) : undefined}
          setDropTarget={setDropTarget} dragSource={dragSource} move={move} />)}
        {!compact && layout.dividers.map(item => <Divider key={item.node.id} {...item} container={container}
          setRatio={(ratio: number) => setTree(current => replaceNode(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, item.node.id, n => ({ ...n, ratio })))} />)}
        {focusedRect && <div data-pane-frame className={styles.paneFrame} style={focusedRect} aria-hidden="true" />}
        {preview && <div className={styles.dropPreviewFrame} style={previewRect} aria-hidden="true"><div data-drop-preview className={`${styles.dropPreview} ${previewDirection}`} /></div>}
      </div>
      {compact && hasMultiplePanes && <MobileTabs panes={panes} activeId={activeId} label={pane => isChat(pane.view) && pane.session ? { prefix: t('fleet.chat').toLocaleUpperCase(), name: metaFor(byId, pane.session, t('fleet.new_session'), pane.runtime ?? undefined).title } : { prefix: label(pane, t) }}
        select={setSelectedId} reorder={(source, target, after) => setTree(current => reorderPanes(current ?? tree ?? { type: 'pane', id: 'empty', view: 'sessions', session: null }, source, target, after))} />}
    </div>
  );
}

type DividerProps = {
  node: SplitNode;
  rect: PaneRect;
  parent: PaneRect;
  limits: [number, number];
  container: React.RefObject<HTMLDivElement | null>;
  setRatio: (ratio: number) => void;
};

function Divider({ node, rect, parent, limits, container, setRatio }: DividerProps) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  const dragging = useRef(false);
  const horizontal = node.dir === 'h';
  const update = (e: React.PointerEvent<HTMLDivElement>) => {
    if (connectionLost || !dragging.current || !container.current) return;
    const origin = container.current.getBoundingClientRect();
    const offset = horizontal ? e.clientX - origin.left - parent.left : e.clientY - origin.top - parent.top;
    const gap = horizontal ? rect.width : rect.height;
    const available = (horizontal ? parent.width : parent.height) - gap;
    if (available > 0) setRatio(clamp((offset - gap / 2) / available, ...limits));
  };
  const finish = (e: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = false;
    delete e.currentTarget.dataset.dragging;
  };
  return <div className={styles.divider} style={rect} role="separator" tabIndex={0}
    aria-label={horizontal ? t('fleet.resize_columns') : t('fleet.resize_rows')} aria-orientation={horizontal ? 'vertical' : 'horizontal'}
    aria-valuenow={Math.round(node.ratio * 100)} aria-valuemin={Math.round(limits[0] * 100)} aria-valuemax={Math.round(limits[1] * 100)}
    onPointerDown={(e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault(); dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.dataset.dragging = 'true';
    }} onPointerMove={update} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) => {
      const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (!keys.includes(e.key)) return;
      e.preventDefault(); setRatio(clamp(node.ratio + (e.key === keys[0] ? -.05 : .05), ...limits));
    }} />;
}
