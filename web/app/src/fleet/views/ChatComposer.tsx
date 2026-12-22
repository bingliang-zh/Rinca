import SendIcon from '@mui/icons-material/Send';
import controlStyles from '../styles/theme.module.css';
import { useT, useLang } from '../../i18n/i18n';
import styles from '../styles/chatRich.module.css';
import tuiStyles from '../styles/chatTui.module.css';
import voiceStyles from '../styles/voice.module.css';
import useCoarsePointer from '../useCoarsePointer';
import useVoiceInput from './useVoiceInput';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AgentCommand } from '../../harness/api';
import { useDraft, type DraftStore } from './draftStore';

type ComposerProps = {
  /** The typed draft lives in an external store: the keystroke re-renders
      this composer only, never the transcript rendered as its children. */
  draft: DraftStore;
  send: (text: string) => void;
  interrupt?: () => void;
  disabled?: boolean;
  /** Reconnecting: the draft stays typed but nothing may leave the pane. */
  sendBlocked?: boolean;
  /** Why sending waits; shown on the blocked send button. */
  blockedLabel?: string;
  busy?: boolean;
  waiting?: boolean;
  hasMessages?: boolean;
  terminal?: boolean;
  commands?: AgentCommand[];
  actions?: ReactNode;
  statusBar?: ReactNode;
  children?: ReactNode;
};

