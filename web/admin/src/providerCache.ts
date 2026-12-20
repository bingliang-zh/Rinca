import type { ProviderInfo } from './api';

const PROVIDER_CACHE_KEY = 'ai-proxy-hub.admin.provider-diagnostics.v1';
const PROVIDER_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface ProviderCacheRecord {
  savedAt: number;
  providers: ProviderInfo[];
}

type ProviderCacheStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function browserSessionStorage(): ProviderCacheStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function readProviderDiagnosticsCache(
  storage: ProviderCacheStorage | null = browserSessionStorage(),
  now = Date.now(),
): ProviderInfo[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(PROVIDER_CACHE_KEY);
    if (!raw) return [];
    const record = JSON.parse(raw) as Partial<ProviderCacheRecord>;
    if (!Array.isArray(record.providers) || typeof record.savedAt !== 'number') return [];
    if (now - record.savedAt > PROVIDER_CACHE_MAX_AGE_MS) return [];
    return record.providers.filter((provider): provider is ProviderInfo => (
      !!provider && typeof provider === 'object' && typeof provider.id === 'string' && typeof provider.name === 'string'
    ));
  } catch {
    return [];
  }
}

export function writeProviderDiagnosticsCache(
  providers: ProviderInfo[],
  storage: ProviderCacheStorage | null = browserSessionStorage(),
  now = Date.now(),
): void {
  if (!storage) return;
  try {
    const record: ProviderCacheRecord = { savedAt: now, providers };
    storage.setItem(PROVIDER_CACHE_KEY, JSON.stringify(record));
  } catch {
    // Storage can be unavailable or full; the live API remains authoritative.
  }
}

export function clearProviderDiagnosticsCache(storage: ProviderCacheStorage | null = browserSessionStorage()): void {
  try { storage?.removeItem(PROVIDER_CACHE_KEY); } catch { /* best effort */ }
}
