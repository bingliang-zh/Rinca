import { fleetRealtime, type FleetNoticeTopic, type FleetStreamError } from './realtime';

// The workspace is one React tree inside the app, so it talks to the Hub the
// same way every other app page does: /api/fleet/<surface> with the
// Bearer API key. The server scopes every read and write to that key, so no
// owner id travels in the URL and there is no CSRF token to fetch (the key is
// the credential, same as the history routes).
const BASE = '/api/fleet';

let token = '', runtime = '';
export const runtimeId = (): string => runtime;
// Old layouts without a device retain the gateway's default routing, not the latest selected device.
export const runtimeRequestId = (value: string): string => value === 'legacy-default' ? '' : value;
export const selectWorkspaceRuntime = (value: string): void => { runtime = value; };

// Set by the route component before its children render. A module value rather
// than a prop because the store hook and the session source are reached from
// panes several levels down.
export function useWorkspaceToken(value: string): void { token = value; }
export const authToken = (): string => token;
export const layoutUrl = (name: string): string => `${BASE}/${name}`;

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, {
    ...options,
    headers: { ...(options?.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  return response;
}
export const getJSON = async <T = unknown,>(url: string, signal?: AbortSignal): Promise<T> => (await request(url, { signal, cache: 'no-store' })).json() as T;
export const putJSON = (url: string, body: unknown): Promise<Response> => request(url, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const postJSON = async <T = unknown,>(url: string, body: unknown): Promise<T> =>
  (await request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as T;

/** The ready event closes the read/subscribe race on initial attach and reconnect. */
export function watchWorkspace(onChange: () => void, onError: (error: FleetStreamError) => void = () => {}, onConnected: () => void = () => {}, topic: FleetNoticeTopic = { kind: 'workspaces' }): () => void {
  return fleetRealtime(token).watchNotice(topic, {
    ready: () => { onConnected(); onChange(); }, event: onChange, end: onError,
  });
}

export const patchJSON = async <T = unknown,>(url: string, body: unknown): Promise<T> =>
  (await request(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as T;
export const deleteJSON = async <T = unknown,>(url: string): Promise<T> =>
  (await request(url, { method: 'DELETE' })).json() as T;
