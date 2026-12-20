import { useRef, useState } from 'react';
import Pane from './Pane.jsx';
import { VIEWS, isChat } from './data.js';
import { pane } from './tree.js';
import { PreviewProviders, SIZES } from './previewFixtures.jsx';
import styles from './gallery.module.css';

function PreviewFrame({ view }) {
  const [node, setNode] = useState(() => pane(view, isChat(view) ? 's3' : null));
  const dragSource = useRef(null);
  const ctx = { activeId: node.id, count: 1, preview: true, focus: () => {},
    setView: (_id, next) => setNode(p => ({ ...p, view: next })),
    openSession: session => setNode(p => ({ ...p, view: 'rich', session })) };
  return <PreviewProviders><Pane node={node} ctx={ctx}
    rect={{ left: 0, top: 0, width: '100%', height: '100%' }}
    dragProps={{}} dragSource={dragSource} setDropTarget={() => {}} /></PreviewProviders>;
}

export function PreviewCase({ view, size }) {
  const [revision, reset] = useState(0);
  const frame = useRef(null);
  const overlay = view === 'settings' ? 'Open device dialog' : view === 'sessions' ? 'Open filters' : null;
  return <article className="gallery-case" data-case={`${view}-${size.id}`}>
    <header><span>{size.id} <b>{size.width} × {size.height}</b></span>
      {overlay && <button aria-label="Open overlay" title="Open overlay"
        onClick={() => frame.current.querySelector(`[aria-label="${overlay}"]`)?.click()}>↗</button>}
      <button aria-label="Reset preview" title="Reset preview" onClick={() => reset(n => n + 1)}>↺</button>
    </header>
    <div className="gallery-frame" ref={frame} data-preview={`${view}-${size.id}`} data-chat={isChat(view)}
      style={{ width: size.width, height: size.height }}>
      <PreviewFrame key={`${view}-${revision}`} view={view} />
    </div>
  </article>;
}

export default function ResponsiveGallery({ initialView = 'all', initialSize = 'all' }) {
  const [view, setView] = useState(initialView), [size, setSize] = useState(initialSize);
  const [outlines, setOutlines] = useState(false);
  return <main className={`${styles.root} layout-gallery${outlines ? ' outlines' : ''}`}>
    <header className="gallery-toolbar">
      <h1>Responsive</h1>
      <select aria-label="Preview view" value={view} onChange={e => setView(e.target.value)}>
        <option value="all">All views</option>{Object.entries(VIEWS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}
      </select>
      <select aria-label="Preview size" value={size} onChange={e => setSize(e.target.value)}>
        <option value="all">All sizes</option>{SIZES.map(s => <option key={s.id}>{s.id}</option>)}
      </select>
      <label><input type="checkbox" checked={outlines} onChange={e => setOutlines(e.target.checked)} /> Bounds</label>
      <a href="/">Workspace ↗</a>
    </header>
    {Object.entries(VIEWS).filter(([id]) => view === 'all' || id === view).map(([id, item]) => <section className="gallery-section" key={id}>
      <h2>{item.label}</h2>
      <div className="gallery-row">{SIZES.filter(s => size === 'all' || size === s.id).map(s => <PreviewCase key={s.id} view={id} size={s} />)}</div>
    </section>)}
  </main>;
}
