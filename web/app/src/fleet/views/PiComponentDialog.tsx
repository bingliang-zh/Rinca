import { useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/i18n';
import type { PiComponent } from '../../harness/api';
import useCoarsePointer from '../useCoarsePointer';
import styles from '../styles/piLocalDialog.module.css';

export default function PiComponentDialog({ prompt, respond, error }: {
  prompt: PiComponent;
  respond: (value: string | null) => Promise<void>;
  error: boolean;
}) {
  const t = useT();
  const coarse = useCoarsePointer();
  const root = useRef<HTMLDivElement>(null);
  const request = useRef<{ id: string; acknowledged: boolean } | null>(null);
  const currentPrompt = useRef(prompt);
  currentPrompt.current = prompt;
  const sendNext = useRef<(action: string | null) => void>(() => {});
  const navigation = useRef<Array<string | null>>([]);
  const [pending, setPending] = useState<{ id: string; navigation: boolean; acknowledged: boolean } | null>(null);
  const [index, setIndex] = useState(0);
  const [query, setQuery] = useState(prompt.search?.query ?? '');
  const [textDraft, setTextDraft] = useState('');
  const [inputOpen, setInputOpen] = useState(false);
  const options = prompt.options;
  const search = prompt.search;
  const selected = Math.min(index, Math.max(0, (options?.length ?? 1) - 1));
  const busy = !!pending && (pending.id === prompt.id || !pending.acknowledged);
  const touchKeypad = coarse && !options && !prompt.auth;
  useEffect(() => { root.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    root.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  useEffect(() => {
    if (search) setQuery(search.query);
  }, [search?.query]);

  function drain() {
    if (request.current?.acknowledged && request.current.id !== currentPrompt.current.id && navigation.current.length) {
      sendNext.current(navigation.current.shift() ?? null);
    }
  }
  useEffect(() => { drain(); }, [prompt.id]);

  function commit(action: string | null) {
    if (request.current?.id === prompt.id || (request.current && !request.current.acknowledged)) return;
    const id = prompt.id;
    request.current = { id, acknowledged: false };
    setPending({ id, acknowledged: false, navigation: !!search && (action === 'key:ArrowUp' || action === 'key:ArrowDown') });
    void respond(action).then(() => {
      if (request.current?.id === id) {
        request.current.acknowledged = true;
        setPending(current => current?.id === id ? { ...current, acknowledged: true } : current);
        drain();
      }
    }).catch(() => {
      if (request.current?.id === id) {
        request.current = null;
        navigation.current = [];
        setPending(null);
      }
    });
  }
  sendNext.current = commit;
  function sendTouchKey(key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Enter' | 'Tab' | 'Backspace' | 'Escape') {
    const action = key === 'Escape' ? null : key === 'Enter' && search && query !== search.query ? `query:${query}` : `key:${key}`;
    if (busy) {
      if (pending?.navigation && search && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(key) && navigation.current.length < 100) {
        navigation.current.push(action);
      }
      return;
    }
    commit(action);
  }
  function submitTouchInput() {
    if (busy) return;
    if (search) {
      commit(`query:${query}`);
      return;
    }
    if (!textDraft) return;
    const value = textDraft;
    setTextDraft('');
    commit(`text:${value}`);
  }
  const title = prompt.auth ? t('fleet.pi_component_auth') : search ? t('fleet.choose_model') : prompt.title;
  const searchLine = search && query !== search.query ? prompt.lines?.findIndex(line => /^\s*>(?:\s|$)/.test(line)) : -1;
  const lines = prompt.lines?.map((line, index) => index === searchLine ? line.replace(/^(\s*>).*$/, '$1 ') + query : line);
  return <div ref={root} role="group" aria-label={title} tabIndex={0} className={styles.panel}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (busy) {
        if (pending?.navigation && search && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key) && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault();
          const action = event.key === 'Escape' ? null : event.key === 'Enter' && query !== search.query ? `query:${query}` : `key:${event.key}`;
          if (navigation.current.length < 100) navigation.current.push(action);
        }
        if (prompt.search && event.ctrlKey && event.key.toLowerCase() === 's') event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        commit(null);
        return;
      }
      if ((event.target !== root.current && !(event.target instanceof HTMLPreElement)) || event.metaKey || event.altKey) return;
      if (search && !event.ctrlKey) {
        if (event.key === 'Enter' && query !== search.query) {
          event.preventDefault();
          commit(`query:${query}`);
          return;
        }
        if (event.key.length === 1 || event.key === 'Backspace') {
          event.preventDefault();
          const key = event.key;
          setQuery(current => key === 'Backspace' ? Array.from(current).slice(0, -1).join('') : (current + key).slice(0, 512));
          return;
        }
      }
      if (options) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setIndex(Math.max(0, Math.min(options.length - 1, selected + (event.key === 'ArrowDown' ? 1 : -1))));
        }
        if (event.key === 'Enter' && options.length) { event.preventDefault(); commit(`choice:${selected}`); }
      } else if (!prompt.auth && event.ctrlKey && /^[a-z]$/i.test(event.key)) {
        event.preventDefault();
        commit(`key:Ctrl:${event.key.toLowerCase()}`);
      } else if (!prompt.auth && !event.ctrlKey && (/^[ -~]$|^F(?:[1-9]|1[0-2])$/.test(event.key) ||
        ['Enter', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Delete'].includes(event.key))) {
        event.preventDefault();
        commit(`key:${event.key}`);
      }
    }}>
    {options && <div role="listbox" aria-label={title}>{options.map((option, i) =>
      <div key={i} role="option" aria-selected={i === selected} aria-disabled={busy || undefined} onClick={() => commit(`choice:${i}`)}>{option}</div>
    )}</div>}
    {lines?.length ? <pre className={styles.componentText} tabIndex={-1}>{lines.join('\n')}</pre> : null}
    {prompt.url && /^https?:\/\//i.test(prompt.url) && <a href={busy ? undefined : prompt.url} aria-disabled={busy || undefined} target="_blank" rel="noopener noreferrer">{t('fleet.pi_component_open_auth')}</a>}
    {prompt.auth && prompt.secret && <p>{t('fleet.pi_dialog_use_tui')}</p>}
    {prompt.search?.canChangeScope && <button type="button" disabled={busy} onClick={() => {
      root.current?.focus({ preventScroll: true });
      commit('key:Tab');
    }}>{t('fleet.pi_switch_model_scope')}</button>}
    {coarse && options && <div className={styles.touchControls} data-touch-controls>
      <div className={styles.touchStrip}>
        <button type="button" className={`${styles.touchKey} ${styles.touchKeyFull}`} disabled={busy} onClick={() => commit(null)}>{t('common.cancel')}</button>
      </div>
    </div>}
    {touchKeypad && <div className={styles.touchControls} data-touch-controls>
      {inputOpen && <div className={styles.touchInputRow}>
        <input
          type="text"
          className={styles.touchInput}
          aria-label={t(search ? 'fleet.pi_touch_filter_placeholder' : 'fleet.pi_touch_input_placeholder')}
          placeholder={t(search ? 'fleet.pi_touch_filter_placeholder' : 'fleet.pi_touch_input_placeholder')}
          value={search ? query : textDraft}
          onChange={event => {
            if (search) setQuery(event.target.value.slice(0, 512));
            else setTextDraft(event.target.value);
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.key !== 'Enter') return;
            event.preventDefault();
            event.stopPropagation();
            submitTouchInput();
          }}
        />
        <button type="button" className={`${styles.touchKey} ${styles.touchInputSubmit}`} disabled={busy || (!search && !textDraft)} onClick={submitTouchInput}>
          {t(search ? 'fleet.pi_touch_apply' : 'common.send')}
        </button>
      </div>}
      <div className={styles.touchStrip}>
        <button type="button" className={`${styles.touchKey} ${styles.touchKeyPrimary}`} disabled={busy && !pending?.navigation} onClick={() => sendTouchKey('Enter')}>{t('fleet.pi_touch_confirm')}</button>
        <button type="button" className={styles.touchKey} aria-label={t('fleet.pi_touch_up')} disabled={busy && !pending?.navigation} onClick={() => sendTouchKey('ArrowUp')}>↑</button>
        <button type="button" className={styles.touchKey} aria-label={t('fleet.pi_touch_down')} disabled={busy && !pending?.navigation} onClick={() => sendTouchKey('ArrowDown')}>↓</button>
        <button type="button" className={styles.touchKey} disabled={busy && !pending?.navigation} onClick={() => sendTouchKey('Escape')}>{t('common.cancel')}</button>
        <button type="button" className={`${styles.touchKey} ${inputOpen ? styles.touchKeyActive : ''}`} aria-expanded={inputOpen} onClick={() => setInputOpen(open => !open)}>{t('fleet.pi_touch_keyboard')}</button>
        <button type="button" className={styles.touchKey} disabled={busy} onClick={() => sendTouchKey('Tab')}>Tab</button>
        <button type="button" className={styles.touchKey} aria-label={t('fleet.pi_touch_left')} disabled={busy} onClick={() => sendTouchKey('ArrowLeft')}>←</button>
        <button type="button" className={styles.touchKey} aria-label={t('fleet.pi_touch_right')} disabled={busy} onClick={() => sendTouchKey('ArrowRight')}>→</button>
        <button type="button" className={styles.touchKey} disabled={busy} onClick={() => sendTouchKey('Backspace')}>{t('fleet.pi_touch_backspace')}</button>
      </div>
    </div>}
    {busy && !pending?.navigation && <span role="status" className={styles.waiting}>{t('common.waiting')}</span>}
    {error && <span role="alert">{t('fleet.pi_dialog_failed')}</span>}
  </div>;
}
