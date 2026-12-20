import { useEffect, useState } from 'react';
import { VIEWS, isChat } from './data.js';
import { dropZone } from './tree.js';
import KanbanView from './views/Kanban.jsx';
import SessionsView from './views/Sessions.jsx';
import SettingsView from './views/Settings.jsx';
import ChatPane from './views/ChatSession.jsx';

export const label = pane => VIEWS[pane.view].label + (isChat(pane.view) && pane.session ? ` · ${pane.session}` : '');
export const PANE_DRAG = 'text/pane-id';

// Two split controls, not four: each box is one pane outline with a divider,
// and the half you click is the half the new pane takes. Halves stay separate
// buttons so keyboard and screen-reader users get the same four actions.
const SPLIT_GROUPS = [
  { axis: 'v', edges: ['left', 'right'] },
  { axis: 'h', edges: ['top', 'bottom'] },
];

export default function Pane({ node, ctx, rect, hidden, dragProps, dropTarget, setDropTarget, dragSource, move, children }) {
  // Icon-only control: aria-label names it for assistive tech and data-tip shows
  // the same short text on hover, so no native title bubble appears.
  const nextMode = node.view === 'rich' ? 'tui' : 'rich';
  const modeLabel = nextMode === 'tui' ? 'TUI mode' : 'Chat mode';
  const edge = dropTarget?.id === node.id ? dropTarget.edge : null;
  const accepts = e => dragSource.current && dragSource.current !== node.id && e.dataTransfer.types.includes(PANE_DRAG);
  const zone = e => {
    const box = e.currentTarget.getBoundingClientRect();
    return dropZone(e.clientX - box.left, e.clientY - box.top, box.width, box.height);
  };
  return <section className={'pane' + (ctx.activeId === node.id ? ' focused' : '')}
    data-pane-id={node.id} aria-label={label(node)} style={{ ...rect, display: hidden ? 'none' : undefined }}
    onPointerDownCapture={() => ctx.focus(node.id)} onFocusCapture={() => ctx.focus(node.id)}
    onDragOver={e => {
      if (!accepts(e)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      const next = zone(e);
      setDropTarget(old => old?.id === node.id && old.edge === next ? old : { id: node.id, edge: next });
    }}
    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDropTarget(null); }}
    onDrop={e => {
      if (!accepts(e)) return;
      e.preventDefault(); e.stopPropagation();
      if (e.dataTransfer.getData(PANE_DRAG) === dragSource.current) move(dragSource.current, node.id, zone(e));
      setDropTarget(null);
    }}>
    {edge && <div className={'drop-preview ' + edge} aria-hidden="true" />}
    <div className="hd">
      <span className="grip" data-tip="Drag to move" {...dragProps}>···</span>
      <select aria-label="Pane view" value={isChat(node.view) ? 'chat' : node.view}
        onChange={e => ctx.setView(node.id, e.target.value === 'chat' ? 'rich' : e.target.value)}>
        {Object.entries(VIEWS).filter(([id]) => !isChat(id)).map(([id, view]) => <option key={id} value={id}>{view.label}</option>)}
        <option value="chat">Chat</option>
      </select>
      {isChat(node.view) && <button className="mode-action" aria-label={modeLabel} data-tip={modeLabel} onClick={() => ctx.setView(node.id, nextMode)}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="1" />
          {node.view === 'rich' ? <path d="m5 7 3 3-3 3m5 0h4" /> : <path d="M5 7h10M5 10h10M5 13h6" />}</svg>
      </button>}
      <div className="split-actions">
        {SPLIT_GROUPS.map(group => <span className="split-group" key={group.axis} data-axis={group.axis}>
          {group.edges.map(edge => <button key={edge} className={'split-action split-' + edge}
            disabled={ctx.preview} aria-label={`New pane ${edge}`} data-tip={`New pane ${edge}`}
            onClick={() => ctx.split(node.id, edge)} />)}
        </span>)}
      </div>
      <button className="pane-close" aria-label="Close pane" data-tip="Close pane" disabled={ctx.count === 1} onClick={() => ctx.close(node.id)}>×</button>
    </div>
    {children ?? <ViewOf node={node} ctx={ctx} />}
  </section>;
}

function ViewOf({ node, ctx }) {
  const [visited, setVisited] = useState([node.view]);
  useEffect(() => { setVisited(views => views.includes(node.view) ? views : [...views, node.view]); }, [node.view]);
  const views = visited.includes(node.view) ? visited : [...visited, node.view];
  // Non-chat state is pane-local. Both chat renderers share one session and draft.
  return <>
    {views.filter(view => !isChat(view)).map(view => <div className="view-slot" key={view} hidden={view !== node.view}>
      {view === 'kanban' && <KanbanView openSession={ctx.openSession} />}
      {view === 'sessions' && <SessionsView openSession={ctx.openSession} />}
      {view === 'settings' && <SettingsView />}
    </div>)}
    {views.some(isChat) && <div className="view-slot" hidden={!isChat(node.view)}>
      <ChatPane key={node.session} paneId={node.id} session={node.session} mode={node.view}
        />
    </div>}
  </>;
}
