import { useEffect, useRef, useState } from 'react';
import { useOrderedDevices } from './DeviceOrder';
import { authToken, watchWorkspace } from './api';
import type { Device } from './types';

// DEV fixtures use the same contract as the authenticated production registry.
export default function usePreviewDevices() {

  const [devices, setDevices] = useState<Device[] | null>(null), [error, setError] = useState('');
  const revision = useRef(0), mock = useRef(false);
  // Trusted-LAN hubs have no client key: an empty Bearer would fail rather than
  // fall through to the server's trusted-LAN owner.
  const authHeaders = (): Record<string, string> => authToken() ? { Authorization: `Bearer ${authToken()}` } : {};
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const request = ++revision.current;
      try {
        let response: Response | undefined;
        if (import.meta.env.DEV) {
          response = await fetch('/__mock/devices', { cache: 'no-store' }); mock.current = response.ok && !!response.headers.get('content-type')?.includes('application/json');
        }
        if (!mock.current) response = await fetch('/api/fleet/devices', { cache: 'no-store', headers: authHeaders() });
        if (!response) throw new Error('fleet.unable_to_load_devices');
        if (!response.ok) throw new Error('fleet.unable_to_load_devices');
        const value = await response.json();
        if (!Array.isArray(value.devices)) throw new Error('fleet.unable_to_load_devices');
        if (!cancelled && request === revision.current) { setDevices(value.devices); setError(''); }
      } catch { if (!cancelled && request === revision.current) setError('fleet.unable_to_load_devices'); }
    };
    const refresh = () => { if (document.visibilityState !== 'hidden') void load(); };
    void load();
    const stop = watchWorkspace(load, undefined, undefined, { kind: 'devices' });
    const timer = import.meta.env.DEV ? setInterval(() => { if (mock.current) refresh(); }, 10_000) : undefined;
    document.addEventListener('visibilitychange', refresh);
    return () => { cancelled = true; stop(); clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  const mutate = async (id: string, method: 'PATCH' | 'DELETE', name?: string) => {
    const response = await fetch(`${mock.current ? '/__mock/devices' : '/api/fleet/devices'}/${encodeURIComponent(id)}`, {
      method, headers: { 'content-type': 'application/json', ...authHeaders() },
      body: name === undefined ? undefined : JSON.stringify({ name }),
    });
    // A confirm-before-delete removal can still be in flight when the Hub
    // answers; the row stays listed as "removing" and retries itself.
    if (response.status === 503 && method === 'DELETE') { document.dispatchEvent(new Event('visibilitychange')); return; }
    if (!response.ok) throw new Error('fleet.unable_to_update_device_try_again');
    ++revision.current;
    setDevices(current => method === 'DELETE'
      ? current?.filter(device => device.id !== id) ?? null
      : current?.map(device => device.id === id ? { ...device, name: name as string } : device) ?? null);
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const ordered = useOrderedDevices(devices);
  return { ...ordered, error, rename: (id: string, name: string) => mutate(id, 'PATCH', name), unenroll: (id: string) => mutate(id, 'DELETE') };
}
