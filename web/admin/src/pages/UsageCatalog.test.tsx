// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { UsageCatalog } from './UsageCatalog';
import { ApiKeyNameVisibilityProvider } from '../apiKeyNameVisibility';
import { api } from '../api';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('renders the daily usage bundle before a slow performance response', async () => {
  vi.spyOn(api, 'providers').mockResolvedValue([]);
  vi.spyOn(api, 'openAiCodexLoginStatus').mockResolvedValue({ status: 'disconnected', configured: false });
  vi.spyOn(api, 'listKeys').mockResolvedValue([]);
  vi.spyOn(api, 'daily'); vi.spyOn(api, 'recent'); vi.spyOn(api, 'perf');
  vi.spyOn(api, 'models').mockResolvedValue({ models: [], providerModels: [] });
  const perf = deferred<Awaited<ReturnType<typeof api.perf>>>();
  vi.mocked(api.daily).mockResolvedValue({
    days: 30,
    model: null,
    keyId: null,
    summary: {
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      requests: 1,
      totalRequests: 1,
      successRate: 1,
    },
    series: [],
    byKey: null,
    byModel: [],
  });
  vi.mocked(api.recent).mockResolvedValue({ rows: [], total: 0 });
  vi.mocked(api.perf).mockImplementation(() => perf.promise);

  render(<ApiKeyNameVisibilityProvider><UsageCatalog /></ApiKeyNameVisibilityProvider>);

  expect(await screen.findByText('100.0%')).toBeTruthy();
  expect(api.perf).toHaveBeenCalled();
  expect(api.providers).not.toHaveBeenCalled();
  expect(api.openAiCodexLoginStatus).not.toHaveBeenCalled();
  expect(screen.queryByText(/Last checked/)).toBeNull();
});
