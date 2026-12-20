import { useEffect, useRef, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { getJSON, postJSON, watchWorkspace } from './api';
import { layoutChanges, type LayoutChange } from './layoutChanges';

type Snapshot<T> = { value: T | null; error: string | null; errorStatus?: number; disconnected: boolean };
type Pending = { changes: LayoutChange[] };
type Codec<T> = { decode: (value: unknown) => T; encode: (value: T) => unknown };

/** One FIFO of guarded transactions; remote snapshots never replace unsaved edits. */
class LayoutStore<T> {
  private snapshot: Snapshot<T> = { value: null, error: null, disconnected: false };
  private listeners = new Set<() => void>();
  private pending: Pending[] = [];
  private saved: unknown = null;
  private clientId = globalThis.crypto?.randomUUID?.() ?? `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  private sequence = 1;
  private sending = false;
  private read?: AbortController;
  private running = false;
  private needsRead = false;
  private watchReady = true;
  private generation = 0;
  private stopWatch: (() => void) | undefined;
  private cleanup: (() => void) | undefined;
  constructor(private url: string, private codecs: () => Codec<T>, private workspace: string) {}
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  getSnapshot = () => this.snapshot;
  private update(patch: Partial<Snapshot<T>>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const notify of this.listeners) notify();
  }
  private queue(before: unknown, after: unknown) {
    const changes = layoutChanges(before, after);
    if (changes.length) this.pending.push({ changes });
  }
  start = () => {
    this.cleanup?.();
    this.running = true;
    const warn = (event: BeforeUnloadEvent) => {
      if (this.pending.length || this.sending) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('beforeunload', warn);
    this.stopWatch = watchWorkspace(() => { this.needsRead = true; void this.refresh(); },
      () => { this.watchReady = false; this.read?.abort(); this.read = undefined; this.needsRead = true; this.update({ disconnected: true }); },
      () => { this.watchReady = true; if (this.snapshot.error) this.update({ disconnected: false }); }, { kind: 'layout', workspace: this.workspace });
    this.needsRead = true;
    void this.refresh(); void this.drain();
    this.cleanup = () => {
      this.running = false; this.read?.abort(); this.read = undefined;
      this.stopWatch?.(); window.removeEventListener('beforeunload', warn);
    };
    return () => this.cleanup?.();
  };
  hasPending = () => this.pending.length > 0 || this.sending;
  setValue: Dispatch<SetStateAction<T | null>> = update => {
    const previous = this.snapshot.value;
    if (previous === null) return;
    const value = typeof update === 'function' ? (update as (old: T | null) => T | null)(previous) : update;
    if (value === null || value === previous) return;
    const before = this.codecs().encode(previous), after = this.codecs().encode(value);
    this.generation += 1;
    this.update({ value });
    if (this.snapshot.errorStatus === 413 && !this.sending) {
      this.pending = [];
      this.queue(this.saved, after);
      this.update({ error: null, errorStatus: undefined });
    } else this.queue(before, after);
    if (!this.snapshot.error) void this.drain();
  };
  private async drain() {
    if (!this.running || this.sending || !this.pending.length || this.snapshot.error) return;
    this.sending = true;
    const current = this.pending[0];
    try {
      const result = await postJSON<{ document: unknown }>(`${this.url}/transactions`,
        { clientId: this.clientId, sequence: this.sequence, changes: current.changes });
      this.saved = result.document;
      this.pending.shift(); this.sequence += 1;
      this.update({ error: null, errorStatus: undefined });
      if (!this.pending.length) {
        this.generation += 1;
        this.update({ value: this.codecs().decode(result.document) });
      }
    } catch (cause) {
      const error = cause as Error & { status?: number };
      this.update({ error: `Layout not saved: ${error.message}`, errorStatus: error.status, ...(this.watchReady ? { disconnected: false } : {}) });
    } finally {
      this.sending = false;
    }
    if (!this.snapshot.error && this.pending.length) void this.drain();
    else if (!this.pending.length && this.needsRead) void this.refresh();
  }
  private async refresh() {
    if (!this.running || !this.watchReady || !this.needsRead || this.pending.length || this.sending || this.read) return;
    const read = new AbortController(), initializing = this.snapshot.value === null;
    this.read = read; this.needsRead = false;
    const generation = this.generation;
    try {
      const raw = await getJSON(this.url, read.signal);
      if (read.signal.aborted) return;
      if (this.needsRead || this.pending.length || this.sending || generation !== this.generation) this.needsRead = true;
      else {
        const value = this.codecs().decode(raw);
        this.saved = raw;
        this.update({ value, error: null, errorStatus: undefined, disconnected: false });
        if (initializing) this.queue(raw, this.codecs().encode(value));
      }
    } catch (cause) {
      if (read.signal.aborted) return;
      this.needsRead = true;
      this.update({ error: `${initializing ? 'Could not load' : 'Could not refresh'} layout: ${(cause as Error).message}`, disconnected: false });
    } finally {
      if (this.read === read) this.read = undefined;
    }
    if (this.pending.length) void this.drain();
    else if (this.needsRead && !this.snapshot.error) void this.refresh();
  }
  retry = () => {
    this.update({ error: null, errorStatus: undefined });
    if (this.pending.length) void this.drain();
    else { this.needsRead = true; void this.refresh(); }
  };
  discard = async () => {
    if (this.sending || ![409, 413].includes(this.snapshot.errorStatus ?? 0)) return;
    const generation = this.generation;
    try {
      const raw = await getJSON(this.url);
      if (this.generation !== generation || this.sending) return;
      this.pending = []; this.saved = raw; this.needsRead = false; this.generation += 1;
      const value = this.codecs().decode(raw);
      this.update({ value, error: null, errorStatus: undefined });
      this.queue(raw, this.codecs().encode(value));
      void this.drain();
    } catch (cause) { this.update({ error: `Could not reload layout: ${(cause as Error).message}` }); }
  };
}

export default function useSyncedLayout<T>(url: string, decode: (value: unknown) => T, encode: (value: T) => unknown = value => value, workspace = '') {
  const codecs = useRef({ decode, encode });
  codecs.current = { decode, encode };
  const store = useRef<LayoutStore<T> | null>(null);
  if (!store.current) store.current = new LayoutStore(url, () => codecs.current, workspace);
  useEffect(() => store.current!.start(), []);
  const state = useSyncExternalStore(store.current.subscribe, store.current.getSnapshot);
  return { ...state, setValue: store.current.setValue, retry: store.current.retry, discard: store.current.discard, hasPending: store.current.hasPending };
}
