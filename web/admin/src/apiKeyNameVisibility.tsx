import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

export const API_KEY_NAMES_VISIBLE_KEY = 'ai-proxy-hub.admin.api-key-names-visible';
export const MASKED_API_KEY_NAME = '••••••••';

type ApiKeyNameVisibility = {
  showKeyNames: boolean;
  toggle: () => void;
  displayName: (name: string) => string;
};

const ApiKeyNameVisibilityContext = createContext<ApiKeyNameVisibility | null>(null);

function readStoredVisibility(): boolean {
  try {
    const stored = localStorage.getItem(API_KEY_NAMES_VISIBLE_KEY);
    if (stored === 'false') return false;
    if (stored === 'true') return true;
  } catch {
    // Browser storage may be disabled; the secure default is still visible.
  }
  return true;
}

function persistVisibility(visible: boolean): void {
  try {
    localStorage.setItem(API_KEY_NAMES_VISIBLE_KEY, String(visible));
  } catch {
    // Keep the in-memory setting for this session when storage is unavailable.
  }
}

export function ApiKeyNameVisibilityProvider({ children }: { children: ReactNode }) {
  const [showKeyNames, setShowKeyNames] = useState(readStoredVisibility);
  const toggle = useCallback(() => {
    setShowKeyNames((current) => {
      const next = !current;
      persistVisibility(next);
      return next;
    });
  }, []);
  const value = useMemo<ApiKeyNameVisibility>(() => ({
    showKeyNames,
    toggle,
    displayName: (name: string) => showKeyNames ? name : MASKED_API_KEY_NAME,
  }), [showKeyNames, toggle]);

  return <ApiKeyNameVisibilityContext.Provider value={value}>{children}</ApiKeyNameVisibilityContext.Provider>;
}

export function useApiKeyNameVisibility(): ApiKeyNameVisibility {
  const value = useContext(ApiKeyNameVisibilityContext);
  if (!value) throw new Error('useApiKeyNameVisibility must be used inside ApiKeyNameVisibilityProvider');
  return value;
}
