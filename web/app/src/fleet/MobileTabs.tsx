import controlStyles from './styles/theme.module.css';
import { useT } from '../i18n/i18n';
import styles from './styles/shell.module.css';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { PaneNode } from './types';

type TabPress = {
  id: string;
  button: HTMLButtonElement;
  pointerId: number;
  x: number;
  y: number;
  startX: number;
  startY: number;
  active: boolean;
};
type ReorderTarget = { target: string; after: boolean };
type ReorderPreview = { source: string; target?: string; after?: boolean };
type MobileTabsProps = {
  panes: PaneNode[];
  activeId: string | null;
  label: (pane: PaneNode) => { prefix: string; name?: string };
  select: (id: string) => void;
  reorder: (source: string, target: string, after: boolean) => void;
};

export default function MobileTabs({ panes, activeId, label, select, reorder }: MobileTabsProps) {
  const t = useT();
  const nav = useRef<HTMLElement | null>(null), press = useRef<TabPress | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null), frame = useRef<number | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<ReorderPreview | null>(null);
  useEffect(() => {
    const element = nav.current;
    const preventPan = (event: TouchEvent) => { if (press.current?.active && event.cancelable) event.preventDefault(); };
    element?.addEventListener('touchmove', preventPan, { passive: false });
    return () => {
      if (timer.current) clearTimeout(timer.current);
      if (frame.current) cancelAnimationFrame(frame.current);
      press.current = null;
      element?.removeEventListener('touchmove', preventPan);
    };
  }, []);
  const clear = () => {
    const current = press.current;
    press.current = null;
    if (timer.current) clearTimeout(timer.current);
    if (frame.current) cancelAnimationFrame(frame.current);
    setPreview(null);
    if (current?.button.hasPointerCapture(current.pointerId)) current.button.releasePointerCapture(current.pointerId);
  };
  const targetAt = (x: number, y: number): ReorderTarget | null => {
    const element = nav.current;
    if (!element || !press.current) return null;
    const bounds = element.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const buttons = [...element.querySelectorAll<HTMLButtonElement>('[data-tab-id]')];
    const source = buttons.find(button => button.dataset.tabId === press.current?.id)?.getBoundingClientRect();
    if (source && x >= source.left && x <= source.right) return null;
    const others = buttons.filter(button => button.dataset.tabId !== press.current?.id);
    const before = others.find(button => { const box = button.getBoundingClientRect(); return x < box.left + box.width / 2; });
    const target = before ?? others.at(-1);
    const id = target?.dataset.tabId;
    return target && id ? { target: id, after: !before } : null;
  };
  const tick = () => {
    const current = press.current;
    const element = nav.current;
    if (!current?.active || !element) return;
    const box = element.getBoundingClientRect();
    if (current.y >= box.top && current.y <= box.bottom)
      element.scrollLeft += current.x < box.left + 24 ? -8 : current.x > box.right - 24 ? 8 : 0;
    const target = targetAt(current.x, current.y);
    setPreview(old => old?.source === current.id && old?.target === target?.target && old?.after === target?.after
      ? old : { source: current.id, ...target });
    frame.current = requestAnimationFrame(tick);
  };
  const start = (event: ReactPointerEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-tab-id]') : null;
    if (!target || !event.isPrimary || event.button !== 0 || press.current) return;
    const id = target.dataset.tabId;
    if (!id) return;
    suppressClick.current = false;
    const current: TabPress = { id, button: target, pointerId: event.pointerId,
      x: event.clientX, y: event.clientY, startX: event.clientX, startY: event.clientY, active: false };
    press.current = current;
    timer.current = setTimeout(() => {
      if (press.current !== current) return;
      current.active = true; suppressClick.current = true;
      try { target.setPointerCapture(event.pointerId); } catch { /* pointer ended or browser claimed pan */ }
      frame.current = requestAnimationFrame(tick);
    }, 350);
  };
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const current = press.current;
    if (!current || current.pointerId !== event.pointerId) return;
    current.x = event.clientX; current.y = event.clientY;
    if (!current.active && Math.hypot(current.x - current.startX, current.y - current.startY) > 8) {
      suppressClick.current = true;
      clear();
    }
  };
  const finish = (event: ReactPointerEvent<HTMLElement>, commit: boolean) => {
    const current = press.current;
    if (!current || current.pointerId !== event.pointerId) return;
    if (current.active && commit) {
      const target = targetAt(event.clientX, event.clientY);
      if (target) reorder(current.id, target.target, target.after);
    }
    if (!commit) suppressClick.current = true;
    clear();
  };
  return <nav ref={nav} className={styles.mobileTabs} aria-label={t('fleet.workspace_panes')}
    onPointerDown={start} onPointerMove={move} onPointerUp={event => finish(event, true)}
    onPointerCancel={event => finish(event, false)} onLostPointerCapture={event => finish(event, false)}
    onKeyDown={event => { if (event.key === 'Escape') clear(); }}
    onContextMenu={event => event.preventDefault()} onDragStart={event => event.preventDefault()}
    onClickCapture={event => { if (suppressClick.current && event.detail !== 0) { event.preventDefault(); event.stopPropagation(); } }}>
    {panes.map((pane, index) => <button key={pane.id} data-tab-id={pane.id} data-tip={t('fleet.hold_to_reorder')}
      className={[controlStyles.controlButton, (`${styles.tab} ${pane.id === activeId ? styles.active : ''} ${preview?.source === pane.id ? styles.dragging : ''} ${preview?.target === pane.id ? (preview.after ? styles.insertAfter : styles.insertBefore) : ''}`)].filter(Boolean).join(' ')}
      aria-current={pane.id === activeId ? 'page' : undefined} onClick={() => select(pane.id)}>
      <span className={styles.number}>{index + 1}</span><span className={styles.tabPrefix}>{label(pane).prefix}</span>
      {label(pane).name && <><span aria-hidden="true">·</span><span data-tab-label className={styles.tabLabel}>{label(pane).name}</span></>}
    </button>)}
  </nav>;
}
