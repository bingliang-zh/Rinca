// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import usePreviewDevices from './usePreviewDevices';
vi.mock('./api', () => ({ authToken: () => '', watchWorkspace: () => () => {} }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function List() { const { devices } = usePreviewDevices(); return <output>{devices?.length ?? 'unavailable'}</output>; }
it('refreshes mock device counts without exposing mock requests in production', async () => {
  const fetch = vi.fn().mockResolvedValueOnce({ ok: true, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ devices: [{ id: 'one' }] }) })
    .mockResolvedValueOnce({ ok: true, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ devices: [] }) });
  vi.stubEnv('DEV', true);
  vi.stubGlobal('fetch', fetch);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const ui = render(<List />);
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('1'));
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('0'));
  ui.unmount(); fetch.mockClear(); fetch.mockResolvedValue({ ok: true, json: async () => ({ devices: [] }) }); vi.stubEnv('DEV', false);
  const production = render(<List />);
  await waitFor(() => expect(production.getByRole('status').textContent).toBe('0'));
  expect(fetch).toHaveBeenCalledWith('/api/fleet/devices', expect.anything());
  expect(fetch).not.toHaveBeenCalledWith('/__mock/devices', expect.anything());
});
