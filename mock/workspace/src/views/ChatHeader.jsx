import { metaFor } from '../data.js';

/* The session title bar shared by both chat renderers. It lives outside the
   normal flow so it can stay hidden until the pointer is near the top of the
   pane; see .head-zone in styles.css. */
export default function ChatHeader({ session, busy, terminal = false }) {
  const meta = metaFor(session);
  return <div className="head-zone">
    <header>
      <h1>{terminal ? `⌗ ${meta.title}` : meta.title}</h1>
      {!terminal && <>
        <span className="device">{meta.device}</span>
        <div className="state"><span className={'sdot' + (busy ? ' busy' : '')} /><span>{busy ? 'running' : 'idle'}</span></div>
      </>}
    </header>
  </div>;
}
