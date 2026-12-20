import { describe, expect, it } from 'vitest';
import type { AdminPreflightJobSnapshot } from './api';
import { preflightViewFromSnapshot } from './preflightView';
const profiles = { 'self-host': 'full', 'openai-codex': 'quick', copilot: 'quick' } as const;
function snapshot(phase: AdminPreflightJobSnapshot['phase']): AdminPreflightJobSnapshot {
  return {
    runId: 'run-1',
    phase,
    profiles,
    resultStatus: phase === 'completed' ? 'pass' : null,
    startedAt: '2026-08-20T01:02:03.000Z',
    updatedAt: '2026-08-20T01:02:04.000Z',
    completedAt: phase === 'running' ? null : '2026-08-20T01:02:04.000Z',
    error: phase === 'failed' ? 'Hub restarted' : null,
    revision: 3,
    nodes: [{ id: 'core.database', group: 'Core', label: 'Database', status: phase === 'running' ? 'running' : 'pass' }],
    report: phase === 'completed' ? {
      profiles, startedAt: '2026-08-20T01:02:03.000Z', completedAt: '2026-08-20T01:02:04.000Z',
      durationMs: 1000, status: 'pass', summary: { pass: 1, warning: 0, fail: 0, skipped: 0 }, checks: [],
    } : null,
  };
}
describe('preflight snapshot restoration', () => {
  it('restores running progress, completed reports, failures, and cancellation', () => {
    expect(preflightViewFromSnapshot(snapshot('running'))).toMatchObject({
      running: true, hasRun: true, startedAt: '2026-08-20T01:02:03.000Z', report: null, error: null,
    });
    expect(preflightViewFromSnapshot(snapshot('failed'))).toMatchObject({ running: false, hasRun: true, error: 'Hub restarted' });
    expect(preflightViewFromSnapshot(snapshot('cancelled'))).toMatchObject({
      running: false, hasRun: true, cancelled: true, report: null, error: null,
    });
  });
  it('retains the server-owned nodes and report without projecting away fields', () => {
    const current = snapshot('completed');
    const view = preflightViewFromSnapshot(current);
    expect(view.nodes).toBe(current.nodes);
    expect(view.report).toBe(current.report);
  });
});
