import type {
  AdminPreflightJobSnapshot,
  PreflightReport,
} from './api';
import type { PreflightTreeNode } from './components/PreflightSuite';

export interface PreflightView {
  running: boolean;
  hasRun: boolean;
  cancelled: boolean;
  nodes: PreflightTreeNode[];
  report: PreflightReport | null;
  error: string | null;
  startedAt: string | null;
}

export function preflightViewFromSnapshot(
  snapshot: AdminPreflightJobSnapshot | null,
): PreflightView {
  if (!snapshot) {
    return {
      running: false,
      hasRun: false,
      cancelled: false,
      nodes: [],
      report: null,
      error: null,
      startedAt: null,
    };
  }
  return {
    running: snapshot.phase === 'running',
    hasRun: snapshot.phase !== 'idle',
    cancelled: snapshot.phase === 'cancelled',
    nodes: snapshot.nodes,
    report: snapshot.report,
    error: snapshot.phase === 'failed' ? snapshot.error : null,
    startedAt: snapshot.startedAt,
  };
}
