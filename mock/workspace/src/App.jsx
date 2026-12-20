import { useEffect, useState } from 'react';
import { defaultTree, normalize, strip } from './tree.js';
import useStoredLayout from './useStoredLayout.js';
import { layoutUrl } from './api.js';
import SplitWorkspace from './SplitWorkspace.jsx';
import { KanbanProvider } from './views/Kanban.jsx';
import { ChatProvider } from './views/ChatSession.jsx';

const decode = raw => raw?.root ? normalize(raw.root) : defaultTree();
const encode = tree => ({ root: strip(tree) });

export default function App() {
  const { value: tree, setValue: setTree, error, retry } = useStoredLayout(layoutUrl('shell'), decode, encode);
  const [size, setSize] = useState({ width: innerWidth, height: innerHeight });
  useEffect(() => {
    const resize = () => setSize({ width: innerWidth, height: innerHeight });
    window.addEventListener('resize', resize);
    resize();
    return () => window.removeEventListener('resize', resize);
  }, []);
  return <KanbanProvider><ChatProvider>
    <SplitWorkspace tree={tree} setTree={setTree} {...size} compact={size.width < 700}
      notice={error && <div className="notice" role="alert">{error} <button onClick={retry}>Retry</button></div>} />
  </ChatProvider></KanbanProvider>;
}
