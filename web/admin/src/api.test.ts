// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  preflightWebSocketUrl,
  type AdminPreflightJobSnapshot,
  type PreflightReport,
} from './api';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('admin API wrapper', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([])));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses cached provider diagnostics by default', async () => {
    await api.providers();

    expect(fetch).toHaveBeenCalledWith('/admin/api/providers', {
      credentials: 'include',
      redirect: 'manual',
    });
  });

  it('uses the CSRF-protected provider detection action', async () => {
    await api.detectProviders();

    expect(fetch).toHaveBeenLastCalledWith('/admin/api/providers/detect', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': undefined,
      },
      body: '{}',
      redirect: 'manual',
    });
  });

  it('queries recent request pages with days, model, key and pagination', async () => {
    await api.recent({ days: 30, limit: 20, offset: 0 });
    expect(fetch).toHaveBeenCalledWith('/admin/api/stats/recent?days=30&limit=20&offset=0', {
      credentials: 'include',
      redirect: 'manual',
    });

    vi.mocked(fetch).mockClear();
    await api.recent({ days: 7, model: 'gpt-5.6-luna', keyId: 'key_1' });
    expect(fetch).toHaveBeenCalledWith('/admin/api/stats/recent?days=7&model=gpt-5.6-luna&keyId=key_1', {
      credentials: 'include',
      redirect: 'manual',
    });
  });

  it('queries the lightweight usage model list with its scope', async () => {
    await api.models({ days: 30, surface: 'llm' });

    expect(fetch).toHaveBeenCalledWith('/admin/api/stats/models?days=30&surface=llm', {
      credentials: 'include',
      redirect: 'manual',
    });
  });

  it('reads and starts the SQL-backed preflight job through the expected endpoints', async () => {
    const report: PreflightReport = {
      profiles: { 'self-host': 'full', 'openai-codex': 'quick', copilot: 'quick' },
      startedAt: '2026-08-10T00:00:00.000Z',
      completedAt: '2026-08-10T00:00:00.010Z',
      durationMs: 10,
      status: 'pass',
      summary: { pass: 1, warning: 0, fail: 0, skipped: 0 },
      checks: [{ id: 'core.database', group: 'Core', label: 'Database', status: 'pass', reason: 'ok', durationMs: 1 }],
    };
    const snapshot: AdminPreflightJobSnapshot = {
      runId: 'run-1',
      phase: 'completed',
      profiles: report.profiles,
      resultStatus: 'pass',
      startedAt: report.startedAt,
      updatedAt: report.completedAt,
      completedAt: report.completedAt,
      error: null,
      revision: 4,
      nodes: report.checks,
      report,
    };
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(snapshot))
      .mockResolvedValueOnce(jsonResponse({ csrfToken: 'csrf-test' }))
      .mockResolvedValueOnce(jsonResponse(snapshot))
      .mockResolvedValueOnce(jsonResponse({ ...snapshot, phase: 'running' }));

    const profiles = { 'self-host': 'full', 'openai-codex': 'quick', copilot: 'quick' } as const;
    await expect(api.preflight()).resolves.toEqual(snapshot);
    await expect(api.startPreflight(profiles)).resolves.toEqual(snapshot);
    await expect(api.retryPreflight('provider.spark')).resolves.toMatchObject({ phase: 'running' });

    expect(fetch).toHaveBeenNthCalledWith(1, '/admin/api/preflight', {
      credentials: 'include',
      redirect: 'manual',
    });
    expect(fetch).toHaveBeenNthCalledWith(2, '/admin/api/csrf', {
      credentials: 'include',
      redirect: 'manual',
    });
    expect(fetch).toHaveBeenNthCalledWith(3, '/admin/api/preflight', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-CSRF-Token': 'csrf-test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ profiles }),
      redirect: 'manual',
    });
    expect(fetch).toHaveBeenNthCalledWith(4, '/admin/api/preflight/retry', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'X-CSRF-Token': 'csrf-test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ nodeId: 'provider.spark' }),
      redirect: 'manual',
    });
  });

  it('builds secure WebSocket URLs from the current page origin', () => {
    expect(preflightWebSocketUrl({ protocol: 'https:', host: 'ai-preview.example.invalid' } as Location))
      .toBe('wss://ai-preview.example.invalid/admin/api/preflight/ws');
    expect(preflightWebSocketUrl({ protocol: 'http:', host: 'localhost:4000' } as Location))
      .toBe('ws://localhost:4000/admin/api/preflight/ws');
  });
});
