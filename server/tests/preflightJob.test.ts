import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreflightReport } from '../src/preflight';

let dataDir = '';

const profiles = {
  'self-host': 'full',
  'openai-codex': 'quick',
  copilot: 'quick',
} as const;

function report(startedAt: string, completedAt: string): PreflightReport {
  return {
    profiles: { ...profiles },
    startedAt,
    completedAt,
    durationMs: new Date(completedAt).getTime() - new Date(startedAt).getTime(),
    status: 'fail',
    summary: { pass: 1, warning: 0, fail: 1, skipped: 0 },
    checks: [
      {
        id: 'core.database',
        group: 'Core',
        label: 'Database',
        status: 'pass',
        reason: 'ok',
        durationMs: 3,
      },
      {
        id: 'provider.openai',
        group: 'Providers',
        label: 'OpenAI',
        status: 'fail',
        reason: 'HTTP 400',
        durationMs: 9,
      },
    ],
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-preflight-job-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'gh_test' }));
});

afterEach(async () => {
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // Best-effort cleanup after a failed module import.
  }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('singleton Admin preflight job', () => {
  it('preserves persisted Copilot results and allows retry after credentials disappear', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);
    const copilot = { id: 'provider.catalog.copilot', group: 'Providers' as const, label: 'Copilot', status: 'fail' as const, reason: 'Unavailable', durationMs: 5 };
    jobs.recordAdminPreflightCheck(first.runId!, copilot, 1_700_000_000_100);
    const final = { ...report('2023-11-14T22:13:20.000Z', '2023-11-14T22:13:21.000Z'), checks: [copilot] };
    jobs.completeAdminPreflightJob(first.runId!, final, 1_700_000_001_000);
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: '' }));
    expect(jobs.getAdminPreflightJobSnapshot().nodes).toContainEqual(expect.objectContaining({ id: copilot.id, status: 'fail' }));
    expect(jobs.acquireAdminPreflightNodeRetry(copilot.id).nodes).toContainEqual(expect.objectContaining({ id: copilot.id, status: 'running' }));
  });

  it('atomically rejects a second start and persists progress across a DB reopen', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);

    expect(first.phase).toBe('running');
    expect(first.startedAt).toBe('2023-11-14T22:13:20.000Z');
    expect(() => jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_010))
      .toThrowError(jobs.PreflightAlreadyRunningError);

    expect(jobs.recordAdminPreflightNodeStart(first.runId!, {
      id: 'core.database',
      group: 'Core',
      label: 'Database',
    }, 1_700_000_000_020)).toBe(true);
    expect(jobs.getAdminPreflightJobSnapshot().nodes).toEqual([
      expect.objectContaining({
        id: 'core.database',
        status: 'running',
        startedAt: '2023-11-14T22:13:20.020Z',
      }),
    ]);
    expect(jobs.recordAdminPreflightCheck(first.runId!, {
      id: 'core.database',
      group: 'Core',
      label: 'Database',
      status: 'pass',
      reason: 'ok',
      durationMs: 3,
    }, 1_700_000_000_030)).toBe(true);

    const beforeReopen = jobs.getAdminPreflightJobSnapshot();
    expect(beforeReopen.nodes).toEqual([
      expect.objectContaining({
        id: 'core.database',
        status: 'pass',
        reason: 'ok',
      }),
    ]);
    const revision = beforeReopen.revision;

    const db = await import('../src/db');
    db.closeDbForTests();

    const afterReopen = jobs.getAdminPreflightJobSnapshot();
    expect(afterReopen).toMatchObject({
      runId: first.runId,
      phase: 'running',
      revision,
      nodes: [expect.objectContaining({ id: 'core.database', status: 'pass' })],
    });
  });

  it('stores a completed report, then clears it and all nodes when a new job starts', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);
    const final = report(first.startedAt!, '2023-11-14T22:13:21.000Z');

    expect(jobs.completeAdminPreflightJob(first.runId!, final, 1_700_000_001_000)).toBe(true);
    expect(jobs.getAdminPreflightJobSnapshot()).toMatchObject({
      phase: 'completed',
      resultStatus: 'fail',
      report: final,
      nodes: [
        expect.objectContaining({ id: 'core.database', status: 'pass' }),
        expect.objectContaining({ id: 'provider.openai', status: 'fail' }),
      ],
    });

    const second = jobs.acquireAdminPreflightJob(
      { ...profiles, 'openai-codex': 'full' },
      1_700_000_002_000,
    );
    expect(second).toMatchObject({
      phase: 'running',
      resultStatus: null,
      completedAt: null,
      error: null,
      nodes: [],
      report: null,
    });
    expect(second.runId).not.toBe(first.runId);
  });

  it('retries one failed node while preserving the other completed nodes', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);
    const final = report(first.startedAt!, '2023-11-14T22:13:21.000Z');
    expect(jobs.completeAdminPreflightJob(first.runId!, final, 1_700_000_001_000)).toBe(true);

    const retry = jobs.acquireAdminPreflightNodeRetry('provider.openai', 1_700_000_002_000);
    expect(retry).toMatchObject({
      runId: first.runId,
      phase: 'running',
      resultStatus: null,
      completedAt: null,
      report: null,
      nodes: [
        expect.objectContaining({ id: 'core.database', status: 'pass' }),
        expect.objectContaining({ id: 'provider.openai', status: 'running' }),
      ],
    });

    expect(jobs.completeAdminPreflightNodeRetry(first.runId!, {
      ...final.checks[1],
      status: 'pass',
      reason: 'HTTP 200',
      durationMs: 5,
    }, 1_700_000_003_000)).toBe(true);
    expect(jobs.getAdminPreflightJobSnapshot()).toMatchObject({
      runId: first.runId,
      phase: 'completed',
      resultStatus: 'pass',
      nodes: [
        expect.objectContaining({ id: 'core.database', status: 'pass' }),
        expect.objectContaining({ id: 'provider.openai', status: 'pass', reason: 'HTTP 200', durationMs: 5 }),
      ],
      report: expect.objectContaining({
        status: 'pass',
        summary: { pass: 2, warning: 0, fail: 0, skipped: 0 },
      }),
    });
  });

  it('fences obsolete workers and recovers a persisted running job as failed on startup', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);
    expect(jobs.recoverInterruptedAdminPreflightJob(1_700_000_000_100)).toBe(true);
    expect(jobs.getAdminPreflightJobSnapshot()).toMatchObject({
      phase: 'failed',
      error: expect.stringContaining('restarted'),
      completedAt: '2023-11-14T22:13:20.100Z',
    });

    const second = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_200);
    expect(jobs.recordAdminPreflightNodeStart(first.runId!, {
      id: 'stale',
      group: 'Core',
      label: 'Stale worker',
    }, 1_700_000_000_300)).toBe(false);
    expect(jobs.failAdminPreflightJob(first.runId!, new Error('late failure'), 1_700_000_000_400)).toBe(false);
    expect(jobs.getAdminPreflightJobSnapshot()).toMatchObject({
      runId: second.runId,
      phase: 'running',
      nodes: [],
      error: null,
    });
  });

  it.each(['failure', 'restart'])('finalizes running nodes on %s and preserves completed results', async (mode) => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1000);
    const completed = report(first.startedAt!, new Date(1100).toISOString()).checks[0];
    jobs.recordAdminPreflightCheck(first.runId!, completed, 1100);
    jobs.recordAdminPreflightNodeStart(first.runId!, {
      id: 'provider.openai', group: 'Providers', label: 'OpenAI',
    }, 1200);

    expect(mode === 'failure'
      ? jobs.failAdminPreflightJob(first.runId!, new Error('database is locked'), 1500)
      : jobs.recoverInterruptedAdminPreflightJob(1500)).toBe(true);
    const snapshot = jobs.getAdminPreflightJobSnapshot();
    expect(snapshot).toMatchObject({
      phase: 'failed', completedAt: new Date(1500).toISOString(),
      nodes: [completed, expect.objectContaining({
        id: 'provider.openai', status: 'skipped', durationMs: 300,
        reason: expect.stringContaining('interrupted'),
      })],
    });
    expect(snapshot.nodes[1].reason).toContain(snapshot.error);
    expect(jobs.recordAdminPreflightCheck(first.runId!, {
      ...completed, id: 'provider.openai',
    }, 1600)).toBe(false);
    expect(jobs.failAdminPreflightJob(first.runId!, 'late', 1600)).toBe(false);
    expect(jobs.getAdminPreflightJobSnapshot()).toEqual(snapshot);
  });

  it('cancels the current job and fences late completion', async () => {
    const jobs = await import('../src/preflightJob');
    const first = jobs.acquireAdminPreflightJob(profiles, 1_700_000_000_000);
    expect(jobs.cancelAdminPreflightJob(1_700_000_000_100)).toMatchObject({
      runId: first.runId,
      phase: 'cancelled',
      completedAt: '2023-11-14T22:13:20.100Z',
      error: jobs.PREFLIGHT_CANCELLED_REASON,
    });
    expect(jobs.recordAdminPreflightCheck(first.runId!, {
      id: 'late',
      group: 'Core',
      label: 'Late result',
      status: 'pass',
      reason: 'late',
      durationMs: 1,
    }, 1_700_000_000_200)).toBe(false);
    expect(jobs.completeAdminPreflightJob(first.runId!, report(
      first.startedAt!,
      '2023-11-14T22:13:21.000Z',
    ))).toBe(false);
  });
});
