import { createContext, useContext } from 'react';
import useStoredLayout from '../useStoredLayout.js';
import { layoutUrl } from '../api.js';
import { byId, TITLES } from '../data.js';
import { COLS, normalizeBoard, moveCard } from './kanbanLayout.js';

const BoardContext = createContext(null);
export function KanbanStateProvider({ children, store }) {
  return <BoardContext.Provider value={store}>{children}</BoardContext.Provider>;
}
export function KanbanProvider({ children }) {
  const store = useStoredLayout(layoutUrl('kanban'), normalizeBoard);
  return <KanbanStateProvider store={store}>{children}</KanbanStateProvider>;
}

export default function KanbanView({ openSession }) {
  const { value: layout, setValue: setLayout, error, retry } = useContext(BoardContext);
  if (!layout) return <div className="kb">{error || 'Loading board…'}{error && <button onClick={retry}>Retry</button>}</div>;
  const cellCards = (col, dev) => layout.cards[col].map(id => byId[id]).filter(s => s.device === dev);
  const dropCard = (event, dev, col, before) => {
    const raw = event.dataTransfer.getData('text/card');
    if (!raw) return;
    event.preventDefault(); event.stopPropagation();
    try {
      const { id } = JSON.parse(raw);
      setLayout(layout => moveCard(layout, id, dev, col, before));
    } catch { /* External drag payloads are not trusted. */ }
  };
  const swapRows = (a, b) => setLayout(l => {
    const devices = [...l.devices];
    const i = devices.findIndex(d => d.id === a), j = devices.findIndex(d => d.id === b);
    if (i < 0 || j < 0) return l;
    [devices[i], devices[j]] = [devices[j], devices[i]];
    return { ...l, devices };
  });

  return (
    <div className="kb">
      <header><h1>Agent Kanban</h1></header>
      {error && <div role="alert">{error} <button onClick={retry}>Retry</button></div>}
      <div className="grid">
        <div className="head">
          <div className="railhead" />
          {COLS.map(c => (
            <div key={c} className="colhead">{TITLES[c]}
              <span className="count">{layout.cards[c].length}</span>
            </div>
          ))}
        </div>
        {layout.devices.map(dev => (
          <div key={dev.id} className={'mrow' + (dev.collapsed ? ' collapsed' : '')}>
            <div className="rail" onDragOver={e => { if (e.dataTransfer.types.includes('text/dev-row')) e.preventDefault(); }}
              onDrop={e => { const src = e.dataTransfer.getData('text/dev-row'); if (src && src !== dev.id) swapRows(src, dev.id); }}>
              <span className="grip" draggable title="Drag to reorder devices"
                onDragStart={e => e.dataTransfer.setData('text/dev-row', dev.id)}>⠿</span>
              <button className="device-toggle" aria-label={`Toggle ${dev.id}`} aria-expanded={!dev.collapsed}
                onClick={() => setLayout(l => ({ ...l, devices: l.devices.map(d => d.id === dev.id ? { ...d, collapsed: !d.collapsed } : d) }))}>
                <span aria-hidden="true">{dev.collapsed ? '▸' : '▾'}</span><span className="name">{dev.id}</span>
              </button>
            </div>
            {COLS.map(col => {
              const cards = cellCards(col, dev.id);
              return (
                <div key={col} className="cell"
                  onDragOver={e => { if (e.dataTransfer.types.includes('text/card')) e.preventDefault(); }}
                  onDrop={e => dropCard(e, dev.id, col)}>
                  <h2 className="cell-heading">{TITLES[col]}<span>{cards.length}</span></h2>
                  {!cards.length && <div className="empty">—</div>}
                  {cards.map(s => (
                    <article key={s.id} className="card" draggable
                      onDrop={e => dropCard(e, dev.id, col, s.id)}
                      onDragStart={e => e.dataTransfer.setData('text/card', JSON.stringify({ id: s.id, from: col }))}>
                      <div className="title" onClick={() => openSession(s.id)}>
                        {s.status === 'running' && <span className="spin" />}{s.title}
                      </div>
                      <div className="meta">
                        <span className={'tag ' + s.status}>{s.status}</span>
                        <span style={{ fontFamily: 'var(--mono)' }}>{s.model}</span>
                        <span style={{ marginLeft: 'auto' }}>{s.at}</span>
                      </div>
                    </article>
                  ))}
                </div>
              );
            })}
            <div className="summary" onClick={() => setLayout(l => ({ ...l, devices: l.devices.map(d => d.id === dev.id ? { ...d, collapsed: false } : d) }))}>
              {COLS.map(c => `${TITLES[c]} ${cellCards(c, dev.id).length}`).join('   ·   ')}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
