import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { RICH_REPLY, metaFor } from '../data.js';
import ChatRichView from './ChatRich.jsx';
import ChatTUIView from './ChatTUI.jsx';

const ChatContext = createContext(null);
let sequence = 0;
const message = (role, text) => ({ key: `message-${sequence++}`, role, text });
const initialSession = session => ({ busy: false, messages: [
  { key: 'intro', role: 'system', text: `device: ${metaFor(session).device} · type / for commands · mock session` },
] });

export function ChatProvider({ children, initialSessions = [] }) {
  const [sessions, setSessions] = useState(() => new Map(initialSessions));
  const timers = useRef(new Map());
  useEffect(() => () => { for (const timer of timers.current.values()) clearTimeout(timer); }, []);
  const submit = (key, session, text) => {
    text = text.trim();
    if (!text || timers.current.has(key)) return false;
    const command = text.startsWith('/');
    const entry = message(command ? 'system' : 'user', command ? `${text} — mock command (no runtime call)` : text);
    setSessions(previous => {
      const state = previous.get(key) || initialSession(session);
      return new Map(previous).set(key, { busy: !command, messages: [...state.messages, entry] });
    });
    if (!command) timers.current.set(key, setTimeout(() => {
      timers.current.delete(key);
      setSessions(previous => new Map(previous).set(key, { busy: false,
        messages: [...previous.get(key).messages,
          message('tool', 'bash · mock execution · exit 0'), message('assistant', RICH_REPLY)] }));
    }, 1200));
    return true;
  };
  return <ChatContext.Provider value={{ sessions, submit }}>{children}</ChatContext.Provider>;
}

export default function ChatPane({ paneId, session, mode }) {
  const { sessions, submit } = useContext(ChatContext);
  const fallback = useMemo(() => initialSession(session), [session]);
  const key = session || `new:${paneId}`;
  const state = sessions.get(key) || fallback;
  const [input, setInput] = useState('');
  const send = text => { if (submit(key, session, text)) setInput(''); };
  const props = { session, input, setInput, send, busy: state.busy, messages: state.messages };
  return <>
    <div className="chat-renderer" hidden={mode !== 'rich'}><ChatRichView {...props} /></div>
    <div className="chat-renderer" hidden={mode !== 'tui'}><ChatTUIView {...props} /></div>
  </>;
}
