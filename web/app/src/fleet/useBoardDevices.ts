import { useEffect, useState } from 'react';
import { agentApi, type AgentState } from '../harness/api';
import { authToken, watchWorkspace } from './api';
import { useSessions } from './sessions';
import usePreviewDevices from './usePreviewDevices';

type BoardRow = { sessions?: AgentState[]; loading?: boolean; error?: string };

// Cross-mount stale-while-revalidate cache so re-opening Sessions/Kanban
// renders immediately while background refreshes run.
const cachedBoardSessions = new Map<string, AgentState[]>();
const cacheKey = (token: string, deviceId: string) => `${token}|${deviceId}`;

// Board reads are explicitly runtime-scoped and never select a runtime.
export default function useBoardDevices() {
  const { devices, error, order } = usePreviewDevices();
  const current = useSessions();
  const [rows, setRows] = useState<Record<string, BoardRow>>({});
  const [attempt, setAttempt] = useState(0);
  const selected = current.runtime || 'managed';
  const onlineIds = (devices ?? [])
    .filter(device => device.online && device.id !== selected)
    .map(device => device.id)
    .sort();
  const onlineKey = onlineIds.join('\0');

  useEffect(() => {
    if (!onlineKey) return;
    let cancelled = false;
    const token = authToken();
    const deviceIds = onlineKey.split('\0');
    const controllers = new Map<string, AbortController>();
    const stops = deviceIds.map(deviceId => {
      let revision = 0;
      const load = () => {
        const rev = ++revision;
        controllers.get(deviceId)?.abort();
        const controller = new AbortController();
        controllers.set(deviceId, controller);
        const publish = (sessions: AgentState[]) => {
          if (cancelled || rev !== revision) return;
          cachedBoardSessions.set(cacheKey(token, deviceId), sessions);
          setRows(prev => ({ ...prev, [deviceId]: { sessions } }));
        };
        void agentApi(token, deviceId).sessions({ signal: controller.signal, onPage: publish })
          .then(publish)
          .catch(() => {
            if (!cancelled && rev === revision && !controller.signal.aborted) {
              setRows(prev => ({ ...prev, [deviceId]: { error: 'fleet.unable_to_load_sessions' } }));
            }
          });
      };
      load();
      return watchWorkspace(load, undefined, undefined, { kind: 'sessions', device: deviceId });
    });
    return () => {
      cancelled = true;
      controllers.forEach(controller => controller.abort());
      stops.forEach(stop => stop());
    };
  }, [onlineKey, selected, attempt]);

  const token = authToken();
  return { order, loaded: devices !== null, error, reload: () => { setAttempt(n => n + 1); current.reload(); },
    lanes: (devices ?? []).map(device => {
      const cached = cachedBoardSessions.get(cacheKey(token, device.id));
      const row = device.id === selected
        ? { sessions: current.sessions, loading: !current.loaded, error: current.error ? 'fleet.unable_to_load_sessions' : '' }
        : (rows[device.id] ?? (cached ? { sessions: cached, loading: false } : undefined));
      return { ...device, sessions: device.online ? (row?.sessions ?? []).filter(session => !current.removedSessions?.has(`${device.id}|${session.id}`)) : [],
        loading: device.online && (!row || !!row.loading), error: device.online ? row?.error ?? '' : '' };
    }) };
}
