import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button, formatLocalDateTime24 } from '@hub/shared';
import styles from './PreflightSuite.module.css';
import type {
  PreflightCheckStatus,
  PreflightNode,
  PreflightReport,
  PreflightStatus,
} from '../api';

const GROUP_ORDER: PreflightNode['group'][] = ['Core', 'Accounts', 'Providers', 'Extra services'];

const STATUS_LABEL: Record<PreflightCheckStatus | 'running' | 'cancelled', string> = {
  pass: 'Pass',
  warning: 'Warn',
  fail: 'Fail',
  skipped: 'Skip',
  running: 'Run',
  cancelled: 'Cancelled',
};

export interface PreflightTreeNode extends PreflightNode {
  status: PreflightCheckStatus | 'running';
  reason?: string;
  durationMs?: number;
  startedAt?: string;
}

function duration(value: number): string {
  if (value < 1000) return `${value} ms`;
  return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

export function elapsedDuration(value: number): string {
  const milliseconds = Math.max(0, Math.floor(value));
  if (milliseconds < 1000) return `${milliseconds} ms`;
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} m ${seconds % 60} s`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} m`;
}

function runningDuration(node: PreflightTreeNode, now: number, runStartedAt?: string | null): string {
  const started = node.startedAt ?? runStartedAt;
  const timestamp = started ? Date.parse(started) : Number.NaN;
  return elapsedDuration(Number.isFinite(timestamp) ? now - timestamp : 0);
}

function StatusLight({ node }: { node: PreflightTreeNode }) {
  const description = node.status === 'running'
    ? `Running: ${node.label}`
    : `${STATUS_LABEL[node.status]}: ${node.reason || 'No detail returned.'}`;
  return (
    <span className="preflight-light-wrap" tabIndex={0} aria-label={`${node.label}. ${description}`}>
      <span className={`preflight-light preflight-light-${node.status}`} aria-hidden="true" />
      <span className="preflight-tooltip" role="tooltip">{description}</span>
    </span>
  );
}

function branchTone(nodes: PreflightTreeNode[]): PreflightCheckStatus | 'running' {
  if (nodes.some((node) => node.status === 'fail')) return 'fail';
  if (nodes.some((node) => node.status === 'running')) return 'running';
  if (nodes.some((node) => node.status === 'warning')) return 'warning';
  if (nodes.some((node) => node.status === 'pass')) return 'pass';
  return 'skipped';
}

function subtreeNeedsAttention(
  node: PreflightTreeNode,
  childrenByParent: Map<string, PreflightTreeNode[]>,
  visited = new Set<string>(),
): boolean {
  if (visited.has(node.id)) return false;
  visited.add(node.id);
  if (node.status === 'running' || node.status === 'warning' || node.status === 'fail') return true;
  return (childrenByParent.get(node.id) ?? [])
    .some((child) => subtreeNeedsAttention(child, childrenByParent, visited));
}

