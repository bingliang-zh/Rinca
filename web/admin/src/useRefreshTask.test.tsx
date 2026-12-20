// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRefreshTask, useVisiblePolling } from './useRefreshTask';
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
it('coalesces in-flight refreshes into at most one trailing refresh', async () => {
  let complete!: () => void;
  const task = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; })).mockResolvedValue(undefined);
  const { result } = renderHook(() => useRefreshTask('same', task));
  let first!: Promise<void>;
  act(() => { first = result.current(); });
  await waitFor(() => expect(task).toHaveBeenCalledTimes(1));
  act(() => { void result.current(); void result.current(); void result.current(); });
  expect(task).toHaveBeenCalledTimes(1);
  await act(async () => { complete(); await first; });
  expect(task).toHaveBeenCalledTimes(2);
});
it('rejects results from an old query and after unmount', async () => {
  const owners: Array<() => boolean> = [];
  const task = async (isCurrent: () => boolean) => { owners.push(isCurrent); };
  const { result, rerender, unmount } = renderHook(({ query }) => useRefreshTask(query, task), { initialProps: { query: 'first' } });
  await act(async () => { await result.current(); });
  expect(owners[0]()).toBe(true);
  rerender({ query: 'second' });
  expect(owners[0]()).toBe(false);
  await act(async () => { await result.current(); });
  unmount();
  expect(owners[1]()).toBe(false);
});
it('pauses periodic reads while hidden and revalidates when visible', async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const task = vi.fn().mockResolvedValue(undefined);
  renderHook(() => { const refresh = useRefreshTask('poll', task); useVisiblePolling(refresh, 1000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(task).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(task).toHaveBeenCalledTimes(1);
});
