import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

const preflightReport = {
  profiles: { 'self-host': 'full', 'openai-codex': 'quick', copilot: 'quick' },
  startedAt: '2026-08-10T00:00:00.000Z',
  completedAt: '2026-08-10T00:00:01.000Z',
  durationMs: 1000,
  status: 'warning',
  summary: { pass: 1, warning: 1, fail: 0, skipped: 0 },
  checks: [
    { id: 'core.database', group: 'Core', label: 'Database integrity', status: 'pass', reason: 'ok', durationMs: 1 },
    { id: 'service.azure.ping', group: 'Extra services', label: 'Azure image service · Ping', status: 'warning', reason: 'not configured', durationMs: 0 },
  ],
};

const preflightMock = vi.hoisted(() => ({
  run: vi.fn(),
  retry: vi.fn(),
}));

vi.mock('../src/preflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/preflight')>();
  return {
    ...actual,
    runAdminPreflight: preflightMock.run,
    runAdminPreflightNode: preflightMock.retry,
  };
});

let dataDir = '';
let server: Server | null = null;
let baseUrl = '';
let finishRun: ((value: typeof preflightReport) => void) | null = null;
let runSignal: AbortSignal | null = null;
const sockets = new Set<WebSocket>();
const socketMessages = new WeakMap<WebSocket, any[]>();
const socketWaiters = new WeakMap<WebSocket, Array<(snapshot: any) => void>>();
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(instance: Server): Promise<string> {
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

function cookieFrom(response: Response): string {
  return response.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function login(): Promise<string> {
  const page = await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual' });
  const cookie = cookieFrom(page);
  const csrfToken = (await page.text()).match(/name="csrfToken" value="([^"]+)"/)?.[1];
  if (!csrfToken) throw new Error('missing login CSRF token');
  const response = await realFetch(`${baseUrl}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'pw', csrfToken }),
  });
  return cookieFrom(response) || cookie;
}

function connectWebSocket(cookie?: string, origin = baseUrl): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${baseUrl.replace(/^http/, 'ws')}/admin/api/preflight/ws`, {
      origin,
      ...(cookie ? { headers: { cookie } } : {}),
    });
    sockets.add(socket);
    socketMessages.set(socket, []);
    socketWaiters.set(socket, []);
    socket.on('message', (data) => {
      const snapshot = JSON.parse(data.toString());
      const waiter = socketWaiters.get(socket)?.shift();
      if (waiter) waiter(snapshot);
      else socketMessages.get(socket)?.push(snapshot);
    });
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function nextSnapshot(socket: WebSocket): Promise<any> {
  const queued = socketMessages.get(socket)?.shift();
  if (queued) return Promise.resolve(queued);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for preflight snapshot')), 3_000);
    socketWaiters.get(socket)?.push((snapshot) => {
      clearTimeout(timer);
      resolve(snapshot);
    });
  });
}

async function waitForSnapshot(
  socket: WebSocket,
  predicate: (snapshot: any) => boolean,
): Promise<any> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const snapshot = await nextSnapshot(socket);
    if (predicate(snapshot)) return snapshot;
  }
  throw new Error('timed out waiting for matching preflight snapshot');
}

