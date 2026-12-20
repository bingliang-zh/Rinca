import * as crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { getDb } from './db';
import {
  runAdminPreflight,
  runAdminPreflightNode,
  summarizePreflight,
} from './preflight';
import {
  normalizePreflightProfiles,
} from './preflightLlm';
import type {
  AdminPreflightJobNode,
  AdminPreflightJobPhase,
  AdminPreflightJobSnapshot,
  PreflightCheck,
  PreflightCheckStatus,
  PreflightNode,
  PreflightProfiles,
  PreflightReport,
  PreflightStatus,
} from './preflightTypes';

export type {
  AdminPreflightJobNode,
  AdminPreflightJobPhase,
  AdminPreflightJobSnapshot,
} from './preflightTypes';

interface JobRow {
  runId: string | null;
  phase: AdminPreflightJobPhase;
  profilesJson: string;
  resultStatus: PreflightStatus | null;
  startedAt: number | null;
  updatedAt: number;
  completedAt: number | null;
  error: string | null;
  revision: number;
}

interface NodeRow {
  nodeId: string;
  runId: string;
  sequence: number;
  groupName: PreflightNode['group'];
  label: string;
  parentId: string | null;
  status: AdminPreflightJobNode['status'];
  reason: string | null;
  durationMs: number | null;
  updatedAt: number;
}

export class PreflightAlreadyRunningError extends Error {
  readonly code = 'preflight_already_running';

  constructor(public readonly snapshot: AdminPreflightJobSnapshot) {
    super('An Admin preflight job is already running.');
    this.name = 'PreflightAlreadyRunningError';
  }
}

export class PreflightNodeRetryError extends Error {
  readonly code = 'preflight_node_not_retryable';

  constructor(message: string) {
    super(message);
    this.name = 'PreflightNodeRetryError';
  }
}

export const PREFLIGHT_CANCELLED_REASON = 'Preflight cancelled by Admin.';

const activeControllers = new Map<string, AbortController>();

function iso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function jobRow(db = getDb()): JobRow {
  return db.prepare(`
    SELECT
      run_id AS runId,
      phase,
      profiles_json AS profilesJson,
      result_status AS resultStatus,
      started_at AS startedAt,
      updated_at AS updatedAt,
      completed_at AS completedAt,
      error,
      revision
    FROM admin_preflight_job
    WHERE singleton_id = 1
  `).get() as unknown as JobRow;
}

function nodeRows(db = getDb()): NodeRow[] {
  return db.prepare(`
    SELECT
      node_id AS nodeId,
      run_id AS runId,
      sequence,
      group_name AS groupName,
      label,
      parent_id AS parentId,
      status,
      reason,
      duration_ms AS durationMs,
      updated_at AS updatedAt
    FROM admin_preflight_job_nodes
    ORDER BY sequence ASC
  `).all() as unknown as NodeRow[];
}

function snapshotFromRows(job: JobRow, rows: NodeRow[]): AdminPreflightJobSnapshot {
  const profiles = normalizePreflightProfiles(JSON.parse(job.profilesJson || '{}'));
  const nodes: AdminPreflightJobNode[] = rows
    .filter((row) => row.runId === job.runId)
    .map((row) => ({
      id: row.nodeId,
      group: row.groupName,
      label: row.label,
      ...(row.parentId ? { parentId: row.parentId } : {}),
      status: row.status,
      ...(row.reason !== null ? { reason: row.reason } : {}),
      ...(row.durationMs !== null ? { durationMs: row.durationMs } : {}),
      ...(row.status === 'running' ? { startedAt: iso(row.updatedAt)! } : {}),
    }));
  const completedChecks = nodes.filter((node): node is PreflightCheck => node.status !== 'running'
    && typeof node.reason === 'string'
    && typeof node.durationMs === 'number');
  const startedAt = iso(job.startedAt);
  const completedAt = iso(job.completedAt);
  const report = job.phase === 'completed'
    && startedAt !== null
    && completedAt !== null
    && completedChecks.length === nodes.length
    ? {
        profiles,
        startedAt,
        completedAt,
        durationMs: Math.max(0, job.completedAt! - job.startedAt!),
        ...summarizePreflight(completedChecks),
        checks: completedChecks,
      }
    : null;
  return {
    runId: job.runId,
    phase: job.phase,
    profiles,
    resultStatus: job.resultStatus,
    startedAt,
    updatedAt: new Date(job.updatedAt).toISOString(),
    completedAt,
    error: job.error,
    revision: job.revision,
    nodes,
    report,
  };
}

