// Invalidation contains no catalog data: each subscriber reloads its own
// authenticated projection. Periodic revalidation also covers other devices.
const EVENT = 'hub:catalog-changed';
const SOURCE_ID = createSourceId();

function createSourceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface CatalogWatchOptions {
  periodic?: boolean;
  debounceMs?: number;
}

export function notifyCatalogChanged(options: { local?: boolean } = {}): void {
  if (options.local !== false) window.dispatchEvent(new Event(EVENT));
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(EVENT);
    channel.postMessage({ type: 'invalidate', source: SOURCE_ID });
    channel.close();
  }
}

export function watchCatalogChanges(refresh: () => void | Promise<void>, options: CatalogWatchOptions = {}): () => void {
  let disposed = false;
  let running = false;
  let queued = false;
  let debounceTimer: number | null = null;
  const debounceMs = options.debounceMs ?? 25;

  const runRefresh = () => {
    debounceTimer = null;
    if (disposed || document.visibilityState === 'hidden') return;
    running = true;
    Promise.resolve()
      .then(refresh)
      .catch(() => {})
      .finally(() => {
        running = false;
        if (queued) {
          queued = false;
          scheduleVisibleRefresh();
        }
      });
  };
  const scheduleVisibleRefresh = () => {
    if (disposed || document.visibilityState === 'hidden') return;
    if (running) {
      queued = true;
      return;
    }
    if (debounceTimer !== null) return;
    debounceTimer = window.setTimeout(runRefresh, debounceMs);
  };
  const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(EVENT) : null;
  if (channel) {
    channel.onmessage = (event) => {
      const data = event.data;
      if (data && typeof data === 'object' && data.type === 'invalidate' && data.source === SOURCE_ID) return;
      scheduleVisibleRefresh();
    };
  }
  window.addEventListener(EVENT, scheduleVisibleRefresh);
  window.addEventListener('focus', scheduleVisibleRefresh);
  window.addEventListener('online', scheduleVisibleRefresh);
  document.addEventListener('visibilitychange', scheduleVisibleRefresh);
  const timer = options.periodic === false ? null : window.setInterval(scheduleVisibleRefresh, 30_000);
  return () => {
    disposed = true;
    channel?.close();
    if (timer !== null) window.clearInterval(timer);
    if (debounceTimer !== null) window.clearTimeout(debounceTimer);
    window.removeEventListener(EVENT, scheduleVisibleRefresh);
    window.removeEventListener('focus', scheduleVisibleRefresh);
    window.removeEventListener('online', scheduleVisibleRefresh);
    document.removeEventListener('visibilitychange', scheduleVisibleRefresh);
  };
}
