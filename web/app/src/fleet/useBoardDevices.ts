import { useEffect, useState } from 'react';
import { agentApi, type AgentState } from '../harness/api';
import { authToken, watchWorkspace } from './api';
import { useSessions } from './sessions';
import usePreviewDevices from './usePreviewDevices';

// Board reads are explicitly runtime-scoped and never select a runtime.
export default function useBoardDevices() {
  const { devices, error, order } = usePreviewDevices();
  const current = useSessions();
  type BoardRow = { sessions?: AgentState[]; loading?: boolean; error?: string };
  const [rows, setRows] = useState<Record<string, BoardRow>>({}), [attempt, setAttempt] = useState(0);
  const selected = current.runtime || 'managed';
  useEffect(() => {
    let cancelled = false;
    const stops = (devices ?? []).filter(device => device.online && device.id !== selected).map(device => {
      let revision = 0;
      const load = () => {
        const current = ++revision;
        void agentApi(authToken(), device.id).sessions().then(sessions => {
          if (!cancelled && current === revision) setRows(rows => ({ ...rows, [device.id]: { sessions } }));
        }).catch(() => {
          if (!cancelled && current === revision) setRows(rows => ({ ...rows, [device.id]: { error: 'fleet.unable_to_load_sessions' } }));
        });
      };
      load();
      return watchWorkspace(load, undefined, undefined, { kind: 'sessions', device: device.id });
    });
    return () => { cancelled = true; stops.forEach(stop => stop()); };
  }, [devices, selected, attempt]);
  return { order, loaded: devices !== null, error, reload: () => { setAttempt(n => n + 1); current.reload(); },
    lanes: (devices ?? []).map(device => {
      const row = device.id === selected ? { sessions: current.sessions, loading: !current.loaded,
        error: current.error ? 'fleet.unable_to_load_sessions' : '' } : rows[device.id];
      return { ...device, sessions: device.online ? (row?.sessions ?? []).filter(session => !current.removedSessions?.has(`${device.id}|${session.id}`)) : [],
        loading: device.online && (!row || !!row.loading), error: device.online ? row?.error ?? '' : '' };
    }) };
}
