import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  PageBody,
  Button,
  SquareTabs,
  usePageLoading,
} from '@hub/shared';
import { useT } from './i18n/i18n';
import { agentApi, readFileBase64, type AgentDetail, type AgentSettings, type AgentState } from './harness/api';
import { AgentChat, type AgentDraft, type DraftFile } from './harness/AgentChat';
import { AgentSessions } from './harness/AgentSessions';
import { AgentSettingsForm } from './harness/AgentSettings';
import { useChat } from './contexts/ChatContext';
import { resolveAgentSelection } from './harness/agentSelection';
import { piCapable, piThinkingChoice } from './harness/piThinking';
import { clampReasoningEffort } from './chat/reasoningOptions';
import { useConfig } from './config';
import type { ModelControlOption } from './chat/ModelReasoningControls';
import agentStyles from './harness/agent.module.css';
import chatStyles from './Chat.module.css';

type Tab = 'session' | 'history' | 'settings';
const EMPTY_DRAFT: AgentDraft = { text: '', files: [] };
/** Bounds snapshot reads while a session streams many changes. */
const SESSION_REFRESH_COALESCE_MS = 250;
/** Fallback cadence for sessions the user is not currently watching. */
const SESSION_LIST_POLL_MS = 30_000;

export function AgentPage({ token }: { token: string }) {
  const t = useT();
  const { session, reasoningEffort, displayMode, setDisplayMode, setModel, setReasoningEffort } = useChat();
  const cfg = useConfig(token);
  const chatModels = cfg?.chat.models ?? [];
  // The runtime speaks the same catalog as Chat; it can only drive a model on
  // a native endpoint, so the rest are not offered here.
  const agentModels = useMemo(() => chatModels.filter(piCapable), [chatModels]);
  const api = useMemo(() => agentApi(token), [token]);
  const { setLoading } = usePageLoading();
  const location = useLocation();
  const navigate = useNavigate();
  // The tab lives in the URL so history and reloads keep it.
  const tab: Tab = location.pathname.endsWith('/history') ? 'history'
    : location.pathname.endsWith('/settings') ? 'settings' : 'session';
  const [settings, setSettings] = useState<AgentSettings>();
  const [sessions, setSessions] = useState<AgentState[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentDetail>();
  const [drafts, setDrafts] = useState<Record<string, AgentDraft>>({});
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [pending, setPending] = useState(0);
  const busy = pending > 0;
  const currentId = useRef(activeId); currentId.current = activeId;
  const revision = useRef(0);
  const observedRevision = useRef(0);
  const alive = useRef(true);
  const allDrafts = useRef(drafts); allDrafts.current = drafts;
  const draftKey = activeId ?? 'new';
  const draft = drafts[draftKey] ?? EMPTY_DRAFT;
  const choices = useMemo(() => new Map(agentModels.map(model => [model.key, piThinkingChoice(model)])),
    [agentModels]);
  const tiersFor = (key: string) => choices.get(key)?.options ?? ['off'];
  const modelOptions: ModelControlOption[] = agentModels.map(model => ({
    key: model.key, label: model.label, reasoningOptions: tiersFor(model.key),
  }));
  // One pick for both surfaces: Chat writes it, the Agent reads it, and a
  // resumed session answers with whatever is current rather than the model the
  // session happened to start on.
  const selection = resolveAgentSelection({ modelKey: session.model, thinkingLevel: reasoningEffort },
    agentModels.map(model => ({ key: model.key, reasoningOptions: tiersFor(model.key),
      defaultReasoning: model.defaultReasoning })));
  const applied = detail?.state.id === activeId ? detail.state.selection : undefined;
  const contextIsCurrent = !applied
    || (applied.modelKey === selection.modelKey && applied.thinkingLevel === selection.thinkingLevel);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; for (const draft of Object.values(allDrafts.current)) {
      for (const file of draft.files) if (file.preview) URL.revokeObjectURL(file.preview);
    } };
  }, []);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // The page opens on an empty draft: the runtime creates a session when the
    // first message is sent, and History is where an older one is resumed.
    Promise.all([api.sessions(), api.settings()])
      .then(([nextSessions, nextSettings]) => {
        if (cancelled) return;
        setSessions(nextSessions); setSettings(nextSettings);
      })
      .catch(error => { if (!cancelled) setConnectionError(String(error.message)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; setLoading(false); };
  }, [api, setLoading]);

  // The displayed session follows the runtime's change stream, so nothing about
  // a running session is timed any more: a frame means "the snapshot changed",
  // and the snapshot itself is refetched at most once per coalescing window.
  useEffect(() => {
    if (tab !== 'session' || !activeId || document.visibilityState === 'hidden') return;
    let cancelled = false;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let coalesce: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let stop: (() => void) | undefined;
    // Revisions are per session, so the previous session's value must not
    // suppress this one's frames when the baseline read fails.
    observedRevision.current = 0;
    const refresh = () => api.session(activeId).then(next => {
      if (cancelled) return;
      observedRevision.current = next.revision;
      setDetail(next); setConnectionError('');
    });
    const connect = () => {
      if (cancelled) return;
      stop = api.watchSession(activeId, frame => {
        // A frame at or below the applied revision is already reflected.
        if (frame <= observedRevision.current) return;
        if (coalesce) return;
        coalesce = setTimeout(() => {
          coalesce = undefined;
          refresh().catch((error: Error) => { if (!cancelled) setConnectionError(error.message); });
        }, SESSION_REFRESH_COALESCE_MS);
      }, () => {
        if (cancelled) return;
        attempts += 1;
        reconnect = setTimeout(connect, Math.min(1_000 * (2 ** (attempts - 1)), 10_000));
      });
    };
    // Read the baseline first so a frame that lands during the read is not lost.
    refresh()
      .catch((error: Error) => { if (!cancelled) setConnectionError(error.message); })
      .finally(connect);
    return () => {
      cancelled = true;
      if (reconnect) clearTimeout(reconnect);
      if (coalesce) clearTimeout(coalesce);
      stop?.();
    };
  }, [activeId, api, tab]);

  // Other sessions have no stream of their own, so the list still settles on a
  // slow visible-only refresh; the displayed one never waits for it.
  useEffect(() => {
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      void api.sessions().then(next => setSessions(next)).catch(() => undefined);
    };
    // The initial list read belongs to the page's first load; this only settles
    // the sessions nobody is watching.
    const timer = window.setInterval(load, SESSION_LIST_POLL_MS);
    document.addEventListener('visibilitychange', load);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [api]);

  function updateDraft(key: string, update: (draft: AgentDraft) => AgentDraft) {
    setDrafts(current => ({ ...current, [key]: update(current[key] ?? EMPTY_DRAFT) }));
  }
  const refresh = useCallback(async () => {
    const id = currentId.current;
    const generation = revision.current;
    const [list, next] = await Promise.all([api.sessions(), id ? api.session(id) : undefined]);
    if (!alive.current || generation !== revision.current) return;
    setSessions(list);
    if (id === currentId.current) setDetail(next);
  }, [api]);
  async function perform(work: () => Promise<void>) {
    revision.current++;
    setError(''); setPending(value => value + 1);
    try { await work(); await refresh(); }
    catch (error) { if (alive.current) setError((error as Error).message); }
    finally { if (alive.current) setPending(value => Math.max(0, value - 1)); }
  }
  function open(next: AgentDetail | string) {
    revision.current++;
    const id = typeof next === 'string' ? next : next.state.id;
    currentId.current = id;
    setActiveId(id);
    setDetail(current => typeof next === 'string' ? (current?.state.id === id ? current : undefined) : next);
    navigate('/agent'); setError('');
  }
  function newChat() {
    // An empty draft is a real state, not a session: nothing is created until
    // the first message is sent.
    revision.current++;
    currentId.current = null;
    setActiveId(null);
    setDetail(undefined);
    setError('');
  }
  async function addFiles(files: File[]) {
    const key = draftKey;
    const previous = allDrafts.current[key] ?? EMPTY_DRAFT;
    if (previous.files.length + files.length > 64 || [...previous.files.map(item => item.file), ...files]
      .reduce((sum, item) => sum + item.size, 0) > 20 * 1024 * 1024) { setError(t('agent.attachmentLimit')); return; }
    const next: DraftFile[] = files.map(file => ({ localId: crypto.randomUUID(), file,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined, uploading: true }));
    updateDraft(key, draft => ({ ...draft, files: [...draft.files, ...next] }));
    await Promise.all(next.map(async item => {
      try {
        const data = await readFileBase64(item.file);
        const uploaded = await api.upload(item.file.name, item.file.type || 'application/octet-stream', data);
        if (alive.current) updateDraft(key, draft => ({ ...draft, files: draft.files.map(file => file.localId === item.localId
          ? { ...file, uploading: false, uploaded } : file) }));
      } catch (error) {
        if (alive.current) updateDraft(key, draft => ({ ...draft, files: draft.files.map(file => file.localId === item.localId
          ? { ...file, uploading: false, error: (error as Error).message } : file) }));
      }
    }));
  }
  function removeFile(localId: string) {
    const file = draft.files.find(item => item.localId === localId);
    if (file?.preview) URL.revokeObjectURL(file.preview);
    updateDraft(draftKey, draft => ({ ...draft, files: draft.files.filter(item => item.localId !== localId) }));
  }
  async function send() {
    if ((!draft.text.trim() && !draft.files.length) || draft.files.some(file => !file.uploaded)) return;
    const sent = draft; const key = draftKey;
    await perform(async () => {
      let id = activeId;
      let targetKey = key;
      if (!id) {
        const created = await api.create(selection.modelKey, selection.thinkingLevel);
        id = created.state.id; targetKey = id;
        setDrafts(current => { const next = { ...current, [created.state.id]: sent }; delete next[key]; return next; });
        if (currentId.current === activeId) open(created);
      }
      await api.send(id, sent.text, sent.files.map(file => file.uploaded!.id),
        selection.modelKey ? selection : undefined);
      updateDraft(targetKey, current => ({ text: current.text === sent.text ? '' : current.text,
        files: current.files.filter(file => !sent.files.some(item => item.localId === file.localId)) }));
      for (const file of sent.files) if (file.preview) URL.revokeObjectURL(file.preview);
      if (currentId.current === id) open(id);
    });
  }
  async function retryConnection() {
    await perform(async () => {
      setSettings(await api.settings());
      setConnectionError('');
    });
  }
  async function download(path: string, name: string) {
    await perform(async () => {
      const blob = await api.blob(path);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  const showSettings = tab === 'settings';
  const showHistory = tab === 'history';
  return <>
    <SquareTabs idPrefix="agent" ariaLabel={t('agent.tabs')} value={tab} onChange={next => navigate(next === 'session' ? '/agent' : `/agent/${next}`)} tabs={[
      { value: 'session', label: t('tab.session') }, { value: 'history', label: t('tab.history') },
      { value: 'settings', label: t('agent.settings') },
    ]} />
    <PageBody isDocument={false} className={agentStyles.root}>
      {(error || connectionError) && <div className={`${chatStyles.root} chat-failure`} role="alert">{error || connectionError}<Button size="sm" variant="outline" onClick={() => void retryConnection()}>{t('chat.failure.retry')}</Button></div>}
      {tab === 'session' && <AgentChat api={api} models={agentModels} detail={detail?.state.id === activeId ? detail : undefined}
        draft={draft} busy={busy || Boolean(activeId && detail?.state.id !== activeId)} selection={selection} modelOptions={modelOptions}
        displayMode={displayMode} onDisplayMode={setDisplayMode}
        onText={text => updateDraft(draftKey, draft => ({ ...draft, text }))}
        onFiles={files => void addFiles(files)} onRemove={removeFile} onSend={() => void send()} onNew={() => void newChat()}
        contextIsCurrent={contextIsCurrent}
        onControl={(action, note) => { if (activeId) void perform(async () => { await api.control(activeId, action, note); }); }}
        onSelection={(modelKey, thinkingLevel) => {
          // Picking a model or thinking level is local and rides with the next
          // message, so the pickers never wait on a request. It is also the
          // same state Chat uses, so the choice follows the user between tabs.
          setModel(modelKey);
          setReasoningEffort(clampReasoningEffort(thinkingLevel, tiersFor(modelKey),
            chatModels.find(model => model.key === modelKey)?.defaultReasoning));
        }}
        loadAttachment={id => api.blob(`/attachments/${id}`)} onDownload={(path, name) => void download(path, name)} />}
      {showSettings && settings && <AgentSettingsForm value={settings} busy={busy}
        onSave={value => void perform(async () => { setSettings(await api.saveSettings(value)); })} />}
      {showHistory && <AgentSessions sessions={sessions} busy={busy} activeId={activeId} onOpen={open}
        onAutoRename={(id, enabled) => void perform(async () => { await api.autoRename(id, enabled); })}
        onDelete={id => void perform(async () => { await api.remove(id); if (id === currentId.current) {
          currentId.current = null; setActiveId(null); setDetail(undefined);
        } })} />}
    </PageBody>
  </>;
}
