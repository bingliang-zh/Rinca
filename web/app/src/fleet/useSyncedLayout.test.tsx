// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import useSyncedLayout from './useSyncedLayout';

type Doc = { root: { a: { type: string; id: string; view: string }; b: { type: string; id: string; view: string } } };
const backend = vi.hoisted(() => ({ doc: null as Doc | null, commits: 0, reject: 0, gate: null as Promise<void> | null, listeners: new Set<() => void>(), end: null as (() => void) | null, ready: null as (() => void) | null, read: null as (() => Promise<Doc | null>) | null }));
vi.mock('./api', () => ({
  getJSON: async () => backend.read ? backend.read() : structuredClone(backend.doc),
  postJSON: async (_url: string, tx: { changes: Array<{ path: string[]; before: { value: unknown }; after: { value: unknown } }> }) => {
    if (backend.gate) await backend.gate;
    if (backend.reject) throw Object.assign(new Error(`HTTP ${backend.reject}`), { status: backend.reject });
    const copy = structuredClone(backend.doc) as Doc;
    for (const change of tx.changes) {
      let parent: any = copy;
      for (const key of change.path.slice(0, -1)) parent = parent[key];
      const key = change.path.at(-1)!;
      if (JSON.stringify(parent[key]) !== JSON.stringify(change.before.value)) throw Object.assign(new Error('Conflict'), { status: 409 });
      parent[key] = structuredClone(change.after.value);
    }
    backend.doc = copy; backend.commits++;
    for (const listener of backend.listeners) listener();
    return { document: copy };
  },
  watchWorkspace: (listener: () => void, end: () => void, ready: () => void) => { backend.end = end; backend.ready = () => { ready(); listener(); }; backend.listeners.add(listener); return () => backend.listeners.delete(listener); },
}));
const initial = (): Doc => ({ root: { a: { type: 'pane', id: 'a', view: 'sessions' }, b: { type: 'pane', id: 'b', view: 'devices' } } });
const decode = (raw: unknown) => raw as Doc;
it('keeps a conflicting local edit until the user explicitly reloads', async () => {
  backend.doc = initial(); backend.reject = 0;
  const ui = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(ui.result.current.value).toEqual(backend.doc));
  backend.reject = 409;
  act(() => ui.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'rich' } } })));
  await waitFor(() => expect(ui.result.current.errorStatus).toBe(409));
  expect(ui.result.current.value?.root.a.view).toBe('rich');
  await act(async () => { await ui.result.current.discard(); });
  expect(ui.result.current.value?.root.a.view).toBe('sessions');
  ui.unmount(); backend.reject = 0;
});
it('merges independent pane transactions and delivers both updates to both clients', async () => {
  backend.doc = initial(); backend.reject = 0;
  const a = renderHook(() => useSyncedLayout('/shell', decode));
  const b = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(a.result.current.value && b.result.current.value).toBeTruthy());
  let release: () => void = () => {};
  backend.gate = new Promise<void>(resolve => { release = resolve; });
  act(() => a.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'kanban' } } })));
  backend.gate = null;
  act(() => b.result.current.setValue(old => ({ root: { ...old!.root, b: { ...old!.root.b, view: 'sessions' } } })));
  await waitFor(() => expect(backend.doc?.root.b.view).toBe('sessions'));
  await act(async () => release());
  await waitFor(() => expect(a.result.current.value?.root).toMatchObject({ a: { view: 'kanban' }, b: { view: 'sessions' } }));
  await waitFor(() => expect(b.result.current.value?.root).toMatchObject({ a: { view: 'kanban' }, b: { view: 'sessions' } }));
  a.unmount(); b.unmount();
});
it('preserves a same-leaf conflict instead of overwriting the first commit', async () => {
  backend.doc = initial(); backend.reject = 0;
  const a = renderHook(() => useSyncedLayout('/shell', decode));
  const b = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(a.result.current.value && b.result.current.value).toBeTruthy());
  let release: () => void = () => {};
  backend.gate = new Promise<void>(resolve => { release = resolve; });
  act(() => a.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'kanban' } } })));
  backend.gate = null;
  act(() => b.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'rich' } } })));
  await waitFor(() => expect(backend.doc?.root.a.view).toBe('rich'));
  await act(async () => release());
  await waitFor(() => expect(a.result.current.errorStatus).toBe(409));
  expect(a.result.current.value?.root.a.view).toBe('kanban');
  expect(backend.doc?.root.a.view).toBe('rich');
  a.unmount(); b.unmount();
});
it('does not lose a return to the saved state while a write is in flight', async () => {
  backend.doc = initial(); backend.reject = 0; backend.commits = 0;
  const a = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(a.result.current.value).toBeTruthy());
  let release: () => void = () => {};
  backend.gate = new Promise<void>(resolve => { release = resolve; });
  act(() => a.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'kanban' } } })));
  act(() => a.result.current.setValue(initial()));
  backend.gate = null;
  await act(async () => release());
  await waitFor(() => { expect(backend.commits).toBe(2); expect(backend.doc).toEqual(initial()); });
  a.unmount();
});

it('allows reducing an oversized local edit and then saves it', async () => {
  backend.doc = initial(); backend.reject = 413;
  const ui = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(ui.result.current.value).toBeTruthy());
  act(() => ui.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'oversized' } } })));
  await waitFor(() => expect(ui.result.current.errorStatus).toBe(413));
  backend.reject = 0;
  act(() => ui.result.current.setValue(old => ({ root: { ...old!.root, a: { ...old!.root.a, view: 'rich' } } })));
  await waitFor(() => expect(backend.doc?.root.a.view).toBe('rich'));
  expect(ui.result.current.error).toBeNull();
  ui.unmount();
});

it('keeps the layout covered until a current recovery read completes', async () => {
  backend.doc = initial();
  const ui = renderHook(() => useSyncedLayout('/shell', decode));
  await waitFor(() => expect(ui.result.current.value).toBeTruthy());
  let resolveRead: (doc: Doc | null) => void = () => {};
  backend.read = () => new Promise(resolve => { resolveRead = resolve; });
  act(() => { backend.end!(); backend.ready!(); });
  expect(ui.result.current.disconnected).toBe(true);
  backend.doc = initial(); backend.doc.root.a.view = 'latest';
  act(() => { for (const listener of backend.listeners) listener(); });
  backend.read = null;
  await act(async () => resolveRead(initial()));
  await waitFor(() => expect(ui.result.current.disconnected).toBe(false));
  expect(ui.result.current.value?.root.a.view).toBe('latest');
  ui.unmount();
});
