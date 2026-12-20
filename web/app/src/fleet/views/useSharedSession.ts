import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { agentApi, type AgentApi, type AgentDetail, type AgentMessage, type CommandAction, type PiUiState } from '../../harness/api';
import { authToken, runtimeId, runtimeRequestId } from '../api';
import { fleetOutcomeUnknown } from '../realtime';

/* One snapshot per session for the whole page.

   A pane used to own its snapshot, so two panes showing one session kept two
   copies, opened two change streams, and refetched twice per change. The
   snapshot lives here instead and is reference counted: the first pane to show
   a session opens its stream, the last to leave closes it. A send is shared
   too, so both panes read the same busy state. What stays with the pane is
   what a pane actually is: the text being typed.

   The owner token and explicit runtime are part of the key: equal session IDs
   on different devices must never share a stream or an API client. */
type SharedState = { detail: AgentDetail | null; error: string; missing: boolean; notice: string; pending: number; connection: 'connecting' | 'disconnected' | 'live'; connectionCode?: string; outcomeUnknown: boolean; notForwarded: boolean };
type SharedEntry = {
  at: string;
  state: SharedState;
  refs: number;
  listeners: Set<() => void>;
  stop: (() => void) | null;
  closed: boolean;
  epoch: number;
  olderRequest?: AbortController;
  rejectedCursor?: string;
  cancelReads: () => void;
  reference: string;
  releaseReference: () => void;
  refresh: () => void;
};
const EMPTY: SharedState = { detail: null, error: '', missing: false, notice: '', pending: 0, connection: 'connecting', outcomeUnknown: false, notForwarded: false };
const entries = new Map<string, SharedEntry>();
const key = (token: string, device: string, id: string) => JSON.stringify([token, device, id]);

function joinPages(older: AgentMessage[], newer: AgentMessage[]): AgentMessage[] {
  const result = [...older], rest = [...newer];
  const last = result.at(-1), first = rest[0];
  if (last && first && last.id === first.id && (last.end ?? 0) >= (first.start ?? 0)) {
    rest[0] = { ...first, start: last.start, text: last.text.slice(0, Math.max(0, (first.start ?? 0) - (last.start ?? 0))) + first.text };
    result.pop();
  }
  return [...result, ...rest];
}

/* Can the loaded window be spliced continuously onto the server's newest page?

   The cursor a scrolled reader holds addresses a position in the device's
   current transcript, and a compaction or a /tree rewind rebuilds that list
   under it. Only an id range that genuinely overlaps the fresh page proves the
   window still addresses the same transcript — and then only with a
   consistent slice seam where the two copies of one message meet. Proven
   continuity justifies keeping the reader's (deeper) cursor across a refresh;
   otherwise the server's freshly minted one wins. */
function splicesOnto(current: AgentMessage[], fresh: AgentMessage[]): boolean {
  const oldest = current[0], newest = current.at(-1);
  if (!oldest || !fresh.length) return false;
  if (newest!.id === fresh[0].id) return (newest!.end ?? 0) >= (fresh[0].start ?? 0);
  return Number(newest!.id) >= Number(fresh[0].id) && Number(oldest.id) <= Number(fresh.at(-1)!.id);
}

function write(entry: SharedEntry, patch: Partial<SharedState>) {
  if (entry.closed) return;
  entry.state = { ...entry.state, ...patch };
  for (const notify of entry.listeners) notify();
}

