// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor, act } from '@testing-library/react';
import useBoardDevices from './useBoardDevices';
const read = vi.hoisted(() => vi.fn());
vi.mock('../harness/api', () => ({ agentApi: (_, runtime) => ({ sessions: (opts) => read(runtime, opts) }) }));
let devices = [ { id: 'managed', online: true }, { id: 'remote', online: true }, { id: 'off', online: false } ];
vi.mock('./usePreviewDevices', () => ({ default: () => ({ devices }) }));
vi.mock('./sessions', () => ({ useSessions: () => ({ runtime: '', loaded: true,
  sessions: [{ id: 'local' }], reload: () => {} }) }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  devices = [ { id: 'managed', online: true }, { id: 'remote', online: true }, { id: 'off', online: false } ];
});
it('isolates remote read failures and retries without querying offline or selected runtimes', async () => {
  read.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce([{ id: 'remote-session' }]);
  const { result } = renderHook(useBoardDevices);
  await waitFor(() => expect(result.current.lanes[1].error).toBe('fleet.unable_to_load_sessions'));
  expect(result.current.lanes[0].sessions).toEqual([{ id: 'local' }]);
  expect(result.current.lanes[2].sessions).toEqual([]);
  expect(read.mock.calls.map(call => call[0])).toEqual(['remote']);
  act(() => result.current.reload());
  await waitFor(() => expect(result.current.lanes[1].sessions).toEqual([{ id: 'remote-session' }]));
  expect(result.current.lanes[1].error).toBe('');
});

it('does not refetch when devices array reference changes with identical online device IDs', async () => {
  read.mockResolvedValue([{ id: 's1' }]);
  const { rerender } = renderHook(useBoardDevices);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  // Replace devices with a new array reference carrying the same online IDs.
  devices = [ { id: 'managed', online: true }, { id: 'remote', online: true }, { id: 'off', online: false } ];
  rerender();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(read).toHaveBeenCalledTimes(1);
});

it('publishes progressive pages before the full paginated list finishes', async () => {
  let finishPage2!: (value: unknown) => void;
  read.mockImplementationOnce((_runtime, opts) => {
    opts?.onPage?.([{ id: 'page-1' }]);
    return new Promise(resolve => { finishPage2 = resolve; });
  });
  const { result } = renderHook(useBoardDevices);
  await waitFor(() => expect(result.current.lanes[1].sessions).toEqual([{ id: 'page-1' }]));
  act(() => finishPage2([{ id: 'page-1' }, { id: 'page-2' }]));
  await waitFor(() => expect(result.current.lanes[1].sessions).toEqual([{ id: 'page-1' }, { id: 'page-2' }]));
});