export function getAdminPreflightJobSnapshot(): AdminPreflightJobSnapshot {
  const db = getDb();
  return snapshotFromRows(jobRow(db), nodeRows(db));
}

function immediateTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function acquireAdminPreflightJob(
  inputProfiles: unknown,
  now = Date.now(),
): AdminPreflightJobSnapshot {
  const profiles = normalizePreflightProfiles(inputProfiles);
  const db = getDb();
  let runId = '';
  immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase === 'running') {
      throw new PreflightAlreadyRunningError(snapshotFromRows(current, nodeRows(db)));
    }
    runId = crypto.randomUUID();
    db.prepare('DELETE FROM admin_preflight_job_nodes').run();
    db.prepare(`
      UPDATE admin_preflight_job
      SET run_id = ?,
          phase = 'running',
          profiles_json = ?,
          result_status = NULL,
          started_at = ?,
          updated_at = ?,
          completed_at = NULL,
          error = NULL,
          revision = revision + 1
      WHERE singleton_id = 1
    `).run(runId, JSON.stringify(profiles), now, now);
  });
  return getAdminPreflightJobSnapshot();
}

/** Put one failed node back into the running state while preserving its report. */
export function acquireAdminPreflightNodeRetry(
  nodeId: string,
  now = Date.now(),
): AdminPreflightJobSnapshot {
  const normalizedNodeId = nodeId.trim();
  if (!normalizedNodeId) throw new PreflightNodeRetryError('A preflight node id is required.');
  const db = getDb();
  immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase === 'running') {
      throw new PreflightAlreadyRunningError(snapshotFromRows(current, nodeRows(db)));
    }
    if (!current.runId) throw new PreflightNodeRetryError('There is no completed preflight run to retry.');
    const node = db.prepare(`
      SELECT status
      FROM admin_preflight_job_nodes
      WHERE node_id = ? AND run_id = ?
    `).get(normalizedNodeId, current.runId) as { status: AdminPreflightJobNode['status'] } | undefined;
    if (!node) throw new PreflightNodeRetryError('The requested preflight node is not in the current run.');
    if (node.status !== 'fail') throw new PreflightNodeRetryError('Only failed preflight nodes can be retried.');

    db.prepare(`
      UPDATE admin_preflight_job
      SET phase = 'running',
          result_status = NULL,
          updated_at = ?,
          completed_at = NULL,
          error = NULL,
          revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase != 'running'
    `).run(now, current.runId);
    db.prepare(`
      UPDATE admin_preflight_job_nodes
      SET status = 'running', reason = NULL, duration_ms = NULL, updated_at = ?
      WHERE node_id = ? AND run_id = ?
    `).run(now, normalizedNodeId, current.runId);
  });
  return getAdminPreflightJobSnapshot();
}

function writeNode(
  runId: string,
  node: AdminPreflightJobNode,
  now: number,
): boolean {
  const db = getDb();
  return immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase !== 'running' || current.runId !== runId) return false;
    const existing = db.prepare(`
      SELECT sequence FROM admin_preflight_job_nodes WHERE node_id = ?
    `).get(node.id) as { sequence: number } | undefined;
    const sequence = existing?.sequence ?? Number((db.prepare(`
      SELECT COALESCE(MAX(sequence), -1) + 1 AS value
      FROM admin_preflight_job_nodes
    `).get() as { value: number }).value);
    db.prepare(`
      INSERT INTO admin_preflight_job_nodes (
        node_id, run_id, sequence, group_name, label, parent_id,
        status, reason, duration_ms, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        run_id = excluded.run_id,
        group_name = excluded.group_name,
        label = excluded.label,
        parent_id = excluded.parent_id,
        status = excluded.status,
        reason = excluded.reason,
        duration_ms = excluded.duration_ms,
        updated_at = excluded.updated_at
    `).run(
      node.id,
      runId,
      sequence,
      node.group,
      node.label,
      node.parentId ?? null,
      node.status,
      node.reason ?? null,
      node.durationMs ?? null,
      now,
    );
    db.prepare(`
      UPDATE admin_preflight_job
      SET updated_at = ?, revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase = 'running'
    `).run(now, runId);
    return true;
  });
}

