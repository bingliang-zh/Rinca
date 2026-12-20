import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

/**
 * Global page-level data-loading state (DESIGN.md section 8, loading state).
 *
 * A page (e.g. `UsageView`) reports "data refresh in flight" here, and the
 * SPA's title bar renders the standard spinner in the title row. The page
 * BODY must never reserve room for a loading placeholder, so a refresh
 * cannot reflow the layout.
 */
export interface PageLoadingState {
  /** True while data for the current page is being refreshed. */
  loading: boolean;
  /** Update the page-level flag (`UsageView` reports its bundle fetch). */
  setLoading: (loading: boolean) => void;
}

const PageLoadingContext = createContext<PageLoadingState | null>(null);

export function PageLoadingProvider({ children }: { children: ReactNode }) {
  const [loading, setLoadingState] = useState(false);
  const value = useMemo<PageLoadingState>(() => ({ loading, setLoading: setLoadingState }), [loading]);
  return <PageLoadingContext.Provider value={value}>{children}</PageLoadingContext.Provider>;
}

/**
 * Page-level loading state. Degrades to an inert no-op when no
 * `PageLoadingProvider` is mounted above, so shared components may call it
 * unconditionally.
 */
export function usePageLoading(): PageLoadingState {
  const ctx = useContext(PageLoadingContext);
  if (ctx) return ctx;
  const noop = useCallback(() => undefined, []);
  return useMemo<PageLoadingState>(() => ({ loading: false, setLoading: noop }), [noop]);
}
