import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useRefreshTask } from './useRefreshTask';
import { readFailed, readSucceeded, type ReadState } from './components/common/ReadIndicator';

interface RuntimeState {
  trustedLanMode: boolean | null;
  readState: ReadState;
  refresh: () => Promise<void>;
}
const RuntimeContext = createContext<RuntimeState>({ trustedLanMode: null, readState: {}, refresh: async () => {} });
export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [trustedLanMode, setMode] = useState<boolean | null>(null);
  const [readState, setReadState] = useState<ReadState>({});
  const refresh = useRefreshTask('runtime', async isCurrent => {
    try {
      const response = await fetch('/health', { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not read runtime status.');
      const runtime: { accessMode?: string } = await response.json();
      if (isCurrent()) { setMode(runtime.accessMode === 'trusted-lan'); setReadState(readSucceeded()); }
    } catch (error) { if (isCurrent()) setReadState(previous => readFailed(previous, error)); }
  });
  useEffect(() => { void refresh(); }, [refresh]);
  return <RuntimeContext.Provider value={{ trustedLanMode, readState, refresh }}>{children}</RuntimeContext.Provider>;
}
export const useRuntime = () => useContext(RuntimeContext);
