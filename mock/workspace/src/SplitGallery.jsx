import { useState } from 'react';
import SplitWorkspace from './SplitWorkspace.jsx';
import Pane from './Pane.jsx';
import { normalize, pane, splitPane, collectPanes } from './tree.js';
import { PreviewProviders } from './previewFixtures.jsx';
import styles from './gallery.module.css';

export const SCENES = ['columns', 'rows', 'nested', 'uneven', 'deep', 'mobile'];
const leaf = view => ({ type: 'pane', view: view || 'rich', session: 's3' });
const branch = (dir, a, b, ratio = .5) => ({ type: 'split', dir, ratio, a, b });
function makeTree(scene) {
  if (scene === 'deep') {
    let tree = pane();
    for (let i = 0; i < 12; i++) tree = splitPane(tree, collectPanes(tree).at(-1).id, 'right');
    return tree;
  }
  if (scene === 'integration') return normalize(branch('h', leaf('sessions'), branch('v', leaf('rich'), leaf('tui')), .35));
  if (scene === 'nested' || scene === 'mobile') return normalize(branch('h', leaf(), branch('v', leaf(), leaf())));
  return normalize(branch(scene === 'rows' ? 'v' : 'h', leaf(), leaf(), scene === 'uneven' ? .2 : .5));
}
function fixture(scene) {
  const tree = makeTree(scene);
  collectPanes(tree).forEach((node, index) => { node.previewLabel = String.fromCharCode(65 + index); });
  return tree;
}
function BlockPane(props) {
  const [draft, setDraft] = useState('');
  return <Pane {...props}><div className="split-block">
    <strong>{props.node.previewLabel || "New block"}</strong>
    <textarea aria-label="Block draft" placeholder="Draft survives moves" value={draft} onChange={e => setDraft(e.target.value)} />
  </div></Pane>;
}
function SplitFrame({ scene, width, height, compact }) {
  const [tree, setTree] = useState(() => fixture(scene));
  return <PreviewProviders><SplitWorkspace tree={tree} setTree={setTree} width={width} height={height}
    compact={compact} paneComponent={scene === 'integration' ? Pane : BlockPane} /></PreviewProviders>;
}
export function SplitPreview({ scene = 'columns', width = 700, height = 260 }) {
  const [revision, reset] = useState(0);
  const compact = scene === 'mobile' || (scene === 'integration' && width < 700);
  return <article className="gallery-case" data-split-case={scene}>
    <header><span>{scene} <b>{width} × {height} · {compact ? 'mobile' : 'desktop'}</b></span>
      <button aria-label="Reset preview" onClick={() => reset(n => n + 1)}>↺</button></header>
    <div className="gallery-frame" style={{ width, height }}>
      <SplitFrame key={`${scene}-${revision}`} {...{ scene, width, height, compact }} />
    </div>
  </article>;
}
export default function SplitGallery() {
  return <main className={`${styles.root} layout-gallery`}><header className="gallery-toolbar"><h1>Split</h1></header>
    {SCENES.map(scene => <section className="gallery-section" key={scene}>
      <div className="gallery-row"><SplitPreview scene={scene} width={scene === 'mobile' ? 320 : 700} /></div>
    </section>)}
  </main>;
}