function open(at: string, api: AgentApi, id: string) {
  const reference = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  const entry: SharedEntry = { at, state: { ...EMPTY }, refs: 0, listeners: new Set(), stop: null, closed: false, epoch: 0, reference,
    releaseReference: () => { void api.releaseReference?.(id, reference).catch(() => {}); }, refresh: () => {}, cancelReads: () => {} };
  let reading: AbortController | undefined, retry: ReturnType<typeof setTimeout> | undefined;
  let invalidated = false, subscribed = false, attempts = 0;
  let latestUi: PiUiState | undefined;
  entry.cancelReads = () => {
    entry.epoch += 1;
    reading?.abort(); reading = undefined;
    entry.olderRequest?.abort(); entry.olderRequest = undefined;
    clearTimeout(retry); retry = undefined;
    invalidated = false; latestUi = undefined; attempts = 0;
  };
  const refreshOnChange = () => {
    invalidated = true;
    if (!entry.closed && !reading && !retry && (subscribed || entry.state.connection !== 'disconnected')) void refresh();
  };
  const refresh = async () => {
    const read = new AbortController();
    reading = read; invalidated = false;
    const currentRead = () => !entry.closed && reading === read;
    const uiAtStart = latestUi;
    try {
      const next = await api.session(id, undefined, entry.reference, read.signal);
      if (!currentRead()) return;
      const current = entry.state.detail;
      if (current && current.before !== undefined && current.messages.length && next.messages.length) {
        // A disconnect can leave a large backlog between the loaded window and
        // the fresh head page. Catch the gap up to a bounded number of pages;
        // beyond that the authoritative page wins outright rather than this
        // one read chaining dozens of large requests.
        const heldTail = current.messages.at(-1)!;
        let gaps = 0;
        while (next.before && gaps < 8 && (Number(next.messages[0].id) > Number(heldTail.id) || (next.messages[0].id === heldTail.id && (next.messages[0].start ?? 0) > (heldTail.end ?? 0)))) {
          const page = await api.session(id, next.before, undefined, read.signal);
          if (!currentRead()) return;
          gaps += 1;
          next.messages = joinPages(page.messages, next.messages);
          next.before = page.before;
        }
        // A scroll-triggered page may have landed while these fetches were in
        // flight; merge against whatever the snapshot holds now.
        const loaded = entry.state.detail ?? current;
        const lastMessage = next.messages[0];
        if (splicesOnto(loaded.messages, next.messages)) {
          const prefix = loaded.messages.filter(message => Number(message.id) < Number(lastMessage.id));
          const same = loaded.messages.find(message => message.id === lastMessage.id);
          next.messages = joinPages(same ? [...prefix, same] : prefix, next.messages);
          // Continuity is proven and the reader paged deeper than this page
          // starts, so their cursor still addresses the transcript the server
          // just described. A reader already at the very beginning has no
          // cursor to keep — if the server now reports older content the
          // transcript grew older material, and the fresh cursor is the one
          // that addresses it.
          if (loaded.before !== null && loaded.before !== entry.rejectedCursor) next.before = loaded.before;
        }
        // Without continuity the authoritative page and its freshly minted
        // cursor win outright. Carrying the old cursor over would keep
        // hasOlder lit while every upward scroll against the dead cursor
        // comes back an invalid cursor — the reader ends up stranded above a
        // few messages that look like the beginning of the log but are not.
      }
      // Do not expose a stale recovery snapshot while a newer event is pending.
      if (subscribed && entry.state.connection !== 'live' && invalidated) return;
      if (latestUi && next.pi && (latestUi !== uiAtStart || !next.pi.ui || latestUi.revision > next.pi.ui.revision)) {
        next.pi = { ...next.pi, ui: latestUi };
      }
      attempts = 0;
      write(entry, { detail: next, error: '', missing: false, ...(subscribed ? { connection: 'live' } : {}) });
    } catch (error) {
      if (!currentRead()) return;
      const cause = error as Error & { status?: number; code?: string };
      write(entry, { error: cause.message, missing: cause.status === 404 && !cause.code && cause.message === 'Session not found',
        ...(subscribed ? { connection: 'disconnected' } : {}) });
      if (subscribed) retry = setTimeout(() => { retry = undefined; refreshOnChange(); }, Math.min(1000 * 2 ** attempts++, 10_000));
    } finally {
      if (reading === read) {
        reading = undefined;
        if (invalidated) refreshOnChange();
      }
    }
  };
  entry.refresh = refreshOnChange;
  refreshOnChange();
  entry.stop = api.watchSession(id, refreshOnChange, error => {
    if (entry.closed) return;
    subscribed = false; entry.cancelReads();
    write(entry, { connection: 'disconnected', connectionCode: error?.code, ...(error?.code === 'session_not_found' ? { missing: true } : {}) });
  }, ui => {
    if (entry.closed) return;
    latestUi = ui;
    if (entry.state.detail?.pi) write(entry, { detail: { ...entry.state.detail, pi: { ...entry.state.detail.pi, ui } } });
  }, () => {
    if (entry.closed) return;
    subscribed = true; entry.cancelReads();
    write(entry, { connection: 'connecting', connectionCode: undefined });
    refreshOnChange();
  });
  return entry;
}

function acquire(api: AgentApi, token: string, device: string, id: string) {
  const at = key(token, device, id);
  let entry = entries.get(at);
  if (!entry) {
    entry = open(at, api, id);
    entries.set(at, entry);
  }
  entry.refs += 1;
  return entry;
}

/* Released against the entry itself: a send that outlived its pane must not
   close the stream a later pane opened for the same session. */
function release(entry: SharedEntry) {
  if (--entry.refs > 0) return;
  if (entries.get(entry.at) === entry) entries.delete(entry.at);
  entry.closed = true;
  entry.cancelReads();
  entry.stop?.();
  entry.releaseReference();
}

