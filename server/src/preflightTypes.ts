import type { Provider } from './providerTypes';

/** Wire-facing preflight contract shared by Admin clients and server jobs. */
export type PreflightStatus = 'pass' | 'warning' | 'fail';
export type PreflightCheckStatus = PreflightStatus | 'skipped';
export type PreflightGroup = 'Core' | 'Accounts' | 'Providers' | 'Extra services';
export type PreflightProfile = 'quick' | 'full';
export type PreflightProfiles = Partial<Record<Provider, PreflightProfile>>;

export interface PreflightNode {
  id: string;
  group: PreflightGroup;
  label: string;
  parentId?: string;
}

export interface PreflightCheck extends PreflightNode {
  status: PreflightCheckStatus;
  reason: string;
  durationMs: number;
}

export interface PreflightReport {
  profiles: PreflightProfiles;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  status: PreflightStatus;
  summary: Record<PreflightCheckStatus, number>;
  checks: PreflightCheck[];
}

export type AdminPreflightJobPhase = 'idle' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface AdminPreflightJobNode extends PreflightNode {
  status: PreflightCheckStatus | 'running';
  reason?: string;
  durationMs?: number;
  /** Present while the node is running so the Admin can show elapsed time. */
  startedAt?: string;
}

export interface AdminPreflightJobSnapshot {
  runId: string | null;
  phase: AdminPreflightJobPhase;
  profiles: PreflightProfiles;
  resultStatus: PreflightStatus | null;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  error: string | null;
  revision: number;
  nodes: AdminPreflightJobNode[];
  report: PreflightReport | null;
}
