import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../i18n/i18n';
import styles from '../styles/chatTui.module.css';
import type { AgentCommand, AgentDetail, AgentState, CommandAction, CommandMessage, PiDialog, PiComponent } from '../../harness/api';
import { agentApi } from '../../harness/api';
import { useConfig } from '../../config';
import { piCapable, piThinkingChoice } from '../../harness/piThinking';
import type { PanePrepare, PaneView } from '../types';
import { isChat } from '../data';
import { authToken, runtimeId, runtimeRequestId } from '../api';
import { fleetOutcomeUnknown } from '../realtime';
import FleetStatusOverlay, { FleetConnectionLost } from '../FleetStatusOverlay';
import useSharedSession from './useSharedSession';
import useCoarsePointer from '../useCoarsePointer';
import { useSessions } from '../sessions';
import CommandMenu from './CommandMenu';
import ChatRichView from './ChatRich';
import ChatTUIView from './ChatTUI';
import PiLocalDialog from './PiLocalDialog';
import PiComponentDialog from './PiComponentDialog';
import { createDraftStore } from './draftStore';

const PiTerminal = lazy(() => import('./PiTerminal'));

/* One pane, one real session.

   The snapshot a pane shows is shared per session rather than owned by it, so
   two panes on one session read one copy over one change stream. A pane
   without a session yet is a draft; the first message creates the session and
   the pane adopts its id, so the tree persists a real identity rather than a
   placeholder.

   The model and thinking pickers stay on the Agent page. A pane sends without
   a selection, which is what the runtime treats as "whatever the session
   already uses". */
type ChatPaneProps = {
  paneId: string;
  session: string | null;
  runtime?: string | null;
  mode: PaneView;
  disabled?: boolean;
  preparing?: PanePrepare;
  adopt: (paneId: string, session: string, runtime?: string) => void;
  onClose?: () => void;
};


