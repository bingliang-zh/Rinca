// @vitest-environment jsdom

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreflightReport } from '../api';
import { PreflightSuite, type PreflightTreeNode } from './PreflightSuite';

const profiles = {
  'self-host': 'full',
  'openai-codex': 'quick',
  copilot: 'quick',
} as const;

function report(nodes: PreflightTreeNode[]): PreflightReport {
  const checks = nodes.map((node) => ({
    ...node,
    status: node.status === 'running' ? 'pass' as const : node.status,
    reason: node.reason ?? 'Done.',
    durationMs: node.durationMs ?? 1,
  }));
  const summary = checks.reduce((counts, node) => {
    counts[node.status] += 1;
    return counts;
  }, { pass: 0, warning: 0, fail: 0, skipped: 0 });
  return {
    profiles: { ...profiles },
    startedAt: '2026-08-20T00:00:00.000Z',
    completedAt: '2026-08-20T00:00:01.000Z',
    durationMs: 1000,
    status: summary.fail ? 'fail' : summary.warning ? 'warning' : 'pass',
    summary,
    checks,
  };
}

function controlledRegion(button: HTMLElement): HTMLElement {
  const id = button.getAttribute('aria-controls');
  const region = id ? document.getElementById(id) : null;
  if (!region) throw new Error('Tree toggle did not control a child region');
  return region;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('PreflightSuite running durations', () => {
  it('shows elapsed time for running nodes instead of LIVE', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T00:01:07.000Z'));
    const view = render(
      <PreflightSuite
        running
        hasRun
        nodes={[{
          id: 'provider.qwen.near-limit',
          group: 'Providers',
          label: 'qwen · Responses · Near-limit context',
          status: 'running',
          startedAt: '2026-08-20T00:00:01.000Z',
        }]}
        report={null}
        error={null}
        startedAt="2026-08-20T00:00:00.000Z"
        onRun={() => undefined}
      />,
    );

    expect(view.getByText('1 m 6 s')).toBeTruthy();
    expect(view.queryByText('LIVE')).toBeNull();
  });
});

