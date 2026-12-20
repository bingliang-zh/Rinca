import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import styles from './Modal.module.css';

const dialogs: HTMLElement[] = [];
function syncStack() {
  for (const dialog of dialogs) {
    const background = dialog !== dialogs.at(-1);
    dialog.parentElement?.toggleAttribute('inert', background);
    if (background) dialog.parentElement?.setAttribute('aria-hidden', 'true');
    else dialog.parentElement?.removeAttribute('aria-hidden');
  }
}
function controls(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(
    'button, a[href], input:not([type="hidden"]), select, textarea, summary, [tabindex]',
  )).filter(element => element.tabIndex >= 0 && !element.matches(':disabled') &&
    !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
    getComputedStyle(element).display !== 'none' && getComputedStyle(element).visibility !== 'hidden');
}

export function Modal({
  open,
  onClose,
  title,
  children,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogs.push(dialog);
    syncStack();
    const isTop = () => dialogs.at(-1) === dialog;
    const enter = () => (controls(dialog)[0] ?? dialog).focus();
    enter();
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeRef.current(); return; }
      if (e.key !== 'Tab') return;
      const items = controls(dialog);
      const first = items[0];
      const last = items.at(-1);
      if (!first) { e.preventDefault(); dialog.focus(); return; }
      if (!dialog.contains(document.activeElement) || (e.shiftKey && document.activeElement === first) ||
          (!e.shiftKey && document.activeElement === last)) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    };
    const onFocus = (e: FocusEvent) => {
      if (isTop() && !dialog.contains(e.target as Node)) enter();
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocus);
    return () => {
      const wasTop = isTop();
      dialogs.splice(dialogs.indexOf(dialog), 1);
      syncStack();
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocus);
      if (wasTop) {
        const top = dialogs.at(-1);
        if (trigger?.isConnected && (!top || top.contains(trigger))) trigger.focus();
        else if (top) (controls(top)[0] ?? top).focus();
      }
    };
  }, [open]);
  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div data-modal-overlay className={styles.overlay} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} data-modal className={styles.modal} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <h3 id={titleId}>{title}</h3>
        {children}
        {actions && <div data-modal-actions className={styles.actions}>{actions}</div>}
      </div>
    </div>,
    document.body,
  );
}
