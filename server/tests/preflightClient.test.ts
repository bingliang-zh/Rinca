import { afterEach, expect, it, vi } from 'vitest';
import { runOnlinePreflight } from '../src/preflightClient';

afterEach(() => vi.unstubAllGlobals());

it('starts and follows the server-owned Admin job with the session and CSRF token', async () => {
  const report = { status: 'pass', summary: { pass: 1, warning: 0, fail: 0, skipped: 0 } };
  const calls: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ path: new URL(url).pathname, init });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf-test' });
    if (init.method === 'POST') return Response.json({ runId: 'same-run', phase: 'running' }, { status: 202 });
    return Response.json({ runId: 'same-run', phase: 'completed', report });
  }));
  await expect(runOnlinePreflight({ baseUrl: 'http://hub.test', cookie: 'session=test', profiles: { 'self-host': 'quick' }, pollMs: 0 })).resolves.toEqual(report);
  expect(calls.map(c => [c.path, c.init.method ?? 'GET'])).toEqual([
    ['/admin/api/csrf', 'GET'], ['/admin/api/preflight', 'POST'], ['/admin/api/preflight', 'GET'],
  ]);
  expect(calls.every(c => new Headers(c.init.headers).get('Cookie') === 'session=test')).toBe(true);
  expect(new Headers(calls[1].init.headers).get('X-CSRF-Token')).toBe('csrf-test');
  expect(JSON.parse(calls[1].init.body as string)).toEqual({ profiles: { 'self-host': 'quick' } });
});

it('rejects login redirects before starting diagnostics', async () => {
  const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: '/admin/login' } }));
  vi.stubGlobal('fetch', fetchMock);
  await expect(runOnlinePreflight({ baseUrl: 'http://hub.test' })).rejects.toThrow('Admin session');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('preserves the singleton conflict and never runs a local fallback', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/csrf')
    ? Response.json({ csrfToken: 'trusted-lan' })
    : Response.json({ error: 'An Admin preflight job is already running.' }, { status: 409 })));
  await expect(runOnlinePreflight({ baseUrl: 'http://hub.test' })).rejects.toThrow('HTTP 409');
});

it('rejects replacement of the observed run instead of returning an unrelated report', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'trusted-lan' });
    return Response.json({ runId: init.method === 'POST' ? 'first' : 'replacement', phase: 'running' });
  }));
  await expect(runOnlinePreflight({ baseUrl: 'http://hub.test', pollMs: 0 })).rejects.toThrow('replaced');
});
