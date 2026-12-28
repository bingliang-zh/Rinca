import { createContext, useContext, useEffect, useMemo, useRef, useState, useCallback, type ReactNode } from 'react';
import { agentApi, type AgentState } from '../harness/api';
import { authToken, runtimeId, runtimeRequestId, selectWorkspaceRuntime, watchWorkspace } from './api';
import type { SessionsContextValue } from './types';

/* The owner's real agent sessions, shared by every pane.

   The pane tree stores the runtime/session identity, while titles remain
   runtime-owned. The selected runtime's list is refreshed here; snapshots from
   other open devices are cached under their runtime/session pair. Streams update
   the cache without waiting for the next list refresh. */

const EMPTY: SessionsContextValue = {
  sessions: [], byId: {}, error: '', connected: null, loaded: false, runtime: '',
  selectRuntime: () => {}, startSession: async () => {}, openDeviceSession: () => {},
  remove: async () => {}, updateSession: () => {}, reload: () => {},
};
const SessionsContext = createContext<SessionsContextValue>(EMPTY);

type SessionsProviderProps = {
  children: ReactNode;
  onRemoved?: (id: string, device: string) => void;
  runtime?: string;
  selectRuntime: (value: string) => void;
  startSession: (deviceId: string, paneId: string) => Promise<void>;
  openDeviceSession: (deviceId: string, session: AgentState, paneId: string) => void;
  knownSessions?: Map<string, AgentState>;
};

export function SessionsProvider({ children, onRemoved, runtime = '', selectRuntime, startSession: createSession, openDeviceSession, knownSessions }: SessionsProviderProps) {
  selectWorkspaceRuntime(runtime);
  const [sessions, setSessions] = useState<AgentState[] | null>(null);
  const [sessionsOwner, setSessionsOwner] = useState(runtime);
  const listedOwner = useRef(sessionsOwner);
  listedOwner.current = sessionsOwner;
  const [cacheVersion, setCacheVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // null until the first read answers it: no runtime is a state, not an error.
  const [connected, setConnected] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const removed = useRef(new Set<string>());
  const remove = useCallback(async (id: string, device?: string) => {
    const owner = device || runtimeId() || 'legacy-default';
    await agentApi(authToken(), runtimeRequestId(owner)).remove(id);
    removed.current.add(`${owner}|${id}`);
    knownSessions?.delete(`${owner}|${id}`);
    setCacheVersion(version => version + 1);
    setSessions(current => owner === (listedOwner.current || 'legacy-default') && current
      ? current.filter(item => item.id !== id) : current);
    onRemoved?.(id, owner);
  }, [onRemoved, knownSessions]);

  useEffect(() => {
    const api = agentApi(authToken(), runtimeId());
    let cancelled = false, revision = 0;
    let controller: AbortController | null = null;
    const load = () => {
      const current = ++revision;
      controller?.abort();
      const active = new AbortController();
      controller = active;
      const apply = (next: AgentState[]) => {
        if (cancelled || current !== revision) return;
        const key = (id: string) => `${runtime || 'legacy-default'}|${id}`;
        const visible = next.filter(item => !removed.current.has(key(item.id))).map(item => {
          const id = key(item.id);
          // List rows omit selection; keep it from the latest session snapshot.
          const selection = item.selection ?? knownSessions?.get(id)?.selection;
          const summary = selection ? { ...item, selection } : item;
          knownSessions?.set(id, summary);
          return summary;
        });
        setSessionsOwner(runtime); setSessions(visible); setError(''); setConnected(true); setLoaded(true);
      };
      return api.sessions({ signal: active.signal, onPage: apply })
        .then(apply)
        // No runtime is bound to this key. That is the empty state, not a
        // failure: the workspace opens on the devices page instead of a list
        // that can only ever be empty.
        .catch((cause: Error & { code?: string }) => {
          if (cancelled || current !== revision || active.signal.aborted) return;
          setError(cause.message);
          setConnected(cause.code !== 'harness_not_configured');
          setLoaded(true);
        });
    };
    void load();
    const unwatch = runtime ? watchWorkspace(load, undefined, undefined, { kind: 'sessions', device: runtime }) : () => {};
    return () => {
      cancelled = true;
      controller?.abort();
      unwatch();
    };
  }, [attempt, runtime, knownSessions]);

  // Commands and streams update this cache as soon as a snapshot arrives.
  const updateSession = useCallback((id: string, state: AgentState, device?: string) => {
    const owner = device || runtime || 'legacy-default';
    if (removed.current.has(`${owner}|${id}`)) return;
    const key = `${owner}|${id}`;
    // A live stream snapshot only carries the title its own process knows.
    // An empty one never outranks the name the last list load or snapshot
    // found; only the list clears titles, by rebuilding state from scratch.
    const previous = knownSessions?.get(key);
    const merged = !state.title && previous?.title ? { ...state, title: previous.title } : state;
    knownSessions?.set(key, merged);
    setCacheVersion(version => version + 1);
    if (owner !== (runtime || 'legacy-default')) return;
    setSessions(current => {
      if (!current || state.temporary) return current;
      return current.some(item => item.id === id)
        ? current.map(item => item.id === id ? { ...item, ...merged, ...(merged.title ? {} : { title: item.title }) } : item)
        : [...current, merged];
    });
  }, [runtime, knownSessions]);
  const startSession = useCallback(async (deviceId: string, paneId: string) => {
    await createSession(deviceId, paneId);
    setAttempt(count => count + 1);
  }, [createSession]);
  const selected = sessionsOwner === runtime ? sessions : null;
  const value = useMemo<SessionsContextValue>(() => ({
    sessions: selected ?? [], remove, removedSessions: removed.current, updateSession, runtime, selectRuntime, startSession, openDeviceSession,
    loaded: sessionsOwner === runtime && loaded,
    connected,
    error,
    // A session the owner just opened from another device reads correctly while
    // that runtime's list is still in flight; the list always wins once it lands.
    byId: Object.fromEntries([...(knownSessions ?? new Map<string, AgentState>()), ...(selected ?? []).map(item => [`${runtime || 'legacy-default'}|${item.id}`, item] as const)]),
    reload: () => setAttempt(count => count + 1),
  }), [selected, sessionsOwner, loaded, error, connected, remove, updateSession, runtime, selectRuntime, startSession, openDeviceSession, knownSessions, cacheVersion]);
  return <SessionsContext.Provider value={value}>{children}</SessionsContext.Provider>;
}

export const useSessions = (): SessionsContextValue => useContext(SessionsContext);

/** The runtime that owns a pane location. A pane never stores the fallback
 *  routing, so an unbound pane resolves through the runtime the page is
 *  currently bound to — the same fallback every writer uses when it caches
 *  the session under `runtime|id`. */
export const paneRuntime = (runtime?: string | null): string => runtime || runtimeId() || 'legacy-default';

/** What a pane header says about a session. An id the owner can no longer see
 *  reports itself rather than keeping a title that no longer exists. */
export function metaFor(byId: Record<string, AgentState>, session: string | null, newTitle = 'New session', runtime = '') {
  if (!session) return { title: newTitle, status: 'idle', missing: false };
  const state = byId[`${paneRuntime(runtime)}|${session}`];
  if (!state) return { title: session, status: 'unknown', missing: true };
  return { title: state.title || newTitle, status: state.status, missing: false };
}
