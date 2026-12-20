import { useCallback, useEffect, useRef } from 'react';

/** Single-flight per query, one trailing refresh, and query/disposal ownership. */
export function useRefreshTask(query: string, task: (isCurrent: () => boolean) => Promise<void>) {
  const latest = useRef(task);
  latest.current = task;
  interface Owner { query: string; queued: boolean; disposed: boolean; promise: Promise<void> | null; }
  const state = useRef<Owner>({ query, queued: false, disposed: false, promise: null });
  if (state.current.query !== query) state.current = { query, queued: false, disposed: false, promise: null };
  const run = useCallback((): Promise<void> => {
    const owner = state.current;
    if (owner.disposed) return Promise.resolve();
    if (owner.promise) { owner.queued = true; return owner.promise; }
    const current = () => state.current === owner && !owner.disposed;
    owner.promise = Promise.resolve().then(async () => {
      do {
        owner.queued = false;
        if (!current()) return;
        await latest.current(current);
      } while (owner.queued && current() && document.visibilityState !== 'hidden');
    }).finally(() => { owner.promise = null; });
    return owner.promise;
  }, []);
  useEffect(() => {
    if (state.current.disposed) state.current = { ...state.current, disposed: false, promise: null, queued: false };
    return () => { state.current.disposed = true; state.current.queued = false; };
  }, []);
  return run;
}

export function useVisiblePolling(refresh: () => Promise<void>, intervalMs: number, active = true, query = '') {
  useEffect(() => {
    if (!active) return;
    const run = () => { if (document.visibilityState !== 'hidden') void refresh().catch(() => {}); };
    run();
    const timer = window.setInterval(run, intervalMs);
    document.addEventListener('visibilitychange', run);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', run); };
  }, [refresh, intervalMs, active, query]);
}