function TreeBranch({
  node,
  childrenByParent,
  ancestry,
  running,
  runComplete,
  retryingNodeId,
  onRetry,
  now,
  runStartedAt,
}: {
  node: PreflightTreeNode;
  childrenByParent: Map<string, PreflightTreeNode[]>;
  ancestry: Set<string>;
  running: boolean;
  runComplete: boolean;
  retryingNodeId: string | null;
  onRetry: (nodeId: string) => void;
  now: number;
  runStartedAt?: string | null;
}) {
  const children = childrenByParent.get(node.id) ?? [];
  const nextAncestry = new Set(ancestry).add(node.id);
  const childrenId = useId();
  const [expanded, setExpanded] = useState(true);
  const manuallyToggled = useRef(false);
  const needsAttention = subtreeNeedsAttention(node, childrenByParent);

  useEffect(() => {
    if (running) {
      manuallyToggled.current = false;
      setExpanded(true);
    } else if (runComplete && !manuallyToggled.current) {
      setExpanded(needsAttention);
    }
    // Completion and a new run are the only automatic folding transitions.
    // The current subtree status is intentionally sampled at that transition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runComplete, running]);

  return (
    <div className="preflight-tree-node">
      <div className={`preflight-tree-row is-${node.status}`}>
        <span className="preflight-tree-junction" aria-hidden="true" />
        <span className="preflight-tree-label">
          {children.length > 0 && (
            <button
              className="preflight-tree-toggle"
              type="button"
              aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.label}`}
              aria-controls={childrenId}
              aria-expanded={expanded}
              onClick={() => {
                manuallyToggled.current = true;
                setExpanded((value) => !value);
              }}
            >
              <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
            </button>
          )}
          <strong>{node.label}</strong>
        </span>
        <span className={`preflight-suite-result is-${node.status}`}>
          <StatusLight node={node} />
          {STATUS_LABEL[node.status]}
        </span>
        <span className="preflight-suite-time">
          {node.status === 'running' ? runningDuration(node, now, runStartedAt) : duration(node.durationMs ?? 0)}
        </span>
        <span className="preflight-tree-action">
          {!running && node.status === 'fail' && (
            <Button
              variant="outline"
              size="sm"
              className="preflight-retry"
              aria-label={`${retryingNodeId === node.id ? 'Retrying' : 'Retry'} ${node.label}`}
              onClick={() => onRetry(node.id)}
              disabled={retryingNodeId !== null}
            >
              {retryingNodeId === node.id ? 'Retrying…' : 'Retry'}
            </Button>
          )}
        </span>
      </div>
      {children.length > 0 && (
        <div id={childrenId} className="preflight-tree-children" hidden={!expanded}>
          {children.filter((child) => !nextAncestry.has(child.id)).map((child) => (
            <TreeBranch
              key={child.id}
              node={child}
              childrenByParent={childrenByParent}
              ancestry={nextAncestry}
              running={running}
              runComplete={runComplete}
              retryingNodeId={retryingNodeId}
              onRetry={onRetry}
              now={now}
              runStartedAt={runStartedAt}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function TreeGroup({
  group,
  nodes,
  roots,
  childrenByParent,
  running,
  runComplete,
  retryingNodeId,
  onRetry,
  now,
  runStartedAt,
}: {
  group: PreflightNode['group'];
  nodes: PreflightTreeNode[];
  roots: PreflightTreeNode[];
  childrenByParent: Map<string, PreflightTreeNode[]>;
  running: boolean;
  runComplete: boolean;
  retryingNodeId: string | null;
  onRetry: (nodeId: string) => void;
  now: number;
  runStartedAt?: string | null;
}) {
  const childrenId = useId();
  const active = nodes.some((node) => node.status === 'running');
  const [expanded, setExpanded] = useState(true);
  const manuallyToggled = useRef(false);
  const wasRunning = useRef(false);
  const tone = branchTone(nodes);
  const counts = nodes.reduce((value, node) => {
    if (node.status === 'pass') value.pass += 1;
    if (node.status === 'fail') value.fail += 1;
    return value;
  }, { pass: 0, fail: 0 });

  useEffect(() => {
    const newRun = running && !wasRunning.current;
    if (newRun) manuallyToggled.current = false;
    if (!manuallyToggled.current) setExpanded(active);
    wasRunning.current = running;
  }, [active, running]);

  return (
    <section className="preflight-tree-group" aria-label={`${group} checks`}>
      <div className={`preflight-tree-root is-${tone}`}>
        <button
          className="preflight-tree-root-toggle"
          type="button"
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${group} checks`}
          aria-controls={childrenId}
          aria-expanded={expanded}
          onClick={() => {
            manuallyToggled.current = true;
            setExpanded((value) => !value);
          }}
        >
          <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        </button>
        <span className={`preflight-light preflight-light-${tone}`} aria-hidden="true" />
        <strong>{group}</strong>
        <div className="preflight-tree-root-summary" aria-label={`${group} result counts`}>
          <span className="is-pass">{counts.pass} pass</span>
          <span className="is-fail">{counts.fail} fail</span>
          <span>{nodes.length} node{nodes.length === 1 ? '' : 's'}</span>
        </div>
      </div>
      <div
        id={childrenId}
        className="preflight-tree-children preflight-tree-root-children"
        hidden={!expanded}
      >
        {roots.map((node) => (
          <TreeBranch
            key={node.id}
            node={node}
            childrenByParent={childrenByParent}
            ancestry={new Set()}
            running={running}
            runComplete={runComplete}
            retryingNodeId={retryingNodeId}
            onRetry={onRetry}
            now={now}
            runStartedAt={runStartedAt}
          />
        ))}
      </div>
    </section>
  );
}

export function PreflightSuite({
  running,
  cancelled = false,
  hasRun,
  nodes,
  report,
  error,
  startedAt,
  onRun,
  retryingNodeId = null,
  onRetry = () => undefined,
  cancelRequested = false,
  onCancel = () => undefined,
}: {
  running: boolean;
  cancelled?: boolean;
  hasRun: boolean;
  nodes: PreflightTreeNode[];
  report: PreflightReport | null;
  error: string | null;
  startedAt?: string | null;
  onRun: () => void;
  retryingNodeId?: string | null;
  onRetry?: (nodeId: string) => void;
  cancelRequested?: boolean;
  onCancel?: () => void;
}) {
  const [detailsExpanded, setDetailsExpanded] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  const summary = report?.summary ?? nodes.reduce((counts, node) => {
    if (node.status !== 'running') counts[node.status] += 1;
    return counts;
  }, { pass: 0, warning: 0, fail: 0, skipped: 0 });
  const overall: PreflightStatus | 'cancelled' = error
    ? 'fail'
    : cancelled
      ? 'cancelled'
      : report?.status ?? (summary.fail ? 'fail' : summary.warning ? 'warning' : 'pass');

  const groups = useMemo(() => GROUP_ORDER.map((group) => {
    const groupNodes = nodes.filter((node) => node.group === group);
    const byId = new Map(groupNodes.map((node) => [node.id, node]));
    const childrenByParent = new Map<string, PreflightTreeNode[]>();
    for (const node of groupNodes) {
      if (!node.parentId || !byId.has(node.parentId)) continue;
      const children = childrenByParent.get(node.parentId) ?? [];
      children.push(node);
      childrenByParent.set(node.parentId, children);
    }
    return {
      group,
      nodes: groupNodes,
      roots: groupNodes.filter((node) => !node.parentId || !byId.has(node.parentId)),
      childrenByParent,
    };
  }).filter((group) => group.nodes.length > 0), [nodes]);

  return (
    <div className={styles.root}>
    <section className={`preflight-console${hasRun ? ' is-active' : ''}`} aria-labelledby="preflight-title">
      <div className="preflight-console-head">
        <div className="preflight-console-title">
          <span className="preflight-console-kicker">System diagnostics / dependency tree</span>
          <h2 id="preflight-title">Service preflight</h2>
          <p>Walk every available branch from configuration to real provider responses.</p>
          <p className="preflight-cost-note">Manual full-stack test · Full provider coverage can include long-context requests and may generate one low-quality image.</p>
          {startedAt && (
            <p className="preflight-start-time">
              Started <time dateTime={startedAt}>{formatLocalDateTime24(startedAt)}</time>
            </p>
          )}
        </div>
        <div className="preflight-console-controls">
          {hasRun && (
            <span className={`preflight-console-state is-${running ? 'running' : overall}`}>
              <span aria-hidden="true" />
              {running ? 'Live' : STATUS_LABEL[overall]}
            </span>
          )}
          {hasRun && (
            <Button
              variant="outline"
              className="preflight-details-toggle"
              aria-expanded={detailsExpanded}
              aria-controls="preflight-details"
              onClick={() => setDetailsExpanded((expanded) => !expanded)}
            >
              <span aria-hidden="true">{detailsExpanded ? '▾' : '▸'}</span>
              {detailsExpanded ? 'Hide details' : 'Show details'}
            </Button>
          )}
          {running && (
            <Button
              variant="outline"
              className="preflight-cancel"
              onClick={onCancel}
              disabled={cancelRequested}
            >
              {cancelRequested ? 'Cancelling…' : 'Cancel'}
            </Button>
          )}
          <Button
            variant="primary"
            className="preflight-run"
            onClick={() => {
              setDetailsExpanded(true);
              onRun();
            }}
            disabled={running || retryingNodeId !== null}
          >
            <span aria-hidden="true">{running || retryingNodeId !== null ? '◌' : '▶'}</span>
            {running ? 'Running tree…' : retryingNodeId !== null ? 'Retrying…' : hasRun ? 'Run again' : 'Run preflight'}
          </Button>
        </div>
      </div>

      {!hasRun && (
        <div className="preflight-idle">
          <span className="preflight-idle-mark" aria-hidden="true">ROOT ── ◇</span>
          <span>Passing prerequisites unlock deeper E2E checks; failed branches stop safely.</span>
        </div>
      )}

      {hasRun && (
        <div id="preflight-details" className="preflight-suite" hidden={!detailsExpanded} aria-live="polite" aria-busy={running}>
          {groups.map(({ group, nodes: branchNodes, roots, childrenByParent }) => (
            <TreeGroup
              key={group}
              group={group}
              nodes={branchNodes}
              roots={roots}
              childrenByParent={childrenByParent}
              running={running}
              runComplete={!!report && !running}
              retryingNodeId={retryingNodeId}
              onRetry={onRetry}
              now={now}
              runStartedAt={startedAt}
            />
          ))}

          {running && (
            <div className="preflight-suite-runner">
              <span className="preflight-runner-pulse" aria-hidden="true" />
              <span>Running available branches in parallel</span>
              <span className="preflight-runner-dots" aria-hidden="true">•••</span>
            </div>
          )}

          {error && <div className="preflight-suite-error"><strong>Suite interrupted</strong><span>{error}</span></div>}

          {cancelled && !running && (
            <div className="preflight-suite-summary preflight-suite-cancelled">
              <div>
                <span className="preflight-light preflight-light-cancelled" aria-hidden="true" />
                <strong>Preflight cancelled</strong>
                <span>{nodes.filter((node) => node.status !== 'running').length} nodes recorded · {startedAt ? formatLocalDateTime24(startedAt) : 'partial run'}</span>
              </div>
              <div className="preflight-counts" aria-label="Preflight result counts">
                <span className="is-pass">{summary.pass} passed</span>
                <span className="is-warning">{summary.warning} attention</span>
                <span className="is-fail">{summary.fail} failed</span>
                <span className="is-skipped">{summary.skipped} skipped</span>
              </div>
            </div>
          )}

          {report && !running && !cancelled && (
            <div className="preflight-suite-summary">
              <div>
                <span className={`preflight-light preflight-light-${report.status}`} aria-hidden="true" />
                <strong>{report.checks.length} nodes completed</strong>
                <span>{duration(report.durationMs)} · {formatLocalDateTime24(report.completedAt)}</span>
              </div>
              <div className="preflight-counts" aria-label="Preflight result counts">
                <span className="is-pass">{report.summary.pass} passed</span>
                <span className="is-warning">{report.summary.warning} attention</span>
                <span className="is-fail">{report.summary.fail} failed</span>
                <span className="is-skipped">{report.summary.skipped} skipped</span>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
    </div>
  );
}
