import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import useCoarsePointer from '../useCoarsePointer';
import styles from '../styles/chatRich.module.css';
import dialogStyles from '../styles/piLocalDialog.module.css';

/* Secondary command choices reuse the slash-command palette, including its
   keyboard model. The menu owns focus so Arrow keys work after a command
   response replaces the composer's draft with a chooser. */
export type CommandMenuOption = { id: string; title: string; description?: string; onSelect: () => void };

type CommandMenuProps = { items: CommandMenuOption[]; label: string; cancelLabel?: string; onClose: () => void };

export default function CommandMenu({ items, label, cancelLabel = 'Cancel', onClose }: CommandMenuProps) {
  const coarse = useCoarsePointer();
  const id = useId(), listRef = useRef<HTMLDivElement | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [index, setIndex] = useState(0);
  const selected = Math.min(index, items.length - 1);

  useEffect(() => { setIndex(0); }, [items]);
  useEffect(() => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    listRef.current?.focus({ preventScroll: true });
    // Closing by Escape or selection returns the gesture to the input.
    return () => returnFocus.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const list = listRef.current, option = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !option) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [selected]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIndex((selected + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
    }
    if (event.key === 'Enter') { event.preventDefault(); items[selected]?.onSelect(); }
    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
  };

  return <div className={styles.palette} id={id} ref={listRef} role="listbox" tabIndex={0}
    aria-label={label} aria-activedescendant={items.length ? `${id}-${selected}` : undefined}
    onKeyDown={onKeyDown}>
    {items.map((item, i) => <div key={item.id} id={`${id}-${i}`} role="option" aria-selected={i === selected}
      className={styles.cmd} tabIndex={-1} onClick={() => item.onSelect()}>
      <code>{item.title}</code>{item.description && <span>{item.description}</span>}
    </div>)}
    {coarse && <div className={dialogStyles.touchControls} data-touch-controls>
      <div className={dialogStyles.touchStrip}>
        <button type="button" className={`${dialogStyles.touchKey} ${dialogStyles.touchKeyFull}`} onClick={onClose}>{cancelLabel}</button>
      </div>
    </div>}
  </div>;
}
