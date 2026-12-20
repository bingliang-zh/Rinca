import { afterEach, expect, it, vi } from 'vitest';
import { putJSON } from './api';

afterEach(() => vi.unstubAllGlobals());
it('preserves the HTTP status when the workspace save is rejected', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 413 }));
  await expect(putJSON('/api/fleet/shell', {})).rejects.toMatchObject({
    message: 'HTTP 413', status: 413,
  });
});