export default function ChatComposer({ draft, send, interrupt, busy, waiting = false, disabled = false, sendBlocked = false, blockedLabel = '', hasMessages = true, terminal = false, commands = [], actions, statusBar, children }: ComposerProps) {
  const t = useT(), { lang } = useLang();
  const input = useDraft(draft);
  const coarse = useCoarsePointer();
  const voiceEnabled = !disabled && !waiting;
  const desktopVoice = !coarse && voiceEnabled;
  const editor = useRef<HTMLTextAreaElement>(null);
  const voice = useVoiceInput({
    enabled: voiceEnabled,
    mode: coarse ? 'touch' : 'desktop',
    lang: lang === 'zh' ? 'zh-CN' : 'en-US',
    onTap: () => editor.current?.focus(),
    // Touch release commits the draft without focusing under the overlay.
    // The next tap owns keyboard focus; the desktop Stop button handles its own.
    onConfirm: said => draft.set(draft.get() ? `${draft.get()} ${said}` : said),
  });
  const desktopRecording = desktopVoice && voice.phase === 'listening';
  const dictationButtonLabel = t(desktopRecording ? 'fleet.voice_stop' : 'fleet.voice_start');
  const id = useId(), palette = useRef<HTMLDivElement | null>(null);
  const returnFocus = useRef(false);
  const hasActions = Boolean(actions);
  const [index, setIndex] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  // Completion is for command names only: once an argument starts, upstream owns it.
  const token = input.startsWith('/') && !/\s/.test(input) ? input.split(' ')[0] : null;
  const items = token && !dismissed && !waiting && !disabled && !sendBlocked && !hasActions
    ? commands.filter(c => `/${c.name}`.startsWith(token)) : [];
  const selected = Math.min(index, items.length - 1);
  const unavailable = (c: AgentCommand) => c.status !== 'unsupported'
    && (c.availability === 'hasMessages' ? !hasMessages : c.availability === 'idle' && busy);
  const reason = (c: AgentCommand) => c.availability === 'hasMessages' ? 'Requires at least one message' : 'Requires an idle session';
  // Enter and click both complete the draft to the chosen command before the
  // turn goes out: upstream clears a draft that matches the sent text, so a
  // partial input (e.g. "/m" completing to "/model") must not stay behind.
  const complete = (name: string) => {
    const text = `/${name}`;
    if (input.trim() !== text) draft.set(text);
    send(text);
  };
  // The desktop send button reuses the exact Enter path so both controls
  // complete a highlighted command or dispatch the plain draft identically.
  const submit = () => {
    if (disabled || sendBlocked || waiting || desktopRecording) return;
    if (!items.length || !unavailable(items[selected])) {
      if (items.length) complete(items[selected].name);
      else send(input.trim());
    }
  };
  useEffect(() => {
    const list = palette.current, option = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !option) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [input, selected]);
  useEffect(() => {
    if (hasActions || !returnFocus.current) return;
    returnFocus.current = false;
    if (document.activeElement === document.body) editor.current?.focus({ preventScroll: true });
  }, [hasActions]);
  return <>
    <div data-chat-history-region className={styles.chatHistoryRegion}>
      {children}
      {!!items.length && <div className={styles.palette} id={id} ref={palette} role="listbox" aria-label={t('fleet.commands')}>
        {items.map((c, i) => <div key={c.name} id={`${id}-${i}`} role="option" aria-selected={i === selected}
          className={styles.cmd} aria-disabled={unavailable(c) || undefined}
          data-tip={unavailable(c) ? reason(c) : undefined}
          onMouseDown={e => e.preventDefault()} onClick={() => {
            if (unavailable(c)) return;
            complete(c.name);
          }}>
          <code>/{c.name}</code><span>{c.description}{c.status === 'unsupported' ? ` · ${t('fleet.pi_command_unsupported_short')}` : ''}</span>
        </div>)}
      </div>}
    </div>
    {hasActions && <div data-chat-actions className={styles.chatActions} onFocusCapture={() => { returnFocus.current = true; }}>
      {actions}
    </div>}
    {statusBar}
    <div data-chat-composer {...(coarse ? voice.handlers : {})} className={[styles.composer, terminal && tuiStyles.composer, desktopVoice && voiceStyles.desktopComposer].filter(Boolean).join(' ')}>
      {terminal && <span className={tuiStyles.prompt} aria-hidden="true">{busy ? '⋯' : '❯'}</span>}
      <textarea ref={editor} aria-label={t('fleet.message')} placeholder={waiting ? undefined
        : terminal ? t(coarse ? 'fleet.message_placeholder_touch' : 'fleet.message_placeholder')
          : t(coarse ? 'fleet.ask_the_agent_for_commands_touch' : 'fleet.ask_the_agent_for_commands')}
        value={input} disabled={disabled} aria-controls={items.length ? id : undefined} aria-expanded={!!items.length}
        readOnly={waiting || desktopRecording} tabIndex={desktopRecording ? -1 : undefined}
        aria-autocomplete="list" aria-activedescendant={items.length ? `${id}-${selected}` : undefined}
        onChange={e => {
          if (!waiting) { draft.set(e.target.value); setIndex(0); setDismissed(false); }
        }} onKeyDown={e => {
          if (disabled || desktopRecording || e.nativeEvent.isComposing) return;
          if (e.key === 'Escape' && e.repeat) return;
          if (e.key === 'Escape' && !items.length && interrupt) {
            e.preventDefault(); e.stopPropagation();
            interrupt(); return;
          }
          if (waiting) return;
          if (items.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
            e.preventDefault(); setIndex((selected + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length); return;
          }
          if (e.key === 'Escape' && items.length) {
            e.preventDefault(); setDismissed(true); return;
          }
          if (e.key === 'Tab' && items.length && !unavailable(items[selected])) {
            e.preventDefault();
            draft.set(`/${items[selected].name}${items[selected].argumentHint ? ' ' : ''}`);
            setIndex(0); return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !disabled) {
            e.preventDefault();
            if (sendBlocked) return;
            submit();
          }
          if (e.key === 'Escape') draft.set('');
        }} className={controlStyles.controlField}/>
      {desktopVoice && <button type="button" className={`${controlStyles.controlButton} ${voiceStyles.dictationButton}`}
        data-tooltip={dictationButtonLabel} aria-label={dictationButtonLabel} onClick={() => {
          if (!desktopRecording) { voice.startDesktop(); return; }
          voice.stopDesktop();
          editor.current?.focus({ preventScroll: true });
        }}>
        {desktopRecording ? <svg aria-hidden="true" viewBox="0 0 16 16"><rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" /></svg> : <Microphone />}
      </button>}
      {desktopVoice && !desktopRecording && <button type="button" className={`${controlStyles.controlButton} ${voiceStyles.dictationButton} ${voiceStyles.sendButton}`}
        data-tooltip={sendBlocked && blockedLabel ? blockedLabel : t('common.send')}
        aria-label={t('common.send')} aria-disabled={sendBlocked || undefined} data-send-blocked={sendBlocked || undefined}
        onClick={submit}>
        <SendIcon />
      </button>}
      {waiting && <span role="status" className={styles.composerWaiting}>{t('common.waiting')}</span>}
      {voiceEnabled && voice.phase !== 'idle' && (coarse || desktopRecording) && <div
        className={`${voiceStyles.overlay}${desktopRecording ? ` ${voiceStyles.desktopOverlay}` : ''}`} data-voice-state={voice.phase}>
        <span className={voiceStyles.mic} aria-hidden="true">
          <Microphone />
          <span className={voiceStyles.ring} /><span className={voiceStyles.ring} />
        </span>
        <span className={voiceStyles.body} role="status">
          <span className={voiceStyles.transcript}>{voice.transcript || t('fleet.voice_listening')}</span>
          <span className={voiceStyles.gestureHint}>{t(desktopRecording ? 'fleet.voice_stop_hint'
            : voice.phase === 'cancelled' ? 'fleet.voice_cancel' : 'fleet.voice_release')}</span>
        </span>
      </div>}
      {voice.hint && <div className={voiceStyles.hintToast} data-tone={voice.hint.tone} role={voice.hint.tone === 'error' ? 'alert' : 'status'}>{t(voice.hint.key)}</div>}
    </div>
  </>;
}

function Microphone() {
  return <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
    <rect x="6" y="1.5" width="4" height="8" rx="2" fill="currentColor" stroke="none" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" />
  </svg>;
}
