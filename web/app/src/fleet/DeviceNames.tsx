import { createContext, useContext, useMemo, type ReactNode } from 'react';
import usePreviewDevices from './usePreviewDevices';
import { paneRuntime } from './sessions';

const EMPTY: Record<string, string> = {};
const Context = createContext<Record<string, string>>(EMPTY);

/* Pane headers name the device a session belongs to, but panes sit several
   levels below the registry fetch, so the resolved id→name map is shared here.
   Lives inside DeviceOrderProvider because the registry hook reads the order. */
export function DeviceNamesProvider({ children }: { children: ReactNode }) {
  const { devices } = usePreviewDevices();
  const byId = useMemo(() => Object.fromEntries((devices ?? []).map(device => [device.id, device.name])), [devices]);
  return <Context.Provider value={byId}>{children}</Context.Provider>;
}

/* Empty while the registry is loading or the runtime is not a known device,
   so callers treat the name as an optional prefix rather than a guarantee. */
export const useDeviceName = (runtime?: string | null): string => useContext(Context)[paneRuntime(runtime)] ?? '';
