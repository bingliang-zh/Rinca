// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, renderHook, waitFor, act } from '@testing-library/react';
import useBoardDevices from './useBoardDevices';
const read = vi.hoisted(() => vi.fn());
vi.mock('../harness/api', () => ({ agentApi: (_, runtime) => ({ sessions: () => read(runtime) }) }));
const devices = [ { id: 'managed', online: true }, { id: 'remote', online: true }, { id: 'off', online: false } ];
vi.mock('./usePreviewDevices', () => ({ default: () => ({ devices }) }));
vi.mock('./sessions', () => ({ useSessions: () => ({ runtime: '', loaded: true,
  sessions: [{ id: 'local' }], reload: () => {} }) }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
it('isolates remote read failures and retries without querying offline or selected runtimes', async () => {
  read.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce([{ id: 'remote-session' }]);
  const { result } = renderHook(useBoardDevices);
  await waitFor(() => expect(result.current.lanes[1].error).toBe('fleet.unable_to_load_sessions'));
  expect(result.current.lanes[0].sessions).toEqual([{ id: 'local' }]);
  expect(result.current.lanes[2].sessions).toEqual([]);
  expect(read.mock.calls).toEqual([['remote']]);
  act(() => result.current.reload());
  await waitFor(() => expect(result.current.lanes[1].sessions).toEqual([{ id: 'remote-session' }]));
  expect(result.current.lanes[1].error).toBe('');
});