export function recordAdminPreflightNodeStart(
  runId: string,
  node: PreflightNode,
  now = Date.now(),
): boolean {
  return writeNode(runId, { ...node, status: 'running' }, now);
}

export function recordAdminPreflightCheck(
  runId: string,
  check: PreflightCheck,
  now = Date.now(),
): boolean {
  return writeNode(runId, check, now);
}

export function completeAdminPreflightJob(
  runId: string,
  report: PreflightReport,
  now = Date.now(),
): boolean {
  const db = getDb();
  return immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase !== 'running' || current.runId !== runId) return false;
    db.prepare('DELETE FROM admin_preflight_job_nodes').run();
    const insert = db.prepare(`
      INSERT INTO admin_preflight_job_nodes (
        node_id, run_id, sequence, group_name, label, parent_id,
        status, reason, duration_ms, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    report.checks.forEach((check, sequence) => {
      insert.run(
        check.id,
        runId,
        sequence,
        check.group,
        check.label,
        check.parentId ?? null,
        check.status,
        check.reason,
        check.durationMs,
        now,
      );
    });
    db.prepare(`
      UPDATE admin_preflight_job
      SET phase = 'completed',
          result_status = ?,
          profiles_json = ?,
          updated_at = ?,
          completed_at = ?,
          error = NULL,
          revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase = 'running'
    `).run(
      report.status,
      JSON.stringify(report.profiles),
      now,
      new Date(report.completedAt).getTime(),
      runId,
    );
    return true;
  });
}

export function completeAdminPreflightNodeRetry(
  runId: string,
  check: PreflightCheck,
  now = Date.now(),
): boolean {
  const db = getDb();
  return immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase !== 'running' || current.runId !== runId) return false;
    const existing = db.prepare(`
      SELECT node_id AS nodeId
      FROM admin_preflight_job_nodes
      WHERE node_id = ? AND run_id = ?
    `).get(check.id, runId) as { nodeId: string } | undefined;
    if (!existing) return false;

    db.prepare(`
      UPDATE admin_preflight_job_nodes
      SET group_name = ?, label = ?, parent_id = ?, status = ?, reason = ?,
          duration_ms = ?, updated_at = ?
      WHERE node_id = ? AND run_id = ?
    `).run(
      check.group,
      check.label,
      check.parentId ?? null,
      check.status,
      check.reason,
      check.durationMs,
      now,
      check.id,
      runId,
    );

    const rows = nodeRows(db).filter((row) => row.runId === runId);
    if (rows.some((row) => row.status === 'running' || row.reason === null || row.durationMs === null)) {
      throw new Error('Preflight retry completed while another node was still running.');
    }
    const checks = rows.map((row) => ({
      id: row.nodeId,
      group: row.groupName,
      label: row.label,
      ...(row.parentId ? { parentId: row.parentId } : {}),
      status: row.status as PreflightCheckStatus,
      reason: row.reason!,
      durationMs: row.durationMs!,
    }));
    const summary = summarizePreflight(checks);
    db.prepare(`
      UPDATE admin_preflight_job
      SET phase = 'completed',
          result_status = ?,
          updated_at = ?,
          completed_at = ?,
          error = NULL,
          revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase = 'running'
    `).run(summary.status, now, now, runId);
    return true;
  });
}

export function failAdminPreflightJob(
  runId: string,
  error: unknown,
  now = Date.now(),
): boolean {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
  const db = getDb();
  const changed = immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase !== 'running' || current.runId !== runId) return false;
    db.prepare(`
      UPDATE admin_preflight_job_nodes
      SET status = 'skipped', reason = ?,
          duration_ms = MAX(0, ? - updated_at), updated_at = ?
      WHERE run_id = ? AND status = 'running'
    `).run(`Preflight interrupted: ${message}`, now, now, runId);
    db.prepare(`
      UPDATE admin_preflight_job
      SET phase = 'failed',
          result_status = NULL,
          updated_at = ?,
          completed_at = ?,
          error = ?,
          revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase = 'running'
    `).run(now, now, message, runId);
    return true;
  });
  if (changed) activeControllers.get(runId)?.abort(new Error(message));
  return changed;
}

export function cancelAdminPreflightJob(now = Date.now()): AdminPreflightJobSnapshot {
  const db = getDb();
  let runId: string | null = null;
  immediateTransaction(db, () => {
    const current = jobRow(db);
    if (current.phase !== 'running' || !current.runId) return;
    const currentRunId = current.runId;
    runId = currentRunId;
    db.prepare(`
      UPDATE admin_preflight_job
      SET phase = 'cancelled',
          result_status = NULL,
          updated_at = ?,
          completed_at = ?,
          error = ?,
          revision = revision + 1
      WHERE singleton_id = 1 AND run_id = ? AND phase = 'running'
    `).run(now, now, PREFLIGHT_CANCELLED_REASON, currentRunId);
  });
  if (runId) activeControllers.get(runId)?.abort(new Error(PREFLIGHT_CANCELLED_REASON));
  return getAdminPreflightJobSnapshot();
}

export function recoverInterruptedAdminPreflightJob(now = Date.now()): boolean {
  const current = jobRow();
  if (current.phase !== 'running' || !current.runId) return false;
  return failAdminPreflightJob(
    current.runId,
    new Error('Preflight job was interrupted because the Hub process restarted.'),
    now,
  );
}

export function startAdminPreflightJob(options: {
  profiles?: unknown;
  hubBaseUrl?: string;
}): AdminPreflightJobSnapshot {
  const snapshot = acquireAdminPreflightJob(options.profiles);
  const runId = snapshot.runId!;
  const controller = new AbortController();
  activeControllers.set(runId, controller);
  setImmediate(() => {
    void (async () => {
      try {
        const report = await runAdminPreflight({
          hubBaseUrl: options.hubBaseUrl,
          profiles: snapshot.profiles,
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === 'check-start') recordAdminPreflightNodeStart(runId, event.node);
            if (event.type === 'check') recordAdminPreflightCheck(runId, event.check);
          },
        });
        completeAdminPreflightJob(runId, report);
      } catch (error) {
        // Stop outstanding probes even if persisting the failure also fails.
        controller.abort(error);
        try {
          failAdminPreflightJob(runId, error);
        } catch (finalizeError) {
          console.error('[preflight] failed to persist background job failure:', finalizeError);
        }
      } finally {
        if (activeControllers.get(runId) === controller) activeControllers.delete(runId);
      }
    })();
  });
  return snapshot;
}

export function startAdminPreflightNodeRetry(options: {
  nodeId: string;
  hubBaseUrl: string;
}): AdminPreflightJobSnapshot {
  const nodeId = options.nodeId.trim();
  const snapshot = acquireAdminPreflightNodeRetry(nodeId);
  const runId = snapshot.runId!;
  const target = snapshot.nodes.find((node) => node.id === nodeId);
  if (!target) throw new PreflightNodeRetryError('The requested preflight node is not in the current run.');
  const controller = new AbortController();
  activeControllers.set(runId, controller);
  setImmediate(() => {
    void (async () => {
      try {
        const check = await runAdminPreflightNode(target, {
          hubBaseUrl: options.hubBaseUrl,
          profiles: snapshot.profiles,
          signal: controller.signal,
        });
        completeAdminPreflightNodeRetry(runId, check);
      } catch (error) {
        // Stop outstanding probes even if persisting the failure also fails.
        controller.abort(error);
        try {
          failAdminPreflightJob(runId, error);
        } catch (finalizeError) {
          console.error('[preflight] failed to persist node retry failure:', finalizeError);
        }
      } finally {
        if (activeControllers.get(runId) === controller) activeControllers.delete(runId);
      }
    })();
  });
  return snapshot;
}
