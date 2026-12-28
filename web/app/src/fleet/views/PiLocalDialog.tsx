import { useEffect, useRef, useState } from 'react';
import type { PiDialog } from '../../harness/api';
import { useT } from '../../i18n/i18n';
import useCoarsePointer from '../useCoarsePointer';
import styles from '../styles/piLocalDialog.module.css';

export default function PiLocalDialog({ prompt, respond, error }: { prompt: PiDialog; respond: (value: string | boolean | null) => Promise<void>; error?: boolean }) {
  const t = useT();
  const coarse = useCoarsePointer();
  const [index, setIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const options = prompt.kind === 'confirm' ? [t('fleet.pi_dialog_yes'), t('fleet.pi_dialog_no')] : prompt.options ?? [];
  useEffect(() => { root.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    root.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [index]);
  function commit(value: string | boolean | null) {
    if (pending.current) return;
    pending.current = true;
    setWaiting(true);
    void respond(value).catch(() => {
      pending.current = false;
      setWaiting(false);
    });
  }
  return <div ref={root} role="group" aria-label={prompt.title} tabIndex={0} className={styles.panel} onKeyDown={event => {
    if (waiting || event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); commit(null); }
    if (event.target !== root.current || !options.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); setIndex(current => Math.max(0, Math.min(options.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))); }
    if (event.key === 'Enter') { event.preventDefault(); commit(prompt.kind === 'confirm' ? index === 0 : options[index]); }
  }}>
    <div>{prompt.title}</div>
    {(prompt.description || prompt.message) && <p>{prompt.description || prompt.message}</p>}
    {options.length > 0 && <div role="listbox" aria-label={prompt.title}>{options.map((option, i) =>
      <div key={`${i}:${option}`} role="option" aria-selected={i === index} aria-disabled={waiting || undefined}
        onMouseEnter={() => { if (!waiting) setIndex(i); }}
        onClick={() => commit(prompt.kind === 'confirm' ? i === 0 : option)}>{i === index ? '❯ ' : '  '}{option}</div>)}</div>}
    {(prompt.kind === 'input' || prompt.kind === 'editor') && <p>{t('fleet.pi_dialog_use_tui')}</p>}
    {coarse && <div className={styles.touchControls} data-touch-controls>
      <div className={styles.touchStrip}>
        <button type="button" className={`${styles.touchKey} ${styles.touchKeyFull}`} disabled={waiting} onClick={() => commit(null)}>{t('common.cancel')}</button>
      </div>
    </div>}
    {waiting && <span role="status" className={styles.waiting}>{t('common.waiting')}</span>}
    {error && <span role="alert">{t('fleet.pi_dialog_failed')}</span>}
  </div>;
}
