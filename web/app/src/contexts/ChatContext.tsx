/**
 * Holds chat session state + in-flight stream. Lives at App level so
 * navigating away from /chat does NOT cancel the stream or wipe turns.
 *
 * Since spec 22 the Chat offers two mutually exclusive conversation modes:
 *
 * - Web search on (default) — `/api/agent/chat` (Pi web-search agent). The
 *   request carries the user system prompt, committed context checkpoint and
 *   only the retained completed tail; sources stream from `web_search.completed`
 *   and a staged context checkpoint is committed only on terminal success.
 * - Web search off (custom) — the existing provider-native dispatcher.
 *   The user system prompt stays editable in both modes.
 *
 * Model, reasoning, endpoint, and mode are live per-turn controls. Pi failures
 * surface as an explicit Retry / Continue-in-Custom box instead of a silent fallback.
 *
 * Sessions auto-save to chatHistory on every settled success or failure.
 * `newChat` flushes
 * the current session (if it has any turns) before starting a fresh one.
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from 'react';
import {
  AgentChatError,
  type AgentContextCheckpoint,
  type AgentHistoryMessage,
  type AgentUserContent,
} from '../chat/agentTypes';
import type { AgentEligibleModelEntry } from '../chat/agent';
import { dedupeSources } from '../chat/agentSources';
import { sendAgentChat } from '../chat/agentRequest';
import { sliceAgentHistory } from '../chat/agentSources';
import { mergeConsecutiveUserMessages } from '../chat/content';
import { sendChat } from '../chat/dispatch';
import {
  agentUserContentForBatch,
  agentUserContentForTurn,
  buildChatHistoryEntry,
  chatContentForTurn,
  defaultModeFor,
  eligibleCatalogId,
  eligibleProvider,
  freshSession,
  historyTurn,
  modelEligible,
  queuedMessageToTurn,
  type AgentFailure,
  type ChatAttachment,
  type ChatDisplayMode,
  type ChatMode,
  type ChatTurn,
  type CurrentSession,
  type QueuedChatMessage,
} from '../chatSession';
import type {
  ChatApiEndpoint, ChatMessage, ReasoningEffort,
} from '../chat/types';
import {
  listHistory, saveSession, deleteSession as deleteHistorySession,
  clearHistory as clearHistoryStorage,
  renameSession as renameHistorySession,
  type ChatHistoryEntry,
} from '../chatHistory';
import { chatCloudLoad } from '../historyCloudSync';
import { flushChatHistoryPush } from '../historyCloud';
import { playReplySound } from '../replySound';
import type { ReplyPulse } from '../ReplyAttention';

const SYSTEM_PROMPT_KEY = 'ai-proxy-hub.chat.system';
const MODEL_KEY = 'ai-proxy-hub.chat.model';
const REASONING_KEY = 'ai-proxy-hub.chat.reasoning';
const API_ENDPOINT_KEY = 'ai-proxy-hub.chat.api-endpoint';
export const CHAT_DISPLAY_MODE_KEY = 'ai-proxy-hub.chat.display-markdown';

/** Submitted messages kept outside model context and the live composer. */
interface FailedRound {
  conversationId: string;
  messages: ChatTurn[];
  queueIds: ReadonlySet<string>;
}

interface ChatContextValue {
  session: CurrentSession;
  draft: string;
  displayMode: ChatDisplayMode;
  reasoningEffort: ReasoningEffort;
  apiEndpoint: ChatApiEndpoint | '';
  draftAttachments: ChatAttachment[];
  busy: boolean;
  /** Composer submits queued while an assistant response was in flight, oldest first. */
  queue: QueuedChatMessage[];
  error: string | null;
  /** Available models from /api/v1/models; empty until config loads. */
  availableModels: string[];
  /** History sessions, newest first. */
  history: ChatHistoryEntry[];
  /** Models eligible for Default mode (intersection of /api/agent/models + catalog). */
  agentEligibleEntries: AgentEligibleModelEntry[];
  /** True while the current turn streams a web_search.started state. */
  agentSearching: boolean;
  /** True while the current turn streams a context_compaction.started state. */
  agentCompacting: boolean;
  /** Explicit Pi-turn failure (Default mode), shown as Retry / Continue. */
  failure: AgentFailure | null;
  replyPulse?: ReplyPulse;
  acknowledgeReply: () => void;

  setDraft: (s: string) => void;
  setDisplayMode: (mode: ChatDisplayMode) => void;
  setModel: (m: string) => void;
  setSystem: (s: string) => void;
  setReasoningEffort: (effort: ReasoningEffort) => void;
  setApiEndpoint: (endpoint: ChatApiEndpoint | '') => void;
  setDraftAttachments: (attachments: ChatAttachment[]) => void;
  setAvailableModels: (models: string[], defaultModel: string) => void;
  setAgentEligibleEntries: (entries: AgentEligibleModelEntry[], defaultModeEnabled?: boolean) => void;
  setMode: (mode: ChatMode) => void;

