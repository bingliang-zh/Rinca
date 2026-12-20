import controlStyles from '../styles/theme.module.css';
import { useContext, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../../i18n/i18n';
import { isChat, VIEWS } from '../data';
import { FleetConnectionLost } from '../FleetStatusOverlay';
import type { PaneView } from '../types';
import { ViewIcon, usePaneTitle } from './PaneTitle';
import styles from './PaneViewPicker.module.css';

type PickerOption = { key: PaneView | 'chat'; label: string; disabled?: boolean };

type PickerProps = { view: PaneView; session: string | null; runtime?: string | null; disabled?: boolean; onChange: (view: PaneView) => void };

export default function PaneViewPicker({ view, session, runtime, disabled = false, onChange }: PickerProps) {
  const t = useT(), hint = usePaneTitle(view, session, runtime), id = useId();
  const connectionLost = useContext(FleetConnectionLost);
  const root = useRef<HTMLSpanElement | null>(null), trigger = useRef<HTMLButtonElement | null>(null), menu = useRef<HTMLDivElement | null>(null);
  const [expanded, setOpen] = useState(false), [active, setActive] = useState(0), [position, setPosition] = useState<CSSProperties>({});
  const open = expanded && !connectionLost;
  useEffect(() => { if (connectionLost) setOpen(false); }, [connectionLost]);
  // Chat is one picker choice; the header mode toggle switches rich and TUI.
  const value = isChat(view) ? 'chat' : view;
  const options: PickerOption[] = [...Object.entries(VIEWS).filter(([key]) => !isChat(key as PaneView)).map(([key, item]) => ({ key: key as PaneView, label: t(item.label) })),
    { key: 'chat', label: t('fleet.chat'), disabled: !session }];
  const enabled = options.map((option, index) => option.disabled ? -1 : index).filter(index => index >= 0);
  const close = () => setOpen(false);
  const show = () => {
    if (!trigger.current) return;
    const box = trigger.current.getBoundingClientRect(), width = Math.min(160, window.innerWidth - 16);
    const height = Math.min(120, window.innerHeight - 16);
    setPosition({ width, maxHeight: height, left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
      top: box.bottom + height + 8 <= window.innerHeight ? box.bottom + 3 : Math.max(8, box.top - height - 3) });
    setActive(Math.max(0, options.findIndex(option => option.key === value))); setOpen(true);
  };
  const choose = (index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    close(); onChange(option.key === 'chat' ? 'rich' : option.key); trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) close(); };
    const scroll = (event: Event) => { if (!menu.current?.contains(event.target as Node)) close(); };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { if (!trigger.current?.getClientRects().length) close(); });
    if (root.current) observer?.observe(root.current);
    document.addEventListener('pointerdown', outside); window.addEventListener('resize', close);
    document.addEventListener('scroll', scroll, true);
    return () => {
      observer?.disconnect();
      document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', close);
      document.removeEventListener('scroll', scroll, true);
    };
  }, [open]);
  useEffect(() => {
    const list = menu.current, option = document.getElementById(`${id}-${active}`);
    if (!open || !list || !option) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [open, active, id]);
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Tab') { close(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === 'Escape') { close(); return; }
    if (!open) { show(); return; }
    if (event.key === 'Enter' || event.key === ' ') { choose(active); return; }
    if (event.key === 'Home') setActive(enabled[0]);
    else if (event.key === 'End') setActive(enabled[enabled.length - 1]);
    else setActive(enabled[(enabled.indexOf(active) + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length]);
  };
  return <span ref={root} className={styles.paneViewPicker} data-pane-picker role="group" aria-label={hint}>
    <button ref={trigger} type="button" className={[controlStyles.controlButton, (styles.paneViewTrigger)].filter(Boolean).join(' ')} data-pane-view-trigger role="combobox" aria-label={t('fleet.pane_view')}
      aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open ? `${id}-${active}` : undefined} disabled={disabled} onKeyDown={keyboard} onClick={() => open ? close() : show()}>
      <ViewIcon view={view} /><span className={styles.paneViewLabel} data-pane-view-label>{options.find(option => option.key === value)?.label}</span>
      <svg className={styles.paneViewChevron} viewBox="0 0 8 6" aria-hidden="true"><path d="m1 1 3 3 3-3" /></svg>
    </button>
    {open && createPortal(<div className={styles.paneViewPortal}><div ref={menu} className={styles.paneViewMenu} data-pane-menu id={id}
      role="listbox" aria-label={t('fleet.pane_view')} style={position} onMouseDown={event => event.preventDefault()}>
      {options.map((option, index) => <div key={option.key} id={`${id}-${index}`} role="option" className={styles.paneViewOption}
        aria-selected={option.key === value} aria-disabled={!!option.disabled} data-active={index === active}
        onPointerMove={() => { if (!option.disabled) setActive(index); }} onClick={() => choose(index)}>
        <ViewIcon view={option.key === 'chat' ? 'rich' : option.key} /><span>{option.label}</span>
      </div>)}
    </div></div>, document.body)}
  </span>;
}
