import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './TooltipLayer.module.css';

interface Hint {
  anchor: Element;
  describedElement: Element;
  text: string;
}

/** One delegated, timer-free plain-text tooltip layer per SPA. */
export function TooltipLayer() {
  const [hint, setHint] = useState<Hint | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    let hovered: Element | null = null;
    let focused: Element | null = null;
    const anchor = (target: EventTarget | null) => {
      const element = target instanceof Element ? target.closest('[data-tooltip]') : null;
      // Disabled controls do not advertise their action while unavailable.
      return element?.closest(':disabled') ? null : element;
    };
    const sync = () => {
      if (!hovered?.isConnected) hovered = null;
      if (!focused?.isConnected) focused = null;
      const element = hovered ?? anchor(focused);
      const text = element?.getAttribute('data-tooltip');
      setHint((previous) => {
        if (!element || !text) return null;
        const describedElement = focused && element.contains(focused) ? focused : element;
        return previous?.anchor === element && previous.text === text && previous.describedElement === describedElement
          ? previous : { anchor: element, describedElement, text };
      });
    };
    const over = (event: MouseEvent) => { hovered = anchor(event.target); sync(); };
    const out = (event: MouseEvent) => {
      if (event.relatedTarget instanceof Node && hovered?.contains(event.relatedTarget)) return;
      hovered = anchor(event.relatedTarget);
      sync();
    };
    const focus = (event: FocusEvent) => { focused = event.target instanceof Element ? event.target : null; sync(); };
    const blur = (event: FocusEvent) => { focused = event.relatedTarget instanceof Element ? event.relatedTarget : null; sync(); };
    const clear = () => { hovered = null; focused = null; setHint(null); };
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') clear(); };
    const observer = new MutationObserver(() => { if (hovered || focused) sync(); });
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-tooltip'], childList: true, subtree: true });
    document.addEventListener('mouseover', over, true);
    document.addEventListener('mouseout', out, true);
    document.addEventListener('focusin', focus, true);
    document.addEventListener('focusout', blur, true);
    document.addEventListener('keydown', key, true);
    document.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    window.addEventListener('blur', clear);
    return () => {
      observer.disconnect();
      document.removeEventListener('mouseover', over, true);
      document.removeEventListener('mouseout', out, true);
      document.removeEventListener('focusin', focus, true);
      document.removeEventListener('focusout', blur, true);
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
      window.removeEventListener('blur', clear);
    };
  }, []);

  useLayoutEffect(() => {
    if (!hint || !tipRef.current) return;
    const { anchor, describedElement } = hint;
    const tip = tipRef.current;
    const rect = anchor.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8));
    const below = rect.bottom + 8;
    const top = Math.max(8, Math.min(
      below + box.height <= window.innerHeight - 8 ? below : rect.top - box.height - 8,
      window.innerHeight - box.height - 8,
    ));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    const descriptions = (describedElement.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    if (!descriptions.includes(id)) describedElement.setAttribute('aria-describedby', [...descriptions, id].join(' '));
    return () => {
      const remaining = (describedElement.getAttribute('aria-describedby') ?? '').split(/\s+/).filter((value) => value && value !== id);
      if (remaining.length) describedElement.setAttribute('aria-describedby', remaining.join(' '));
      else describedElement.removeAttribute('aria-describedby');
    };
  }, [hint, id]);

  return hint ? createPortal(
    <div ref={tipRef} id={id} className={styles.tooltip} role="tooltip">{hint.text}</div>,
    document.body,
  ) : null;
}
