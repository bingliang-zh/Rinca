import { createContext, useCallback, useContext, useEffect, useId, useRef, type ReactNode } from 'react';
import { useBlocker } from 'react-router-dom';

const MESSAGE = 'You have unsaved changes. Leave and discard these changes?';
export const confirmDiscardChanges = (dirty: boolean) => !dirty || window.confirm(MESSAGE);

const DraftContext = createContext<((key: string, dirty: boolean) => void) | null>(null);

export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const drafts = useRef(new Set<string>());
  const register = useCallback((key: string, dirty: boolean) => {
    if (dirty) drafts.current.add(key); else drafts.current.delete(key);
  }, []);
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname && drafts.current.size > 0);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (confirmDiscardChanges(true)) blocker.proceed(); else blocker.reset();
  }, [blocker]);
  return <DraftContext.Provider value={register}>{children}</DraftContext.Provider>;
}

export function useUnsavedChanges(dirty: boolean): void {
  const register = useContext(DraftContext);
  const id = useId();
  useEffect(() => {
    register?.(id, dirty);
    const unload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    if (dirty) window.addEventListener('beforeunload', unload);
    return () => { register?.(id, false); window.removeEventListener('beforeunload', unload); };
  }, [dirty, id, register]);
}