  send: (token: string) => Promise<void>;
  stop: () => void;
  /** Stop was pressed while the queue was non-empty; the chooser is open. */
  stopConfirm: boolean;
  resolveStopConfirm: (choice: 'flush' | 'discard') => void;
  retry: (token: string) => Promise<void>;
  continueInCustom: (token?: string) => void;
  newChat: () => void;
  loadSession: (id: string) => void;
  deleteSession: (id: string) => void;
  renameSession: (id: string, title: string) => void;
  clearAllSessions: () => void;
}

const Ctx = createContext<ChatContextValue | null>(null);

export function loadChatDisplayMode(): ChatDisplayMode {
  try {
    const saved = localStorage.getItem(CHAT_DISPLAY_MODE_KEY);
    if (saved === 'true') return 'markdown';
    if (saved === 'false') return 'raw';
  } catch { /* ignore unavailable storage */ }
  return 'raw';
}

export function ChatProvider({ children }: { children: ReactNode }) {
  const [reply, setReply] = useState<(ReplyPulse & { conversation: string }) | null>(null);
  const acknowledgeReply = useCallback(() => setReply(null), []);
  const [session, setSession] = useState<CurrentSession>(() => freshSession(
    localStorage.getItem(MODEL_KEY) ?? '',
    localStorage.getItem(SYSTEM_PROMPT_KEY) ?? '',
    'custom',
    localStorage.getItem(REASONING_KEY) ?? 'off',
  ));
  const [draft, setDraft] = useState('');
  const [displayMode, setDisplayModeState] = useState<ChatDisplayMode>(() => loadChatDisplayMode());
  const [reasoningEffort, setReasoningEffortState] = useState<ReasoningEffort>(() => {
    const saved = localStorage.getItem(REASONING_KEY);
    return saved?.trim() || 'off';
  });
  const [apiEndpoint, setApiEndpointState] = useState<ChatApiEndpoint | ''>(() => {
    const saved = localStorage.getItem(API_ENDPOINT_KEY);
    return saved === '/messages' || saved === '/chat/completions' || saved === '/responses' ? saved : '';
  });
  const [draftAttachments, setDraftAttachments] = useState<ChatAttachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [availableModels, setAvailableModelsState] = useState<string[]>([]);
  const [history, setHistory] = useState<ChatHistoryEntry[]>(() => listHistory());
  const [agentDiscovery, setAgentDiscovery] = useState<{
    entries: AgentEligibleModelEntry[];
    defaultModeEnabled: boolean;
  }>({ entries: [], defaultModeEnabled: false });
  const agentEligibleEntries = agentDiscovery.entries;
  const [agentSearching, setAgentSearching] = useState(false);
  const [agentCompacting, setAgentCompacting] = useState(false);
  const [failure, setFailure] = useState<AgentFailure | null>(null);

  const [queue, setQueue] = useState<QueuedChatMessage[]>([]);
  // Stop pressed with a non-empty queue: the chooser is open until the
  // user picks "send now" or "discard"; nothing flushes or drops in between.
  const [stopConfirm, setStopConfirm] = useState(false);

  // Spec 47: run the hub history reconciliation exactly once per provider
  // instance; the ref guards StrictMode's double effect on the same instance
  // (logout remounts the provider and starts a fresh instance by design).
  const historyCloudSyncedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const failedRoundRef = useRef<FailedRound | null>(null);
  // Mirror of the queue for async callbacks; setQueueTracked is the single
  // write path so ref and state can never diverge.
  const queueRef = useRef<QueuedChatMessage[]>([]);
  const setQueueTracked = useCallback((update: QueuedChatMessage[] | ((prev: QueuedChatMessage[]) => QueuedChatMessage[])) => {
    const next = typeof update === 'function'
      ? (update as (prev: QueuedChatMessage[]) => QueuedChatMessage[])(queueRef.current)
      : update;
    queueRef.current = next;
    setQueue(next);
  }, []);
  // API key last passed to a chat submit; the queue flush has no other source.
  const tokenRef = useRef<string | null>(null);
  // Latest committed state for async paths: the flush runs as an effect
  // after the round's settle render and must read that committed state.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // Discovery refreshes on browser focus as well as periodically. Once the
  // user chooses a mode, those refreshes must not reseed an empty conversation.
  const explicitModeSessionRef = useRef<string | null>(null);
  const liveSubmitRef = useRef({ reasoningEffort, apiEndpoint, agentEligibleEntries });
  liveSubmitRef.current = { reasoningEffort, apiEndpoint, agentEligibleEntries };

  // Boot sync (spec 47): the hub wins over the local cache. After the local
  // cache is replaced (or seeded), refresh the history list once.
  useEffect(() => {
    if (historyCloudSyncedRef.current) return;
    historyCloudSyncedRef.current = true;
    void chatCloudLoad().then((r) => {
      if (r === 'server') setHistory(listHistory());
    });
  }, []);

  useEffect(() => { if (session.model) localStorage.setItem(MODEL_KEY, session.model); }, [session.model]);
  // Both routes share the user prompt; never persist backend search instructions.
  useEffect(() => {
    localStorage.setItem(SYSTEM_PROMPT_KEY, session.system);
  }, [session.system]);
  useEffect(() => { localStorage.setItem(REASONING_KEY, reasoningEffort); }, [reasoningEffort]);
  useEffect(() => {
    if (apiEndpoint) localStorage.setItem(API_ENDPOINT_KEY, apiEndpoint);
    else localStorage.removeItem(API_ENDPOINT_KEY);
  }, [apiEndpoint]);
  useEffect(() => {
    try { localStorage.setItem(CHAT_DISPLAY_MODE_KEY, displayMode === 'markdown' ? 'true' : 'false'); } catch { /* ignore */ }
  }, [displayMode]);

  // Keep the session's reasoning mirror in sync with the live picker (the
  // picker is the source of truth; each round snapshots the live value).
  useEffect(() => {
    setSession((s) => (s.reasoning === reasoningEffort ? s : { ...s, reasoning: reasoningEffort }));
  }, [reasoningEffort]);

  // Discovery is atomic: a fresh conversation switches to Agent mode only
  // after the runtime reports the agent capability and an eligible model.
  useEffect(() => {
    const desired = defaultModeFor(
      session.model,
      agentDiscovery.entries,
      agentDiscovery.defaultModeEnabled,
    );
    setSession((s) => (
      s.turns.length > 0 || s.failedAttempts?.length || s.mode === desired
        || (explicitModeSessionRef.current === s.id && modelEligible(s.model, agentDiscovery.entries))
        ? s
        : { ...s, mode: desired }
    ));
  }, [agentDiscovery, session.model]);

  const setModel = useCallback((m: string) => {
    if (m !== sessionRef.current.model) explicitModeSessionRef.current = null;
    setSession((s) => {
      // Mid-conversation model edits apply from the next turn. The mode is
      // only auto-derived before the first turn; afterwards switching modes
      // is a user action (agent-mode switch), not a side effect of the model.
      return {
        ...s,
        model: m,
        mode: s.turns.length > 0 || s.failedAttempts?.length || explicitModeSessionRef.current === s.id
          ? s.mode
          : defaultModeFor(m, agentDiscovery.entries, agentDiscovery.defaultModeEnabled),
      };
    });
  }, [agentDiscovery]);

  const setMode = useCallback((mode: ChatMode) => {
    if (mode === 'default' && !modelEligible(sessionRef.current.model, agentEligibleEntries)) return;
    explicitModeSessionRef.current = sessionRef.current.id;
    setSession((s) => {
      // Mode stays switchable mid-conversation (unlike provider/model/system):
      // the switch itself is the user's explicit re-routing decision, and the
      // eligibility guard below still blocks default mode on ineligible models.
      if (mode === 'default' && !modelEligible(s.model, agentEligibleEntries)) return s;
      return { ...s, mode };
    });
  }, [agentEligibleEntries]);

  const setDisplayMode = useCallback((mode: ChatDisplayMode) => {
    setDisplayModeState(mode);
  }, []);
  const setSystem = useCallback((sys: string) => {
    setSession((s) => {
      if (s.mode === 'default') return s;
      return { ...s, system: sys };
    });
  }, []);
  const setReasoningEffort = useCallback((effort: ReasoningEffort) => {
    setReasoningEffortState(effort);
  }, []);
  const setApiEndpoint = useCallback((endpoint: ChatApiEndpoint | '') => {
    setApiEndpointState(endpoint);
  }, []);

  const setAvailableModels = useCallback((models: string[], defaultModel: string) => {
    setAvailableModelsState(models);
    // If saved model is no longer allowed, fall back to default.
    setSession((s) => {
      if (s.model && models.includes(s.model)) return s;
      return { ...s, model: defaultModel };
    });
  }, []);

  const setAgentEligibleEntries = useCallback((
    entries: AgentEligibleModelEntry[],
    defaultModeEnabled = false,
  ) => {
    setAgentDiscovery({ entries, defaultModeEnabled });
  }, []);

  /** Persist the current session into history if it has any turns. */
  const persistSession = useCallback((s: CurrentSession) => {
    const entry = buildChatHistoryEntry(s, listHistory().find((item) => item.id === s.id)?.title);
    if (!entry) return;
    saveSession(entry);
    void flushChatHistoryPush();
    setHistory(listHistory());
  }, []);

  /**
   * Runs one conversation round: appends the new user turns plus one
   * pending assistant placeholder, streams the assistant reply, persists.
   * Always reads the latest committed state through refs — the queue
   * flushes depend on that, and a round started from a flush must see the
   * transcript exactly as the previous round left it.
   */
  const startRound = useCallback(async (
    token: string,
    userTurns: ChatTurn[],
    /** Legacy native-mode manual-text restoration; Agent retries use messages. */
    restoreDraftOnRollback: string | null,
    /** Ids of queue messages consumed by this round. The caller clears
     *  them up front; they are pruned when the round settles successfully
     *  and put back when it rolls back, so a failed flush never loses a
     *  message. */
    flushQueueIds?: ReadonlySet<string>,
    options: { base?: CurrentSession; replay?: boolean } = {},
  ) => {
    if (userTurns.length === 0) return;
    const base = options.base ?? sessionRef.current;
    const { reasoningEffort: liveEffort, apiEndpoint: endpoint, agentEligibleEntries: entries } = liveSubmitRef.current;
    if (!base.model) return;
    failedRoundRef.current = null;

    // Model eligibility decides the route (re-checked at submit time, the
    // same rule as the manual path): an ineligible model is always Custom.
    const mode: ChatMode = modelEligible(base.model, entries) ? base.mode : 'custom';
    const effort = liveEffort || 'off';

    const roundUserTurns = userTurns.map((turn) => ({
      ...turn,
      ...(turn.attachments ? { attachments: turn.attachments.map((attachment) => ({ ...attachment })) } : {}),
    }));

    let agentInput: AgentUserContent = '';
    let agentHistory: AgentHistoryMessage[] = [];
    let agentCheckpoint: AgentContextCheckpoint | undefined;
    if (mode === 'default') {
      // Snapshot the settled completed turns BEFORE adding this round's
      // placeholders. A started conversation has only completed turns at
      // this point (send is blocked while busy; the flush runs after settle).
      const covered = base.checkpoint
        ? Math.min(base.checkpoint.covered_history_messages, base.turns.length)
        : 0;
      agentHistory = sliceAgentHistory(
        base.turns.map((turn) => (
          turn.role === 'user'
            ? { role: 'user', content: agentUserContentForTurn(turn) }
            : {
                role: 'assistant',
                content: turn.content,
                ...(turn.sources ? { sources: turn.sources } : {}),
              }
        )),
        covered,
      );
      agentCheckpoint = covered > 0 && base.checkpoint ? base.checkpoint : undefined;
      // Defense in depth: the agent bridge requires a non-empty history to
      // end with an assistant turn. Legacy transcripts that ended on a user
      // turn (an older failure kept the turn while dropping the empty
      // assistant) would 400 on every subsequent Default send; trim the
      // orphan so the new user turn terminates the history.
      while (agentHistory.length > 0 && agentHistory[agentHistory.length - 1].role === 'user') {
        agentHistory.pop();
      }
      // A batched flush is one agent turn. Preserve each turn's ordered text
      // and image parts; queued text is separated by newlines.
      agentInput = agentUserContentForBatch(roundUserTurns);
    }

    const assistantTurn: ChatTurn = { id: crypto.randomUUID(), role: 'assistant', content: '', pending: true };
    const addedIds = new Set<string>([assistantTurn.id, ...roundUserTurns.map((t) => t.id)]);

    /**
     * Put this round's user turns that came from the queue back to the front
     * of the queue (deduped by id). The flush effect, resolveStopConfirm
     * and send() all clear their consumed items up front, so this put-back
     * is what keeps a rolled-back flush (or merged send) retryable.
     */
    const putQueuedRoundUserTurnsBack = () => {
      if (!flushQueueIds) return;
      const restored: QueuedChatMessage[] = roundUserTurns
        .filter((t) => flushQueueIds.has(t.id))
        .map((t) => ({
          id: t.id,
          text: t.content,
          attachments: t.attachments ? [...t.attachments] : [],
        }));
      if (restored.length === 0) return;
      const restoredIds = new Set(restored.map((m) => m.id));
      setQueueTracked((prev) => [...restored, ...prev.filter((q) => !restoredIds.has(q.id))]);
    };

    // Commit this round's effective route and reasoning snapshot. The
    // controls stay live, so a later round may use newer values.
    setSession((s) => ({
      ...s,
      mode,
      reasoning: effort,
      retryAttemptId: undefined,
      turns: [...s.turns, ...roundUserTurns, assistantTurn],
    }));
    setBusy(true);
    setError(null);
    setFailure(null);

    const ac = new AbortController();
    abortRef.current = ac;

    const finishTurn = (next: CurrentSession) => {
      persistSession(next);
      return next;
    };
    let nativeProducedContent = false;

    const failTurn = (err: unknown) => {
      const agentErr = err instanceof AgentChatError
        ? err
        : { code: 'agent_runtime_unavailable', retryable: true, message: err instanceof Error ? err.message : String(err), requestId: undefined };
      const rawMessage = agentErr.message || agentErr.code;
      const failureMessage = mode === 'default'
        ? [rawMessage.slice(0, 3500), `session_id: ${base.id}`, ...(agentErr.requestId ? [`request_id: ${agentErr.requestId}`] : [])].join('\n')
        : rawMessage;
      const aborted = agentErr.code === 'aborted'
        || (err instanceof DOMException && err.name === 'AbortError');
      // The user may have switched conversations while this round was in
      // flight (loadSession/newChat abort an in-flight round; deleting the
      // current session does not). Every composer-side restore below belongs
      // to the session this round targeted: when the session changed, skip
      // them so the old session's draft, queue items, and failure/error
      // state can never leak into the new one. The transcript rollback is
      // functional and a no-op on the new session (the rolled-back turn ids
      // do not exist there).
      const sessionUnchanged = sessionRef.current.id === base.id;
      const failureInfo: AgentFailure = {
        code: agentErr.code, retryable: agentErr.retryable, message: failureMessage,
      };
      // Every archived failure keeps its submitted messages, so every archived
      // failure is also the actionable Retry target after a remount (spec 47:
      // `retryAttemptId` marks the still-actionable submission). This holds for
      // the Custom route too — otherwise a loaded Custom failure can only be
      // read, and the saved attachments are lost.
      const archiveFailure = (s: CurrentSession): Pick<CurrentSession, 'failedAttempts' | 'retryAttemptId'> => ({
        failedAttempts: [...(s.failedAttempts ?? []), {
          id: assistantTurn.id, afterTurn: base.turns.length, createdAt: Date.now(),
          // Spec 47 stores the submitted turns plus *any* partial assistant
          // output: a placeholder that produced nothing carries no audit value
          // and would render as an empty bubble after Load.
          turns: s.turns.filter(turn => addedIds.has(turn.id)
            && (turn.role === 'user' || turn.content || turn.sources?.length || turn.metadata))
            .map(historyTurn),
          failure: failureInfo,
        }],
        retryAttemptId: assistantTurn.id,
      });

      if (mode === 'default') {
        // Keep failed output in the durable display history, never in the
        // successful model context or committed checkpoint.
        setSession((s) => s.id !== base.id ? s : finishTurn({
          ...s, ...(!aborted ? archiveFailure(s) : {}),
          stagedCheckpoint: undefined, turns: s.turns.filter((t) => !addedIds.has(t.id)),
        }));
        if (sessionUnchanged && !aborted) putQueuedRoundUserTurnsBack();
        if (sessionUnchanged && !aborted) {
          failedRoundRef.current = {
            conversationId: base.id,
            messages: roundUserTurns,
            queueIds: new Set(flushQueueIds),
          };
          setFailure(failureInfo);
        }
      } else {
        const assistantKeptContent = nativeProducedContent;
        setSession((s) => {
          if (s.id !== base.id) return s;
          const next: CurrentSession = {
            ...s,
            ...(!aborted && !assistantKeptContent ? archiveFailure(s) : {}),
            stagedCheckpoint: undefined,
            // Partial content from a stopped/failed native turn stays
            // visible. A turn that produced no content at all is rolled back
            // entirely (user turn included): keeping a trailing user turn
            // would leave the transcript ending on `user`, which the agent
            // bridge rejects on the next Default send.
            turns: assistantKeptContent
              ? s.turns.map((t) => (t.id === assistantTurn.id
                ? { ...t, pending: false, ...(!aborted ? { error: failureInfo.message } : {}) } : t))
              : s.turns.filter((t) => !addedIds.has(t.id)),
          };
          return finishTurn(next);
        });
        if (assistantKeptContent) {
          // The flushed queue items are committed to the transcript now.
          // (Session unchanged: a switched session keeps its queue intact.)
          if (sessionUnchanged && flushQueueIds) {
            setQueueTracked((prev) => prev.filter((q) => !flushQueueIds.has(q.id)));
          }
        } else {
          // Same slots as the Default branch: a merged send restores both.
          // An abort is a user cancellation, so nothing is restored.
          if (sessionUnchanged && !aborted) {
            if (restoreDraftOnRollback !== null) setDraft(restoreDraftOnRollback);
            putQueuedRoundUserTurnsBack();
            if (options.replay) {
              failedRoundRef.current = {
                conversationId: base.id,
                messages: roundUserTurns,
                queueIds: new Set(flushQueueIds),
              };
              setFailure({
                code: agentErr.code,
                retryable: agentErr.retryable,
                message: failureMessage,
              });
            }
          }
        }
        if (sessionUnchanged && !aborted && (!options.replay || assistantKeptContent)) {
          setError(failureMessage);
        }
      }
    };

    try {
      if (mode === 'default') {
        const catalogId = eligibleCatalogId(base.model, entries) ?? base.model;
        const provider = eligibleProvider(base.model, entries);
        let hasReplyText = false;
        const result = await sendAgentChat(
          token,
          {
            conversationId: base.id,
            turnId: crypto.randomUUID(),
            provider,
            model: catalogId,
            checkpoint: agentCheckpoint,
            history: agentHistory,
            input: agentInput,
            reasoningEffort: effort,
            endpoint: endpoint || undefined,
            system: base.system || undefined,
            signal: ac.signal,
          },
          {
            onDelta: (delta) => {
              if (delta.trim()) hasReplyText = true;
              setSession((s) => ({
                ...s,
                turns: s.turns.map((t) => (t.id === assistantTurn.id ? { ...t, content: t.content + delta } : t)),
              }));
            },
            onSearchStarted: () => setAgentSearching(true),
            onSearchCompleted: event => {
              setAgentSearching(false);
              setSession(s => ({ ...s, turns: s.turns.map(turn => turn.id === assistantTurn.id
                ? { ...turn, sources: dedupeSources([...(turn.sources ?? []), ...(event.sources ?? [])]) } : turn) }));
            },
            onCompactionStarted: () => setAgentCompacting(true),
            onCompactionCompleted: () => setAgentCompacting(false),
          },
        );
        setSession((s) => {
          const next: CurrentSession = {
            ...s,
            stagedCheckpoint: undefined,
            checkpoint: result.checkpoint ?? s.checkpoint,
            turns: s.turns.map((t) => (t.id === assistantTurn.id
              ? {
                  ...t,
                  pending: false,
                  metadata: result.metadata,
                  sources: result.sources.length > 0 ? result.sources : undefined,
                }
              : t)),
          };
          return finishTurn(next);
        });
        if (hasReplyText && !ac.signal.aborted && sessionRef.current.id === base.id) {
          setReply({ id: assistantTurn.id, at: Date.now(), conversation: base.id });
          playReplySound();
        }
      } else {
        // Consecutive user turns (a batch flush, or a resend after a dropped
        // empty placeholder) merge on the wire only — the Claude /messages
        // API rejects same-role runs — while the transcript keeps each
        // queued message as its own bubble.
        const wireHistory: ChatMessage[] = mergeConsecutiveUserMessages(
          [...base.turns, ...roundUserTurns].map((t) => ({
            role: t.role,
            content: chatContentForTurn(t),
          })),
        );
        const metadata = await sendChat(
          token,
          wireHistory,
          {
            model: base.model,
            system: base.system || undefined,
            endpoint: endpoint || undefined,
            reasoningEffort: effort,
            signal: ac.signal,
          },
          (delta) => {
            if (delta.length > 0) nativeProducedContent = true;
            setSession((s) => ({
              ...s,
              turns: s.turns.map((t) => (t.id === assistantTurn.id ? { ...t, content: t.content + delta } : t)),
            }));
          },
        );
        setSession((s) => {
          const next: CurrentSession = {
            ...s,
            turns: s.turns.map((t) => (t.id === assistantTurn.id ? { ...t, pending: false, metadata } : t)),
          };
          return finishTurn(next);
        });
      }
      // Drop the queue items this round consumed: they are committed to the
      // transcript now. Items queued later stay for the next flush.
      if (flushQueueIds) {
        setQueueTracked((prev) => prev.filter((q) => !flushQueueIds.has(q.id)));
      }
    } catch (err) {
      failTurn(err);
    } finally {
      setBusy(false);
      setAgentSearching(false);
      setAgentCompacting(false);
      abortRef.current = null;
    }
  }, [persistSession, setQueueTracked]);

  /**
   * The queue flushes when an in-flight round settles through success
   * or failure — i.e. when `busy` falls back to false. While the Stop
   * confirm prompt is open the queue must wait for the user's choice,
   * so the flush is gated on `stopConfirm`. Running this in an effect
   * (not inside the round's `finally`) means the flush reads the
   * already-settled transcript, including partial assistant content
   * kept by an error or stop.
   */
  useEffect(() => {
    // A failed round (Default `failure` / Custom `error`) must not auto-
    // flush the queue again — that would storm re-sends. The user acts
    // through Retry or a fresh send instead.
    if (busy || stopConfirm || failure || error || queueRef.current.length === 0) return;
    // No model selected yet: keep the queue intact and send it as soon as
    // a model is available.
    if (!session.model || tokenRef.current === null) return;
    const queued = queueRef.current;
    // Consumed up front (the chips clear as soon as the flush starts); a
    // failed flush puts the items back through flushQueueIds so Retry can
    // resubmit them.
    setQueueTracked([]);
    void startRound(
      tokenRef.current,
      queued.map(queuedMessageToTurn),
      null,
      new Set(queued.map((q) => q.id)),
    );
  }, [busy, queue, session.model, startRound, stopConfirm, failure, error, setQueueTracked]);

  const send = useCallback(async (token: string) => {
    const text = draft.trim();
    if ((!text && draftAttachments.length === 0) || !session.model) return;
    tokenRef.current = token;

    if (busy) {
      // Queue the submit; it goes out with the batch once the awaited
      // response settles (see the flush effect above).
      setQueueTracked((prev) => [...prev, { id: crypto.randomUUID(), text, attachments: draftAttachments }]);
      setDraft('');
      setDraftAttachments([]);
      return;
    }

    const manualTurn: ChatTurn = {
      id: crypto.randomUUID(),
      role: 'user',
      content: text,
      ...(draftAttachments.length > 0 ? { attachments: draftAttachments } : {}),
    };
    // Clear the composer like a queued submit; the round reads the
    // transcript from the session, never from the draft again.
    setDraft('');
    setDraftAttachments([]);
    // A stale queue (a previous flush skipped for lack of a model) rides
    // ahead of this manual send in the same round; if the merged round
    // rolls back, those items are put back through flushQueueIds.
    const stale = queueRef.current;
    const staleIds = new Set(stale.map((m) => m.id));
    if (stale.length > 0) setQueueTracked([]);
    await startRound(token, [...stale.map(queuedMessageToTurn), manualTurn], text, staleIds);
  }, [draft, draftAttachments, busy, session.model, startRound, setQueueTracked]);

  const stop = useCallback(() => {
    failedRoundRef.current = null;
    abortRef.current?.abort();
    // A non-empty queue must not flush or drop automatically: ask the
    // user whether to send the queued messages now or discard.
    if (queueRef.current.length > 0) setStopConfirm(true);
  }, []);

  /** The user's choice in the Stop confirm prompt. */
  const resolveStopConfirm = useCallback((choice: 'flush' | 'discard') => {
    setStopConfirm(false);
    if (choice === 'discard') {
      setQueueTracked([]);
      return;
    }
    // No model available: keep the queue; the flush effect sends it as
    // soon as one lands.
    if (!sessionRef.current.model || tokenRef.current === null) return;
    const queued = queueRef.current;
    if (queued.length === 0) return;
    // Consumed up front, like the flush effect; a non-aborted rollback
    // puts the items back so Retry can resubmit them.
    setQueueTracked([]);
    void startRound(
      tokenRef.current,
      queued.map(queuedMessageToTurn),
      null,
      new Set(queued.map((q) => q.id)),
    );
  }, [startRound, setQueueTracked]);

  const retry = useCallback(async (token: string) => {
    const failed = failedRoundRef.current;
    if (busy || !failed || failed.conversationId !== sessionRef.current.id || !sessionRef.current.model) return;
    tokenRef.current = token;
    // Only consume restored entries belonging to this failed round. Later
    // queue messages and the live draft are independent of this resend.
    setQueueTracked((prev) => prev.filter((message) => !failed.queueIds.has(message.id)));
    await startRound(token, failed.messages, null, failed.queueIds, { replay: true });
  }, [busy, setQueueTracked, startRound]);

  const continueInCustom = useCallback((token?: string) => {
    if (busy) return;
    if (token !== undefined) tokenRef.current = token;
    const previous = sessionRef.current;
    const failed = failedRoundRef.current;
    persistSession(previous);
    const next: CurrentSession = {
      id: crypto.randomUUID(),
      model: previous.model,
      system: previous.system,
      reasoning: previous.reasoning || reasoningEffort || 'off',
      mode: 'custom',
      turns: previous.turns.map((turn) => ({ ...turn, id: crypto.randomUUID(), pending: false })),
      createdAt: Date.now(),
    };
    // Make async failure isolation observe the new identity immediately.
    sessionRef.current = next;
    setSession(next);
    failedRoundRef.current = null;
    setFailure(null);
    setError(null);
    if (failed?.conversationId === previous.id && tokenRef.current !== null && next.model) {
      setQueueTracked((prev) => prev.filter((message) => !failed.queueIds.has(message.id)));
      void startRound(tokenRef.current, failed.messages, null, failed.queueIds, { base: next, replay: true });
    }
  }, [busy, persistSession, reasoningEffort, setQueueTracked, startRound]);

  const newChat = useCallback(() => {
    failedRoundRef.current = null;
    if (busy) abortRef.current?.abort();
    setStopConfirm(false);
    setQueueTracked([]);
    setSession((s) => {
      persistSession(s);
      return freshSession(
        s.model,
        localStorage.getItem(SYSTEM_PROMPT_KEY) ?? '',
        defaultModeFor(
          s.model,
          agentDiscovery.entries,
          agentDiscovery.defaultModeEnabled,
        ),
        s.reasoning || reasoningEffort || 'off',
      );
    });
    setError(null);
    setFailure(null);
    setDraft('');
    setDraftAttachments([]);
  }, [busy, persistSession, agentDiscovery, reasoningEffort, setQueueTracked]);

  const loadSession = useCallback((id: string) => {
    if (busy) abortRef.current?.abort();
    setStopConfirm(false);
    setQueueTracked([]);
    const all = listHistory();
    const entry = all.find((e) => e.id === id);
    if (!entry) return;
    failedRoundRef.current = null;
    const activeAttempt = entry.failedAttempts?.find(attempt => attempt.id === entry.retryAttemptId);
    if (activeAttempt) {
      failedRoundRef.current = { conversationId: entry.id, queueIds: new Set(),
        messages: activeAttempt.turns.filter(turn => turn.role === 'user')
          .map(turn => ({ ...turn, id: crypto.randomUUID() })) };
    }
    setSession((s) => {
      persistSession(s);
      return {
        id: entry.id,
        model: entry.model,
        system: entry.system ?? '',
        reasoning: entry.reasoningEffort ?? 'off',
        mode: entry.mode ?? 'custom',
        checkpoint: entry.checkpoint,
        failedAttempts: entry.failedAttempts,
        retryAttemptId: entry.retryAttemptId,
        turns: entry.turns.map((t) => ({
          id: crypto.randomUUID(),
          ...t,
        })),
        createdAt: entry.createdAt,
      };
    });
    if (entry.reasoningEffort) setReasoningEffortState(entry.reasoningEffort);
    const lastAttempt = entry.failedAttempts?.at(-1);
    setError(activeAttempt ? null : entry.turns.at(-1)?.error
      ?? (lastAttempt?.afterTurn === entry.turns.length ? lastAttempt.failure.message : null));
    setFailure(activeAttempt?.failure ?? null);
    setDraft('');
    setDraftAttachments([]);
  }, [busy, persistSession, setQueueTracked]);

  const deleteSession = useCallback((id: string) => {
    if (sessionRef.current.id === id) {
      failedRoundRef.current = null;
      setFailure(null);
    }
    const next = deleteHistorySession(id);
    setHistory(next);
    // If the user deleted the session they're currently viewing, start fresh
    // so the UI doesn't keep showing a "phantom" session.
    setSession((s) => (s.id === id
      ? freshSession(
          s.model,
          s.system,
          defaultModeFor(
            s.model,
            agentDiscovery.entries,
            agentDiscovery.defaultModeEnabled,
          ),
          s.reasoning,
        )
      : s));
  }, [agentDiscovery]);

  const clearAllSessions = useCallback(() => {
    clearHistoryStorage();
    setHistory([]);
  }, []);

  const renameSession = useCallback((id: string, title: string) => {
    setHistory(renameHistorySession(id, title));
  }, []);

  const value = useMemo<ChatContextValue>(() => ({
    session, draft, displayMode, reasoningEffort, apiEndpoint, draftAttachments, busy, queue, error, availableModels, history,
    agentEligibleEntries, agentSearching, agentCompacting, failure,
    replyPulse: reply?.conversation === session.id ? reply : undefined, acknowledgeReply,
    setDraft, setDisplayMode, setModel, setSystem, setReasoningEffort, setApiEndpoint, setDraftAttachments, setAvailableModels,
    setAgentEligibleEntries, setMode,
    send, stop, stopConfirm, resolveStopConfirm, retry, continueInCustom, newChat, loadSession, deleteSession, renameSession, clearAllSessions,
  }), [session, draft, displayMode, reasoningEffort, apiEndpoint, draftAttachments, busy, queue, stopConfirm, error, availableModels, history,
       agentEligibleEntries, agentSearching, agentCompacting, failure, reply, acknowledgeReply,
       setDisplayMode, setModel, setSystem, setReasoningEffort, setApiEndpoint, setDraftAttachments, setAvailableModels,
       setAgentEligibleEntries, setMode,
       send, stop, stopConfirm, resolveStopConfirm, retry, continueInCustom, newChat, loadSession, deleteSession, renameSession, clearAllSessions]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useChat(): ChatContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useChat must be used inside <ChatProvider>');
  return v;
}