async function waitForHttpSnapshot(cookie: string, phase: string): Promise<any> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const response = await realFetch(`${baseUrl}/admin/api/preflight`, { headers: { cookie } });
    const snapshot = await response.json();
    if (snapshot.phase === phase) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${phase} preflight`);
}

beforeEach(async () => {
  vi.resetModules();
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: 'gh_test',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: 'admin',
    adminPasswordHash: hashPassword('pw'),
    sessionEpoch: 1,
  }));
  preflightMock.run.mockReset();
  preflightMock.retry.mockReset();
  preflightMock.run.mockImplementation((options?: {
    onEvent?: (event: unknown) => void;
    signal?: AbortSignal;
  }) => {
    runSignal = options?.signal ?? null;
    options?.onEvent?.({ type: 'check-start', node: { id: 'core.database', group: 'Core', label: 'Database integrity' } });
    options?.onEvent?.({ type: 'check', check: preflightReport.checks[0] });
    return new Promise((resolve) => {
      finishRun = resolve;
    });
  });
  const { createRuntimeServer } = await import('../src/server');
  server = createRuntimeServer();
  baseUrl = await listen(server);
});

afterEach(async () => {
  finishRun?.(preflightReport);
  finishRun = null;
  runSignal = null;
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch { /* no-op */ }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('Admin preflight background job routes', () => {
  it('requires Admin auth and CSRF, locks concurrent starts, and persists completion', async () => {
    const anonymous = await realFetch(`${baseUrl}/admin/api/preflight`, { redirect: 'manual' });
    expect(anonymous.status).toBe(302);
    expect(anonymous.headers.get('location')).toBe('/admin/login');

    const cookie = await login();
    const initial = await realFetch(`${baseUrl}/admin/api/preflight`, { headers: { cookie } });
    expect(initial.status).toBe(200);
    expect(initial.headers.get('cache-control')).toBe('no-store');
    await expect(initial.json()).resolves.toMatchObject({ phase: 'idle', nodes: [], report: null });

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/preflight`, { method: 'POST', headers: { cookie } });
    expect(missingCsrf.status).toBe(403);

    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();
    const start = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(start.status).toBe(202);
    const running = await start.json();
    expect(running).toMatchObject({
      phase: 'running',
      profiles: preflightReport.profiles,
      startedAt: expect.any(String),
      nodes: [],
      report: null,
    });

    const duplicate = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(duplicate.status).toBe(409);
    await expect(duplicate.json()).resolves.toMatchObject({
      code: 'preflight_already_running',
      snapshot: { runId: running.runId, phase: 'running' },
    });

    finishRun?.(preflightReport);
    finishRun = null;
    const completed = await waitForHttpSnapshot(cookie, 'completed');
    expect(completed).toMatchObject({
      phase: 'completed',
      startedAt: running.startedAt,
      resultStatus: 'warning',
      report: expect.objectContaining({
        status: 'warning',
        checks: preflightReport.checks,
      }),
    });
  });

  it('authenticates same-origin WebSockets and pushes SQL revision snapshots', async () => {
    await expect(connectWebSocket()).rejects.toThrow();

    const cookie = await login();
    await expect(connectWebSocket(cookie, 'https://evil.example')).rejects.toThrow();

    const socket = await connectWebSocket(cookie);
    await expect(nextSnapshot(socket)).resolves.toMatchObject({ phase: 'idle', revision: 0 });

    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();
    const start = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(start.status).toBe(202);

    const progressed = await waitForSnapshot(
      socket,
      (snapshot) => snapshot.phase === 'running' && snapshot.nodes.some((node: any) => node.id === 'core.database'),
    );
    expect(progressed).toMatchObject({
      phase: 'running',
      startedAt: expect.any(String),
      nodes: [expect.objectContaining({ id: 'core.database', status: 'pass' })],
    });

    finishRun?.(preflightReport);
    finishRun = null;
    await expect(waitForSnapshot(socket, (snapshot) => snapshot.phase === 'completed'))
      .resolves.toMatchObject({
        phase: 'completed',
        report: expect.objectContaining({ status: 'warning' }),
      });

    const closed = new Promise<number>((resolve) => socket.once('close', resolve));
    socket.send('client data is not allowed');
    await expect(closed).resolves.toBe(1008);
  });

  it('persists a suite-level background failure and releases the singleton lock', async () => {
    preflightMock.run.mockImplementationOnce(async (options) => {
      runSignal = options.signal;
      options.onEvent({ type: 'check', check: preflightReport.checks[0] });
      options.onEvent({ type: 'check-start', node: {
        id: 'service.azure.ping', group: 'Extra services', label: 'Azure image service · Ping',
      } });
      throw new Error('database is locked');
    });
    const cookie = await login();
    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();

    const start = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(start.status).toBe(202);
    const failed = await waitForHttpSnapshot(cookie, 'failed');
    expect(failed).toMatchObject({
      phase: 'failed',
      error: 'database is locked',
      completedAt: expect.any(String),
      report: null,
    });

    expect(runSignal?.aborted).toBe(true);
    expect(failed.nodes).toEqual([
      preflightReport.checks[0],
      expect.objectContaining({
        id: 'service.azure.ping', status: 'skipped',
        reason: 'Preflight interrupted: database is locked', durationMs: expect.any(Number),
      }),
    ]);

    preflightMock.run.mockResolvedValueOnce(preflightReport);
    const retry = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(retry.status).toBe(202);
    await expect(waitForHttpSnapshot(cookie, 'completed')).resolves.toMatchObject({
      phase: 'completed',
    });
  });

  it('requires CSRF and retries only the requested failed node', async () => {
    const failedReport = {
      ...preflightReport,
      status: 'fail' as const,
      summary: { pass: 0, warning: 1, fail: 1, skipped: 0 },
      checks: preflightReport.checks.map((check, index) => index === 0
        ? { ...check, status: 'fail' as const, reason: 'temporary failure' }
        : check),
    };
    preflightMock.run.mockResolvedValueOnce(failedReport);
    preflightMock.retry.mockResolvedValueOnce({
      ...failedReport.checks[0],
      status: 'pass',
      reason: 'recovered',
      durationMs: 4,
    });

    const cookie = await login();
    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();
    const start = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(start.status).toBe(202);
    await expect(waitForHttpSnapshot(cookie, 'completed')).resolves.toMatchObject({
      phase: 'completed',
      resultStatus: 'fail',
      nodes: expect.arrayContaining([expect.objectContaining({ id: 'core.database', status: 'fail' })]),
    });

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/preflight/retry`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'core.database' }),
    });
    expect(missingCsrf.status).toBe(403);

    const retry = await realFetch(`${baseUrl}/admin/api/preflight/retry`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: 'core.database' }),
    });
    expect(retry.status).toBe(202);
    await expect(retry.json()).resolves.toMatchObject({
      phase: 'running',
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: 'core.database', status: 'running' }),
        expect.objectContaining({ id: 'service.azure.ping', status: 'warning' }),
      ]),
    });

    await expect(waitForHttpSnapshot(cookie, 'completed')).resolves.toMatchObject({
      phase: 'completed',
      resultStatus: 'warning',
      report: expect.objectContaining({
        checks: [
          expect.objectContaining({ id: 'core.database', status: 'pass', reason: 'recovered' }),
          expect.objectContaining({ id: 'service.azure.ping', status: 'warning' }),
        ],
      }),
    });
    expect(preflightMock.retry).toHaveBeenCalledWith(expect.objectContaining({ id: 'core.database', status: 'running' }), expect.objectContaining({
      hubBaseUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
    }));
  });

  it('cancels an active run with CSRF, aborts the worker, and fences late completion', async () => {
    const cookie = await login();
    const csrfResponse = await realFetch(`${baseUrl}/admin/api/csrf`, { headers: { cookie } });
    const { csrfToken } = await csrfResponse.json();
    const start = await realFetch(`${baseUrl}/admin/api/preflight`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ profiles: preflightReport.profiles }),
    });
    expect(start.status).toBe(202);
    const running = await start.json();
    await waitForHttpSnapshot(cookie, 'running');
    expect(runSignal).toBeInstanceOf(AbortSignal);

    const missingCsrf = await realFetch(`${baseUrl}/admin/api/preflight/cancel`, {
      method: 'POST',
      headers: { cookie },
    });
    expect(missingCsrf.status).toBe(403);

    const cancel = await realFetch(`${baseUrl}/admin/api/preflight/cancel`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(cancel.status).toBe(200);
    await expect(cancel.json()).resolves.toMatchObject({
      runId: running.runId,
      phase: 'cancelled',
      error: 'Preflight cancelled by Admin.',
      nodes: [expect.objectContaining({ id: 'core.database', status: 'pass' })],
    });
    expect(runSignal?.aborted).toBe(true);

    finishRun?.(preflightReport);
    finishRun = null;
    await new Promise((resolve) => setImmediate(resolve));
    const late = await realFetch(`${baseUrl}/admin/api/preflight`, { headers: { cookie } });
    await expect(late.json()).resolves.toMatchObject({
      runId: running.runId,
      phase: 'cancelled',
    });
  });
});
