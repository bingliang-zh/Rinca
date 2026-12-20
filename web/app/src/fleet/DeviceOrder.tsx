import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import useStoredLayout from './useStoredLayout';
import { layoutUrl } from './api';
import type { Device, DeviceOrderStore } from './types';

const EMPTY: string[] = [];
const Context = createContext<DeviceOrderStore>({ ids: EMPTY, ready: false, error: null, retry: () => {}, move: () => false });
const decode = (raw: unknown) => ({ ids: [...new Set(Array.isArray((raw as { ids?: unknown })?.ids)
  ? (raw as { ids: unknown[] }).ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : [])] });

// Apply a preference only to authorized registry entries, never to runtime routing.
export function orderDevices<T extends Device>(devices: T[], ids: string[]): T[] {
  const byId = new Map(devices.map(device => [device.id, device]));
  const ordered: T[] = [];
  for (const id of ids) {
    const device = byId.get(id);
    if (!device) continue;
    ordered.push(device);
    byId.delete(id);
  }
  return [...ordered, ...byId.values()];
}

export function moveDevice<T extends Device>(devices: T[], source: string, target: string, after: boolean): string[] | null {
  const ids = devices.map(device => device.id);
  if (source === target || !ids.includes(source) || !ids.includes(target)) return null;
  const next = ids.filter(id => id !== source);
  next.splice(next.indexOf(target) + (after ? 1 : 0), 0, source);
  return next.every((id, index) => id === ids[index]) ? null : next;
}

// This provider lives above runtime-scoped sessions so every mounted view shares it.
export function DeviceOrderProvider({ children }: { children: ReactNode }) {
  const { value, setValue, error, retry } = useStoredLayout<{ ids: string[] } | null>(layoutUrl('devices-order'), decode);
  const move = useCallback((devices: Device[], source: string, target: string, after: boolean) => {
    if (value === null) return false;
    const next = moveDevice(orderDevices(devices, value.ids), source, target, after);
    if (!next) return false;
    setValue({ ids: next });
    return true;
  }, [value, setValue]);
  const store = useMemo(() => ({ ids: value?.ids ?? EMPTY, ready: value !== null,
    error, retry, move }), [value, error, retry, move]);
  return <Context.Provider value={store}>{children}</Context.Provider>;
}

export function useDeviceOrder(): DeviceOrderStore {
  return useContext(Context);
}

export function useOrderedDevices<T extends Device>(devices: T[] | null) {
  const order = useDeviceOrder();
  const ordered = useMemo(() => devices === null ? null : orderDevices(devices, order.ids), [devices, order.ids]);
  return { devices: ordered, order };
}
