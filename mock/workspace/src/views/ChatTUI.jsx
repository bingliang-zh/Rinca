import { useEffect, useRef } from 'react';
import { byId, metaFor } from '../data.js';
import ChatComposer from './ChatComposer.jsx';
import ChatHeader from './ChatHeader.jsx';

export default function ChatTUIView({ session, input, setInput, send, busy, messages }) {
  const meta = metaFor(session);
  const termRef = useRef(null);
  useEffect(() => {
    const term = termRef.current;
    term.scrollTop = term.scrollHeight;
  }, [messages, busy]);
  return <div className="ct">
    <ChatHeader session={session} busy={busy} terminal />
    <ChatComposer terminal {...{ input, setInput, send, busy }}>
      <div className="term" ref={termRef}>
        <div className="ln dim">── session {session || 'new'} · device {meta.device} · model {byId[session]?.model || 'default'} ──</div>
        {messages.map(entry => <div key={entry.key} className={'ln ' + ({ user: 'wht', assistant: 'wht', tool: 'cyn', system: 'dim' }[entry.role])}>
          <div className="dim">{entry.role === 'user' ? '❯ user' : entry.role === 'tool' ? '● tool' : entry.role}</div>
          <div>{entry.text}</div>
        </div>)}
        <div className="ln dim">{busy ? '◆ agent_start · isStreaming: true (mock)' : '◆ agent_settled · isStreaming: false (mock)'}</div>
      </div>
    </ChatComposer>
  </div>;
}