export default function ChatPane({ paneId, session, runtime, mode, disabled = false, preparing, adopt, onClose }: ChatPaneProps) {
  const t = useT();
  const connectionLost = useContext(FleetConnectionLost);
  const [dialogError, setDialogError] = useState(false);
  const [tuiDialogError, setTuiDialogError] = useState(false);
  // Spec 65: on a coarse pointer (no hardware arrow keys) a TUI pane routes
  // Pi's select dialogs to the browser instead of the terminal, and answers
  // them from a touchable overlay.
  const touch = useCoarsePointer();
  const piRequest = useRef<object | null>(null);
  const sending = useRef(false);
  const [submitError, setSubmitError] = useState<'unknown' | 'not_sent' | null>(null);
  const [waitingForPi, setWaitingForPi] = useState(false);
  useEffect(() => {
    setWaitingForPi(false);
    return () => { piRequest.current = null; };
  }, [runtime, session]);
  // A draft session is created on the runtime this pane would address, so the
  // adopted identity binds that same device into the tree.
  const onCreated = useCallback((id: string) => adopt(paneId, id, runtime || runtimeId() || undefined), [adopt, paneId, runtime]);
  // The typed draft lives outside React state so a keystroke re-renders the
  // composer alone; the pane only writes it (clear on send, reset on loss).
  const [draft] = useState(createDraftStore);
  const [fallbackCommands, setFallbackCommands] = useState<AgentCommand[]>([]);
  const [forkOptions, setForkOptions] = useState<CommandMessage[]>([]);
  const [treeOptions, setTreeOptions] = useState<CommandMessage[]>([]);
  const [resumeOptions, setResumeOptions] = useState<AgentState[]>([]);
  const [picker, setPicker] = useState<'model' | 'thinking' | null>(null);
  const closeMenu = () => { setPicker(null); setForkOptions([]); setTreeOptions([]); setResumeOptions([]); };
  const commandAction = useCallback((action: CommandAction) => {
    if (action.kind === 'close') onClose?.();
    if (action.kind === 'fork') setForkOptions(action.messages);
    if (action.kind === 'tree') setTreeOptions(action.messages);
    if (action.kind === 'resume') setResumeOptions(action.sessions);
    if (action.kind === 'picker') setPicker(action.command);
  }, [onClose]);
  const { updateSession } = useSessions();
  const onDetail = useCallback((detail?: AgentDetail) => {
    const state = detail?.state;
    if (state?.id) updateSession(state.id, state, runtime || runtimeId() || 'legacy-default');
  }, [updateSession, runtime]);
  // One session stream per pane location, owned here at the common parent of
  // both renderers. The header billboard and both dialog surfaces read the same
  // shared snapshot, so a Pi rename, model or status change reaches them
  // whether it came from the composer, the session list or the terminal. Only
  // the terminal's own byte stream is mode-specific (PiTerminal owns it). A
  // pane switched to a non-chat view keeps its draft hidden, so it releases
  // the stream until a chat view shows it again.
  const { detail, error, missing, notice, pending, connection, connectionCode, outcomeUnknown, notForwarded, send, executeCommand, loadOlder, markUnknown } = useSharedSession(isChat(mode) ? session : null, onCreated, commandAction, onDetail, runtime);
  const unavailable = !!session && connection !== undefined && connection !== 'live';
  const commands = useMemo<AgentCommand[]>(() => detail?.pi ? detail.pi.commands.map(command => ({ ...command, description: command.description ?? '', status: command.status ?? 'ready' })) : fallbackCommands, [detail?.pi, fallbackCommands]);
  useEffect(() => { if (detail?.state?.id) onDetail(detail); }, [detail, onDetail]);
  const tuiPrompt = touch && mode === 'tui' && !unavailable ? detail?.pi?.ui?.prompt ?? null : null;
  useEffect(() => { if (session && detail?.state.id && detail.state.id !== session) onCreated(detail.state.id); }, [session, detail?.state.id, onCreated]);
  const token = authToken();
  // Browser-rendered dialogs: Rich always takes them; TUI takes them only for
  // a coarse pointer (spec 65) — a fine-pointer terminal keeps arrow-key
  // selectors of its own, and enabling the browser UI would silence those.
  useEffect(() => {
    if (!session || !detail?.pi || unavailable) return;
    if (mode !== 'rich' && !(mode === 'tui' && touch)) return;
    void agentApi(authToken(), runtimeRequestId(runtime || runtimeId() || 'legacy-default'), true).enableUi(session).catch(() => {});
  }, [session, runtime, mode, touch, !!detail?.pi, unavailable]);
  const dialog = mode === 'rich' && !unavailable ? detail?.pi?.ui?.prompt : null;
  const respondDialog = (prompt: PiDialog | PiComponent | null | undefined, setError: (value: boolean) => void) => async (value: string | boolean | null) => {
    if (!prompt || !session) return;
    setError(false);
    try {
      await agentApi(authToken(), runtimeRequestId(runtime || runtimeId() || 'legacy-default'), true).respondUi(session, prompt.id, value);
    } catch (cause) {
      if (fleetOutcomeUnknown(cause)) markUnknown?.();
      else setError(true);
      throw Error('Dialog response unavailable');
    }
  };
  const replyToDialog = respondDialog(dialog, setDialogError);
  const replyToTuiDialog = respondDialog(tuiPrompt, setTuiDialogError);
  const config = useConfig(token);
  const piModels = config?.chat.models.filter(piCapable) ?? [];

  const current = detail?.state.selection?.modelKey;
  const thinkingOptions = piThinkingChoice(piModels.find(model => model.key === current)).options;
  useEffect(() => {
    if (!session || !detail || detail.pi) { setFallbackCommands([]); return; }
    let live = true;
    agentApi(authToken(), runtimeRequestId(runtime || runtimeId() || 'legacy-default')).commands(session)
      .then(result => { if (live) setFallbackCommands(result.commands); })
      .catch(() => { if (live) setFallbackCommands([]); });
    return () => { live = false; };
  }, [session, runtime, !!detail, !!detail?.pi]);
  // A pane that lost its session is a fresh draft, so it carries no text typed
  // for the session it used to show.
  useEffect(() => { if (!session) draft.set(''); }, [session, draft]);
  // A mode switch hides one renderer and shows the other, but the browser keeps
  // focus where it was — usually the pane-chrome button that performed the
  // switch, or a terminal that no longer exists — so what the user types next
  // is swallowed. The renderer now visible owns the keyboard. The composer can
  // still be disabled until its session snapshot lands, so the claim stays
  // pending until the input is usable and is dropped when the native terminal
  // takes the keyboard itself.
  const area = useRef<HTMLDivElement | null>(null);
  const keyboardClaim = useRef(false);
  const previousMode = useRef(mode);
  useLayoutEffect(() => {
    if (previousMode.current !== mode) {
      previousMode.current = mode;
      keyboardClaim.current = true;
    }
    if (!keyboardClaim.current) return;
    const visible = area.current?.querySelector('[data-chat-renderer]:not([hidden])');
    if (visible?.querySelector('[data-pi-terminal]')) { keyboardClaim.current = false; return; }
    const editor = visible?.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea:not(:disabled)');
    if (!editor) return;
    keyboardClaim.current = false;
    editor.focus({ preventScroll: true });
  }, [mode, session, disabled, unavailable, !!dialog]);
  const busy = pending > 0;
  const waiting = waitingForPi || (!!detail?.pi && busy);

  function runPiRequest(request: (isCurrent: () => boolean) => Promise<unknown>) {
    if (piRequest.current) return;
    const ticket = {};
    piRequest.current = ticket;
    setDialogError(false);
    setWaitingForPi(true);
    const isCurrent = () => piRequest.current === ticket;
    void request(isCurrent).catch(() => {
      if (isCurrent()) setDialogError(true);
    }).finally(() => {
      if (isCurrent()) {
        piRequest.current = null;
        setWaitingForPi(false);
      }
    });
  }

  const submit = (text: string) => {
    if (busy || disabled || unavailable || dialog || piRequest.current || sending.current) return;
    const body = text.trim();
    if (!body) return;
    setSubmitError(null);
    if (detail?.pi && session && body.startsWith('/')) {
      runPiRequest(async isCurrent => {
        await agentApi(authToken(), runtimeRequestId(runtime || runtimeId() || 'legacy-default'), true).enableUi(session);
        // Only a confirmed send clears the draft; an unknown outcome keeps the
        // text so the user can check the session and retry it themselves.
        if (isCurrent() && await send(body) === true) draft.clearIf(text);
      });
      return;
    }
    if (!detail?.pi && body.startsWith('/') && commands.some(command => `/${command.name}` === body.split(' ')[0])) {
      draft.set('');
      void executeCommand(body);
      return;
    }
    sending.current = true;
    void Promise.resolve(send(body)).then(sent => {
      // An unknown outcome keeps the draft (spec 62): the message may or may
      // not have reached Pi, and silently clearing it swallows what was typed.
      if (sent === true) draft.clearIf(text);
    }).catch(cause => setSubmitError(fleetOutcomeUnknown(cause) ? 'unknown' : 'not_sent'))
      .finally(() => { sending.current = false; });
  };

  const streaming = detail?.state.status === 'working';
  const interrupt = mode === 'rich' && session && detail?.pi && streaming && !disabled && !unavailable && !dialog
    ? () => {
      setSubmitError(null);
      void agentApi(token, runtimeRequestId(runtime || runtimeId() || 'legacy-default'), true).abortSession(session)
        .catch(cause => setSubmitError(fleetOutcomeUnknown(cause) ? 'unknown' : 'not_sent'));
    }
    : undefined;
  const statusLabel = missing ? t('fleet.session_missing')
    : connectionCode === 'device_unavailable' ? t('fleet.device_reconnecting')
      : t(!connectionCode && error ? 'fleet.session_restore_failed'
        : connection === 'disconnected' ? 'fleet.session_reconnecting' : 'fleet.session_restoring');
  const props = {
    session, runtime, draft, send: submit,
    busy: busy || (disabled && !preparing?.error),
    waiting,
    // A reconnecting chat stream no longer disables the composer: rich chat
    // keeps the field writable and holds only the send (sendBlocked below);
    // a TUI pane keeps gating input, since its keyboard belongs to the PTY.
    disabled: disabled || (mode !== 'rich' && unavailable) || !!dialog,
    sendBlocked: mode === 'rich' && unavailable,
    blockedLabel: statusLabel,
    error: preparing?.error ?? (outcomeUnknown || submitError === 'unknown' ? t('fleet.operation_outcome_unknown')
      : notForwarded || submitError === 'not_sent' ? t('fleet.operation_not_sent') : unavailable ? '' : missing ? t('fleet.session_missing') : error),
    notice, messages: detail?.messages ?? [], queued: detail?.queued, hasMessages: !!detail?.messages.length, commands, hasOlder: !!detail?.before, loadOlder, pi: detail?.pi,
    status: detail?.status, context: detail?.context, selection: detail?.state.selection, streaming,
    // The reconnect notice covers the transcript alone, so the composer and
    // its dictation control stay reachable while the stream is down.
    overlay: mode === 'rich' && unavailable && !connectionLost ? <FleetStatusOverlay label={statusLabel} /> : null,
  };
  const menu = picker === 'model' ? { label: t('fleet.choose_model'), items: [
    ...piModels.map(model => ({ id: model.key, title: model.label, description: model.key,
      onSelect: () => { setPicker(null); void executeCommand(`/model ${model.key}`); } })) ] }
    : picker === 'thinking' ? { label: t('fleet.choose_thinking'), items: [
      ...thinkingOptions.map(level => ({ id: level, title: level, description: 'thinking',
        onSelect: () => { setPicker(null); void executeCommand(`/thinking ${level}`); } })) ] }
    : forkOptions.length ? { label: t('fleet.choose_fork'), items: [
      ...forkOptions.map(message => ({ id: message.entryId, title: '/fork', description: message.text,
        onSelect: () => { setForkOptions([]); void executeCommand(`/fork ${message.entryId}`); } })) ] }
    : treeOptions.length ? { label: t('fleet.choose_tree'), items: [
      ...treeOptions.map(message => ({ id: message.entryId, title: '/tree', description: message.text,
        onSelect: () => { setTreeOptions([]); void executeCommand(`/tree ${message.entryId}`); } })) ] }
    : resumeOptions.length ? { label: t('fleet.choose_resume'), items: [
      ...resumeOptions.map(resumed => ({ id: resumed.id, title: '/resume', description: resumed.title,
        onSelect: () => { setResumeOptions([]); void executeCommand(`/resume ${resumed.id}`); } })) ] }
    : null;
  const actions = dialog?.kind === 'component'
    ? <PiComponentDialog key={dialog.componentId} prompt={dialog} respond={replyToDialog} error={dialogError} />
    : dialog
      ? <PiLocalDialog key={dialog.id} prompt={dialog} respond={replyToDialog} error={dialogError} />
      : mode === 'rich' && menu
        ? <CommandMenu {...menu} cancelLabel={t('common.cancel')} onClose={closeMenu} />
        : null;
  return <div data-chat-area ref={area} className={styles.chatArea} onKeyDownCapture={event => {
    if (mode !== 'rich' || dialog || !menu || event.nativeEvent.isComposing || event.key !== 'Escape') return;
    event.stopPropagation();
    closeMenu();
  }}>
    {mode === 'rich' && dialogError && !dialog && <div role="alert">{t('fleet.pi_dialog_failed')}</div>}
    <div data-chat-renderer className={styles.chatRenderer} hidden={mode !== 'rich'}><ChatRichView {...props} disabled={props.disabled || mode !== 'rich'} actions={actions} interrupt={interrupt} /></div>
    <div data-chat-renderer className={styles.chatRenderer} hidden={mode !== 'tui'}>
      {mode === 'tui' && (session
        ? <Suspense fallback={connectionLost ? null : <FleetStatusOverlay label={t('fleet.pi_terminal_connecting')} />}>
          <PiTerminal session={session} runtime={runtime} />
        </Suspense>
        : <ChatTUIView {...props} disabled={props.disabled || mode !== 'tui'} />)}
      {mode === 'tui' && tuiPrompt && <div className={styles.dialogLayer} data-touch-dialog>
        {'componentId' in tuiPrompt
          ? <PiComponentDialog key={tuiPrompt.componentId} prompt={tuiPrompt} respond={replyToTuiDialog} error={tuiDialogError} />
          : <PiLocalDialog key={tuiPrompt.id} prompt={tuiPrompt} respond={replyToTuiDialog} error={tuiDialogError} />}
      </div>}
    </div>
    {mode === 'tui' && unavailable && !connectionLost && <FleetStatusOverlay label={statusLabel} />}
  </div>;
}
