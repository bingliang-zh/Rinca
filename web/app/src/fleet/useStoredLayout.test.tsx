// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { navigatePane, normalize, pane, stepPane, strip } from './tree';
import useStoredLayout from './useStoredLayout';
const storage = vi.hoisted(() => ({ document: null as unknown, failure: null as Error | null, gate: null as Promise<void> | null }));
vi.mock('./api', () => ({
  getJSON: async () => storage.document,
  putJSON: async (_url, body) => { if (storage.failure) throw storage.failure; if (storage.gate) await storage.gate; storage.document = JSON.parse(JSON.stringify(body)); },
}));
const decode = value => value ? normalize(value.root, 'device-a') : pane('sessions');
const encode = root => ({ root: strip(root) });
it('syncs leaf history to the server document and restores it after remount', async () => {
  storage.document = null;
  const first = renderHook(() => useStoredLayout('/shell', decode, encode));
  await waitFor(() => expect(first.result.current.value).not.toBeNull());
  act(() => first.result.current.setValue(node => navigatePane(node, { view: 'rich', session: 's1', runtime: 'device-a' })));
  act(() => first.result.current.setValue(node => navigatePane(node, { view: 'rich', session: 's2', runtime: 'device-b' })));
  act(() => first.result.current.setValue(node => stepPane(node, 'back')));
  await waitFor(() => expect((storage.document as any)?.root?.history.future[0].session).toBe('s2'));
  first.unmount();
  const second = renderHook(() => useStoredLayout('/shell', decode, encode));
  await waitFor(() => expect(second.result.current.value?.session).toBe('s1'));
  expect(stepPane(second.result.current.value, 'forward')).toMatchObject({ session: 's2', runtime: 'device-b' });
  second.unmount();
});

it('exposes save failure status and keeps the last saved document', async () => {
  storage.document = null;
  storage.failure = Object.assign(new Error('HTTP 413'), { status: 413 });
  const hook = renderHook(() => useStoredLayout('/shell', decode, encode));
  await waitFor(() => expect(hook.result.current.errorStatus).toBe(413));
  expect(hook.result.current.error).toBe('Layout not saved: HTTP 413');
  expect(storage.document).toBeNull();
  storage.failure = null;
  act(() => hook.result.current.retry());
  await waitFor(() => expect(hook.result.current.error).toBeNull());
  hook.unmount();
});

it('saves the latest value even when it returns to the old value during an in-flight write', async () => {
  const original = { root: strip(pane('sessions')) };
  storage.document = original;
  const hook = renderHook(() => useStoredLayout('/shell', decode, encode));
  await waitFor(() => expect(hook.result.current.value).not.toBeNull());
  let release: () => void = () => {};
  storage.gate = new Promise<void>(resolve => { release = resolve; });
  act(() => hook.result.current.setValue(node => navigatePane(node, { view: 'devices' })));
  await new Promise(resolve => setTimeout(resolve, 400));
  act(() => hook.result.current.setValue(normalize(original.root)));
  await new Promise(resolve => setTimeout(resolve, 400));
  storage.gate = null;
  await act(async () => release());
  await waitFor(() => expect(storage.document).toEqual(original));
  hook.unmount();
});
