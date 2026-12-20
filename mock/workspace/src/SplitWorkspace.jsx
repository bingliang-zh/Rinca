import { useRef, useState } from 'react';
import { clamp } from './data.js';
import { arrange, collectPanes, replaceNode, splitPane, removePane, movePane, reorderPanes } from './tree.js';
import MobileTabs from './MobileTabs.jsx';
import Pane, { label, PANE_DRAG } from './Pane.jsx';

export default function SplitWorkspace({ tree, setTree, width, height, compact = false, paneComponent: PaneComponent = Pane, notice }) {
  const [selectedId, setSelectedId] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  const container = useRef(null);
  const dragSource = useRef(null);
  const panes = tree ? collectPanes(tree) : [];
  const activeId = panes.some(p => p.id === selectedId) ? selectedId : panes[0]?.id;
  const layout = tree ? arrange(tree, width, height) : { panes: [], dividers: [] };
  const setView = (id, view) => setTree(t => replaceNode(t, id, p => ({ ...p, view })));
  const openSession = session => setTree(t => replaceNode(t, activeId, p => ({ ...p, view: 'rich', session })));
  const move = (source, target, edge) => {
    setTree(t => movePane(t, source, target, edge)); setSelectedId(source);
    setDropTarget(null); dragSource.current = null;
  };
  const ctx = { setView, openSession, count: panes.length,
    split: (id, edge) => setTree(t => splitPane(t, id, edge)),
    close: id => setTree(t => removePane(t, id)),
    focus: setSelectedId, activeId };
  const dragProps = id => ({ draggable: true, onDragStart: e => {
    dragSource.current = id;
    e.dataTransfer.setData(PANE_DRAG, id);
    e.dataTransfer.effectAllowed = 'move';
  }, onDragEnd: () => { dragSource.current = null; setDropTarget(null); } });
  return (
    <div className={'shell' + (compact ? ' compact' : '')} ref={container}>
      {notice}
      <div className="panes">
        {!tree && <div className="loading" role="status">{notice ? 'Workspace unavailable' : 'Loading workspace…'}</div>}
        {layout.panes.map(({ node, rect }) => <PaneComponent key={node.id} node={node} ctx={ctx}
          rect={compact ? { left: 0, top: 0, width: '100%', height: '100%' } : rect}
          hidden={compact && node.id !== activeId} dragProps={dragProps(node.id)}
          dropTarget={dropTarget} setDropTarget={setDropTarget} dragSource={dragSource} move={move} />)}
        {!compact && layout.dividers.map(item => <Divider key={item.node.id} {...item} container={container}
          setRatio={ratio => setTree(t => replaceNode(t, item.node.id, n => ({ ...n, ratio })))} />)}
      </div>
      {compact && panes.length > 1 && <MobileTabs panes={panes} activeId={activeId} label={label}
        select={setSelectedId} reorder={(source, target, after) => setTree(t => reorderPanes(t, source, target, after))} />}
    </div>
  );
}

function Divider({ node, rect, parent, limits, container, setRatio }) {
  const dragging = useRef(false);
  const horizontal = node.dir === 'h';
  const update = e => {
    if (!dragging.current) return;
    const origin = container.current.getBoundingClientRect();
    const offset = horizontal ? e.clientX - origin.left - parent.left : e.clientY - origin.top - parent.top;
    const gap = horizontal ? rect.width : rect.height;
    const available = (horizontal ? parent.width : parent.height) - gap;
    if (available > 0) setRatio(clamp((offset - gap / 2) / available, ...limits));
  };
  const finish = e => {
    dragging.current = false;
    e.currentTarget.classList.remove('drag');
  };
  return <div className={'divider ' + node.dir} style={rect} role="separator" tabIndex={0}
    aria-label={horizontal ? 'Resize columns' : 'Resize rows'} aria-orientation={horizontal ? 'vertical' : 'horizontal'}
    aria-valuenow={Math.round(node.ratio * 100)} aria-valuemin={Math.round(limits[0] * 100)} aria-valuemax={Math.round(limits[1] * 100)}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault(); dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.classList.add('drag');
    }} onPointerMove={update} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
    onKeyDown={e => {
      const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (!keys.includes(e.key)) return;
      e.preventDefault(); setRatio(clamp(node.ratio + (e.key === keys[0] ? -.05 : .05), ...limits));
    }} />;
}
