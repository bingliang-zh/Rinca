import { useEffect, useId, useRef, useState } from 'react';
import { COMMANDS } from '../data.js';

export default function ChatComposer({ input, setInput, send, busy, terminal = false, children }) {
  const id = useId(), palette = useRef(null);
  const [index, setIndex] = useState(0);
  const items = input.startsWith('/') && !busy ? COMMANDS.filter(c => c.cmd.startsWith(input.split(' ')[0])) : [];
  const selected = Math.min(index, items.length - 1);
  useEffect(() => {
    const list = palette.current, option = list?.querySelector('[aria-selected="true"]');
    if (!option) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [input, selected]);
  return <>
    <div className="chat-content">
      {children}
      {!!items.length && <div className="palette" id={id} ref={palette} role="listbox" aria-label="Commands">
        {items.map((c, i) => <div key={c.cmd} id={`${id}-${i}`} role="option" aria-selected={i === selected}
          className="cmd" onMouseDown={e => e.preventDefault()} onClick={() => send(c.cmd)}>
          <code>{c.cmd}</code><span>{c.desc}</span>
        </div>)}
      </div>}
    </div>
    <div className="composer">
      {terminal && <span className="prompt" aria-hidden="true">{busy ? '⋯' : '❯'}</span>}
      <textarea aria-label="Message" placeholder={terminal ? 'Message…' : 'Ask the agent…  ( / for commands )'}
        value={input} aria-controls={items.length ? id : undefined} aria-expanded={!!items.length}
        aria-autocomplete="list" aria-activedescendant={items.length ? `${id}-${selected}` : undefined}
        onChange={e => { setInput(e.target.value); setIndex(0); }} onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (items.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault(); setIndex((selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length); return;
          }
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(items.length ? items[selected].cmd : input.trim()); }
          if (e.key === 'Escape') setInput('');
        }} />
    </div>
  </>;
}
