import { useEffect, useRef } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { metaFor } from '../data.js';
import ChatComposer from './ChatComposer.jsx';
import ChatHeader from './ChatHeader.jsx';
import { useTheme } from '../Theme.jsx';

let mermaidLoader;
const loadMermaid = () => mermaidLoader ??= import('mermaid').then(({ default: mermaid }) => mermaid);

function Md({ text }) {
  const ref = useRef(null);
  const { resolved } = useTheme();
  useEffect(() => {
    const el = ref.current;
    el.innerHTML = DOMPurify.sanitize(marked.parse(text));
    let cancelled = false;
    for (const mer of el.querySelectorAll('pre code.language-mermaid')) {
      const div = document.createElement('div');
      div.className = 'mermaid';
      div.textContent = mer.textContent;
      mer.closest('pre').replaceWith(div);
      loadMermaid().then(mermaid => {
        if (cancelled) return;
        mermaid.initialize({ startOnLoad: false, theme: getComputedStyle(el).colorScheme === 'light' ? 'default' : 'dark', securityLevel: 'strict' });
        return mermaid.run({ nodes: [div] });
      }).catch(() => { if (!cancelled) div.textContent = 'Diagram unavailable'; });
    }
    return () => { cancelled = true; };
  }, [text, resolved]);
  return <div className="md" ref={ref} />;
}

export default function ChatRichView({ session, input, setInput, send, busy, messages: msgs }) {
  const logRef = useRef(null);
  useEffect(() => { const el = logRef.current; if (el) el.scrollTop = el.scrollHeight; }, [msgs, busy]);

  return (
    <div className="cr">
      <ChatHeader session={session} busy={busy} />
      <ChatComposer {...{ input, setInput, send, busy }}>
        <div className="log" ref={logRef}>
          {msgs.map(m => m.role === 'system' || m.role === 'tool'
            ? <div key={m.key} className="msg system">{m.text}</div>
            : <div key={m.key} className={'msg ' + m.role}>
                <div className="who">{m.role}</div>
                {m.role === 'assistant' ? <div className="bubble"><Md text={m.text} /></div>
                      : <div className="bubble">{m.text}</div>}
              </div>)}
        </div>
      </ChatComposer>
    </div>
  );
}