describe('PreflightSuite branch folding', () => {
  it('auto-collapses completed groups during a run and shows pass/fail counts before total nodes', async () => {
    const initialNodes: PreflightTreeNode[] = [
      { id: 'core.database', group: 'Core', label: 'Database', status: 'pass' },
      { id: 'core.settings', group: 'Core', label: 'Settings', status: 'pass' },
      { id: 'account.openai', group: 'Accounts', label: 'OpenAI', status: 'pass' },
      { id: 'account.copilot', group: 'Accounts', label: 'Copilot', status: 'running' },
    ];
    const view = render(
      <PreflightSuite
        running
        hasRun
        nodes={initialNodes}
        report={null}
        error={null}
        startedAt="2026-08-20T00:00:00.000Z"
        onRun={() => undefined}
      />,
    );

    expect(view.container.querySelector('.preflight-start-time')?.textContent).toContain('Started');
    expect(view.container.querySelector('time')?.getAttribute('datetime')).toBe('2026-08-20T00:00:00.000Z');
    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Expand Core checks' }).getAttribute('aria-expanded')).toBe('false');
    });
    expect(controlledRegion(view.getByRole('button', { name: 'Expand Core checks' }))).toHaveProperty('hidden', true);
    expect(view.getByRole('button', { name: 'Collapse Accounts checks' }).getAttribute('aria-expanded')).toBe('true');

    const coreSummary = view.getByLabelText('Core result counts');
    expect([...coreSummary.children].map((child) => child.textContent)).toEqual([
      '2 pass',
      '0 fail',
      '2 nodes',
    ]);

    const finishedNodes: PreflightTreeNode[] = initialNodes.map((node) => ({
      ...node,
      status: node.id === 'account.copilot' ? 'warning' : node.status,
    }));
    view.rerender(
      <PreflightSuite
        running
        hasRun
        nodes={finishedNodes}
        report={null}
        error={null}
        onRun={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Expand Accounts checks' }).getAttribute('aria-expanded')).toBe('false');
    });
    expect(controlledRegion(view.getByRole('button', { name: 'Expand Accounts checks' }))).toHaveProperty('hidden', true);
  });

  it('auto-collapses clean completed subtrees but keeps warning subtrees open', async () => {
    const runningNodes: PreflightTreeNode[] = [
      { id: 'clean', group: 'Providers', label: 'Clean branch', status: 'pass' },
      { id: 'clean.child', parentId: 'clean', group: 'Providers', label: 'Clean child', status: 'running' },
      { id: 'warning', group: 'Providers', label: 'Warning branch', status: 'pass' },
      { id: 'warning.child', parentId: 'warning', group: 'Providers', label: 'Warning child', status: 'running' },
    ];
    const finishedNodes: PreflightTreeNode[] = runningNodes.map((node) => ({
      ...node,
      status: node.id === 'warning.child' ? 'warning' : 'pass',
    }));
    const view = render(
      <PreflightSuite
        running
        hasRun
        nodes={runningNodes}
        report={null}
        error={null}
        onRun={() => undefined}
      />,
    );

    expect(view.getByRole('button', { name: 'Collapse Clean branch' }).getAttribute('aria-expanded')).toBe('true');
    expect(view.getByRole('button', { name: 'Collapse Warning branch' }).getAttribute('aria-expanded')).toBe('true');

    view.rerender(
      <PreflightSuite
        running={false}
        hasRun
        nodes={finishedNodes}
        report={report(finishedNodes)}
        error={null}
        onRun={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Expand Providers checks' }).getAttribute('aria-expanded')).toBe('false');
    });
    fireEvent.click(view.getByRole('button', { name: 'Expand Providers checks' }));
    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Expand Clean branch' }).getAttribute('aria-expanded')).toBe('false');
    });
    expect(controlledRegion(view.getByRole('button', { name: 'Expand Clean branch' }))).toHaveProperty('hidden', true);
    expect(view.getByRole('button', { name: 'Collapse Warning branch' }).getAttribute('aria-expanded')).toBe('true');
    expect(controlledRegion(view.getByRole('button', { name: 'Collapse Warning branch' }))).toHaveProperty('hidden', false);
  });

  it('preserves a manual branch choice until the next run', async () => {
    const runningNodes: PreflightTreeNode[] = [
      { id: 'root', group: 'Providers', label: 'Manual branch', status: 'pass' },
      { id: 'child', parentId: 'root', group: 'Providers', label: 'Manual child', status: 'running' },
    ];
    const finishedNodes: PreflightTreeNode[] = runningNodes.map((node) => ({ ...node, status: 'pass' }));
    const view = render(
      <PreflightSuite
        running
        hasRun
        nodes={runningNodes}
        report={null}
        error={null}
        onRun={() => undefined}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'Collapse Manual branch' }));
    fireEvent.click(view.getByRole('button', { name: 'Expand Manual branch' }));
    view.rerender(
      <PreflightSuite
        running={false}
        hasRun
        nodes={finishedNodes}
        report={report(finishedNodes)}
        error={null}
        onRun={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Expand Providers checks' }).getAttribute('aria-expanded')).toBe('false');
    });
    fireEvent.click(view.getByRole('button', { name: 'Expand Providers checks' }));
    await waitFor(() => {
      expect(view.getByRole('button', { name: 'Collapse Manual branch' }).getAttribute('aria-expanded')).toBe('true');
    });
    expect(controlledRegion(view.getByRole('button', { name: 'Collapse Manual branch' }))).toHaveProperty('hidden', false);
  });

  it('offers cancellation while running and allows a cancelled run to restart', () => {
    let cancelCount = 0;
    const nodes: PreflightTreeNode[] = [{
      id: 'core.database',
      group: 'Core',
      label: 'Database',
      status: 'running',
    }];
    const view = render(
      <PreflightSuite
        running
        hasRun
        nodes={nodes}
        report={null}
        error={null}
        onRun={() => undefined}
        onCancel={() => { cancelCount += 1; }}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(cancelCount).toBe(1);

    view.rerender(
      <PreflightSuite
        running={false}
        cancelled
        hasRun
        nodes={[{ ...nodes[0], status: 'pass', reason: 'Completed before cancellation.', durationMs: 4 }]}
        report={null}
        error={null}
        onRun={() => undefined}
      />,
    );
    expect(view.getByText('Preflight cancelled')).toBeTruthy();
    expect(view.getByRole('button', { name: 'Run again' })).toBeTruthy();
  });

  it('offers a per-node retry only for failed checks', () => {
    const retryIds: string[] = [];
    const nodes: PreflightTreeNode[] = [
      { id: 'core.database', group: 'Core', label: 'Database', status: 'pass', reason: 'ok', durationMs: 1 },
      { id: 'provider.spark', group: 'Providers', label: 'Dual Spark · Detect', status: 'fail', reason: 'fetch failed', durationMs: 2 },
    ];
    const view = render(
      <PreflightSuite
        running={false}
        hasRun
        nodes={nodes}
        report={report(nodes)}
        error={null}
        onRun={() => undefined}
        onRetry={(nodeId) => retryIds.push(nodeId)}
      />,
    );

    fireEvent.click(view.getByRole('button', { name: 'Expand Providers checks' }));
    expect(view.getByRole('button', { name: 'Retry Dual Spark · Detect' })).toBeTruthy();
    expect(view.queryByRole('button', { name: 'Retry Database' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Retry Dual Spark · Detect' }));
    expect(retryIds).toEqual(['provider.spark']);

    view.rerender(
      <PreflightSuite
        running={false}
        hasRun
        nodes={nodes}
        report={report(nodes)}
        error={null}
        onRun={() => undefined}
        retryingNodeId="provider.spark"
        onRetry={(nodeId) => retryIds.push(nodeId)}
      />,
    );
    expect((view.getByRole('button', { name: 'Retrying Dual Spark · Detect' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
