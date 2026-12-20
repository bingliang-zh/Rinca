// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RuntimeProvider, useRuntime } from './runtime';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('shares runtime state and preserves confirmed mode after a failed refresh', async () => {
  const fetcher = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ accessMode: 'trusted-lan' }) })
    .mockRejectedValue(new Error('offline'));
  vi.stubGlobal('fetch', fetcher);
  const { result } = renderHook(() => [useRuntime(), useRuntime()], { wrapper: RuntimeProvider });
  await waitFor(() => expect(result.current[0].readState.error).toBe('offline'));
  expect(result.current[0].trustedLanMode).toBeNull();
  expect(result.current[0]).toBe(result.current[1]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => { await result.current[0].refresh(); });
  expect(result.current[0].trustedLanMode).toBe(true);
  const checkedAt = result.current[0].readState.checkedAt;
  expect(checkedAt).toBeTruthy();
  await act(async () => { await result.current[0].refresh(); });
  expect(result.current[0]).toMatchObject({ trustedLanMode: true, readState: { checkedAt, error: 'offline' } });
});
