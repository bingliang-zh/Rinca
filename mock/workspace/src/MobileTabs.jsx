import { useEffect, useRef, useState } from 'react';

export default function MobileTabs({ panes, activeId, label, select, reorder }) {
  const nav = useRef(null), press = useRef(null), timer = useRef(null), frame = useRef(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    const element = nav.current;
    const preventPan = event => { if (press.current?.active && event.cancelable) event.preventDefault(); };
    element.addEventListener('touchmove', preventPan, { passive: false });
    return () => {
      clearTimeout(timer.current); cancelAnimationFrame(frame.current); press.current = null;
      element.removeEventListener('touchmove', preventPan);
    };
  }, []);
  const clear = () => {
    const current = press.current;
    press.current = null;
    clearTimeout(timer.current); cancelAnimationFrame(frame.current); setPreview(null);
    if (current?.button.hasPointerCapture(current.pointerId)) current.button.releasePointerCapture(current.pointerId);
  };
  const targetAt = (x, y) => {
    const bounds = nav.current.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const buttons = [...nav.current.querySelectorAll('[data-tab-id]')];
    const source = buttons.find(button => button.dataset.tabId === press.current.id)?.getBoundingClientRect();
    if (source && x >= source.left && x <= source.right) return null;
    const others = buttons.filter(button => button.dataset.tabId !== press.current.id);
    const before = others.find(button => { const box = button.getBoundingClientRect(); return x < box.left + box.width / 2; });
    const target = before || others.at(-1);
    return target ? { target: target.dataset.tabId, after: !before } : null;
  };
  const tick = () => {
    const current = press.current;
    if (!current?.active) return;
    const box = nav.current.getBoundingClientRect();
    if (current.y >= box.top && current.y <= box.bottom)
      nav.current.scrollLeft += current.x < box.left + 24 ? -8 : current.x > box.right - 24 ? 8 : 0;
    const target = targetAt(current.x, current.y);
    setPreview(old => old?.source === current.id && old?.target === target?.target && old?.after === target?.after
      ? old : { source: current.id, ...target });
    frame.current = requestAnimationFrame(tick);
  };
  const start = event => {
    const button = event.target.closest('[data-tab-id]');
    if (!button || !event.isPrimary || event.button !== 0 || press.current) return;
    suppressClick.current = false;
    const current = { id: button.dataset.tabId, button, pointerId: event.pointerId,
      x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, active: false };
    press.current = current;
    button.setPointerCapture(event.pointerId);
    timer.current = setTimeout(() => {
      current.active = true; suppressClick.current = true;
      frame.current = requestAnimationFrame(tick);
    }, 350);
  };
  const move = event => {
    const current = press.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX; current.y = event.clientY;
    if (!current.active && Math.hypot(current.x - current.startX, current.y - current.startY) > 8) {
      clearTimeout(timer.current); suppressClick.current = true;
    }
  };
  const finish = (event, commit) => {
    const current = press.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (current.active && commit) {
      const target = targetAt(event.clientX, event.clientY);
      if (target) reorder(current.id, target.target, target.after);
    }
    if (!commit) suppressClick.current = true;
    clear();
  };
  return <nav ref={nav} className={'mobiletabs' + (preview ? ' reordering' : '')} aria-label="Workspace panes"
    onPointerDown={start} onPointerMove={move} onPointerUp={event => finish(event, true)}
    onPointerCancel={event => finish(event, false)} onLostPointerCapture={event => finish(event, false)}
    onKeyDown={event => { if (event.key === 'Escape') clear(); }}
    onContextMenu={event => event.preventDefault()} onDragStart={event => event.preventDefault()}
    onClickCapture={event => { if (suppressClick.current && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); } }}>
    {panes.map((pane, index) => <button key={pane.id} data-tab-id={pane.id} title="Hold to reorder"
      className={'tab' + (pane.id === activeId ? ' on' : '') + (preview?.source === pane.id ? ' dragging' : '')
        + (preview?.target === pane.id ? (preview.after ? ' insert-after' : ' insert-before') : '')}
      aria-current={pane.id === activeId ? 'page' : undefined} onClick={() => select(pane.id)}>
      <span className="n">{index + 1}</span>{label(pane)}
    </button>)}
  </nav>;
}