export default function useSharedSession(session: string | null, onCreated?: (id: string) => void,
  onCommandAction?: (action: CommandAction) => void, onDetail?: (detail?: AgentDetail) => void, runtime?: string | null) {
  const device = runtime || runtimeId() || 'legacy-default';
  const token = authToken();
  const api = useMemo(() => agentApi(token, runtimeRequestId(device), true), [device, token]);
  const subscribe = useCallback((notify: () => void) => {
    if (!session) return () => {};
    const entry = acquire(api, token, device, session);
    entry.listeners.add(notify);
    return () => { entry.listeners.delete(notify); release(entry); };
  }, [api, token, device, session]);
  const state = useSyncExternalStore(subscribe,
    () => (session ? entries.get(key(token, device, session))?.state ?? EMPTY : EMPTY));

  const send = useCallback(async (text: string) => {
    const body = text.trim();
    if (!body) return false;
    let id = session, draft: AgentDetail | null = null;
    if (!id) {
      draft = await api.create();
      id = draft.state.id;
      onCreated?.(id);
    }
    // An existing pane owns the subscription, not its in-flight POST. Only a
    // newly created draft needs a provisional hold until the pane adopts it.
    const entry = draft ? acquire(api, token, device, id) : entries.get(key(token, device, id));
    if (!entry || (session && entry.state.connection !== 'live')) return false;
    // A draft has no snapshot yet, so seed the one the create call returned
    // rather than leaving the pane empty until the first refetch lands.
    if (draft) write(entry, { detail: draft });
    write(entry, { pending: entry.state.pending + 1, error: '', notice: '', outcomeUnknown: false, notForwarded: false });
    try {
      await api.send(id, body, []);
      return true;
    } catch (cause) {
      const unknown = fleetOutcomeUnknown(cause), notForwarded = (cause as { code?: string })?.code === 'not_forwarded';
      write(entry, { error: unknown || notForwarded ? '' : (cause instanceof Error ? cause.message : String(cause)), outcomeUnknown: unknown, notForwarded });
      entry.refresh();
      // null: the request went out but its outcome is unknown, so callers must
      // neither clear the draft nor claim the message reached Pi.
      return unknown ? null : false;
    } finally {
      write(entry, { pending: Math.max(0, entry.state.pending - 1) });
      if (draft) release(entry);
    }
  }, [api, token, device, onCreated, session]);

  const loadOlder = useCallback(async () => {
    if (!session) return;
    const entry = entries.get(key(token, device, session));
    const cursor = entry?.state.detail?.before;
    if (!entry || !cursor || entry.olderRequest || entry.state.connection !== 'live') return;
    const read = new AbortController();
    entry.olderRequest = read;
    try {
      const page = await api.session(session, cursor, undefined, read.signal);
      if (read.signal.aborted || entry.closed || !entry.state.detail || entry.state.detail.before !== cursor) return;
      entry.rejectedCursor = undefined;
      const current = entry.state.detail;
      write(entry, { detail: { ...current, messages: joinPages(page.messages, current.messages), before: page.before }, error: '' });
    } catch (cause) {
      if (entry.closed || read.signal.aborted) return;
      // A cursor the device rejects (400 invalid_request) addresses a
      // transcript it rebuilt under this pane — a compaction or a /tree
      // rewind between pages. Retrying the same cursor strands upward scroll
      // forever, so heal instead: refetch the authoritative page, which
      // carries a cursor the device just minted, and clear the stale page's
      // error banner. If a change event raced a newer snapshot in, its own
      // cursor state is current and the stale heal result is dropped.
      if ((cause as { status?: number })?.status === 400) {
        entry.rejectedCursor = cursor;
        entry.refresh();
        return;
      }
      write(entry, { error: cause instanceof Error ? cause.message : String(cause) });
    }
    finally { if (entry.olderRequest === read) entry.olderRequest = undefined; }
  }, [api, token, device, session]);

  const executeCommand = useCallback(async (text: string) => {
    if (!session) return;
    const entry = entries.get(key(token, device, session));
    if (!entry || entry.state.connection !== 'live') return;
    write(entry, { pending: entry.state.pending + 1, error: '', notice: '', outcomeUnknown: false, notForwarded: false });
    const epoch = entry.epoch;
    try {
      const { action, detail } = await api.executeCommand(session, text);
      if (entry.closed) return;
      if (detail && entry.epoch === epoch && entry.state.connection === 'live') {
        onDetail?.(detail);
        if (detail.state?.id && detail.state.id !== session) onCreated?.(detail.state.id);
        else write(entry, { detail });
      }

      if (action.kind === 'notice') write(entry, { notice: action.text });
      if (action.kind === 'copy' && action.text) await navigator.clipboard.writeText(action.text);
      if (action.kind === 'control') {
        await api.control(session, action.action);
        const detail = await api.session(session);
        if (entry.epoch === epoch && entry.state.connection === 'live') write(entry, { detail });
        else entry.refresh();
      }
      if (action.kind === 'new') {
        const created = await api.create();
        if (!entry.closed) onCreated?.(created.state.id);
      }
      onCommandAction?.(action);
    } catch (cause) {
      const unknown = fleetOutcomeUnknown(cause), notForwarded = (cause as { code?: string })?.code === 'not_forwarded';
      write(entry, { error: unknown || notForwarded ? '' : (cause instanceof Error ? cause.message : String(cause)), outcomeUnknown: unknown, notForwarded });
      entry.refresh();
    } finally {
      write(entry, { pending: Math.max(0, entry.state.pending - 1) });
    }
  }, [api, token, device, onCommandAction, onCreated, onDetail, session]);

  const markUnknown = useCallback(() => {
    const entry = session && entries.get(key(token, device, session));
    if (entry) { write(entry, { outcomeUnknown: true }); entry.refresh(); }
  }, [token, device, session]);

  return { ...state, send, executeCommand, loadOlder, markUnknown };
}
