import { useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import shellStyles from '../styles/shell.module.css';

type Hint = { text: string } & ({ anchor: Element } | { x: number; y: number });

/** Keep hints outside clipped panes, optionally anchored to a shared control. */
export function useFloatingTip(anchorSelector?: string) {
  const [hint, setHint] = useState<Hint | null>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const showAtAnchor = (text: string, target: Element) => {
    if (anchorSelector) setHint({ text, anchor: target.closest(anchorSelector) ?? target });
  };

  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element || !hint || !('anchor' in hint)) return;
    const { anchor } = hint;
    const position = () => {
      const box = anchor.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
      const inset = 8, gap = 4;
      const left = box.left + (box.width - width) / 2;
      const below = box.bottom + gap, above = box.top - gap - height;
      const top = below + height <= window.innerHeight - inset || above < inset ? below : above;
      element.style.left = `${Math.max(inset, Math.min(left, window.innerWidth - width - inset))}px`;
      element.style.top = `${Math.max(inset, Math.min(top, window.innerHeight - height - inset))}px`;
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [hint]);

  const events = (text: string) => ({
    ...(anchorSelector ? {
      onMouseEnter: (event: MouseEvent) => {
        if (!event.currentTarget.matches(':disabled')) showAtAnchor(text, event.currentTarget);
      },
    } : {
      onMouseMove: (event: MouseEvent) => {
        if (!event.currentTarget.matches(':disabled')) setHint({ text, x: event.clientX, y: event.clientY });
      },
    }),
    onMouseLeave: () => setHint(null),
    onFocus: (event: FocusEvent) => {
      if (event.currentTarget.matches(':disabled')) return;
      if (anchorSelector) showAtAnchor(text, event.currentTarget);
      else {
        const box = event.currentTarget.getBoundingClientRect();
        setHint({ text, x: box.left, y: box.bottom });
      }
    },
    onBlur: () => setHint(null),
  });
  const tip = hint && createPortal(<div className={`ws ${shellStyles.tipPortal}`}><div ref={bubble} role="tooltip" className={shellStyles.paneFloatingTip}
    style={'anchor' in hint ? undefined : {
      left: Math.max(8, Math.min(hint.x + 8, window.innerWidth - Math.min(280, window.innerWidth - 16) - 8)),
      top: Math.max(8, Math.min(hint.y + 14, window.innerHeight - 70)),
    }}>{hint.text}</div></div>, document.body);
  return { events, tip };
}
