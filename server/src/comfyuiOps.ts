import crypto from 'node:crypto';
import { getDb } from './db';
import { resolveComfyUIOpsTarget, resolveComfyUITarget } from './engineMedia';
import { getServiceConfig } from './serviceConfig';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';

const OPS_TIMEOUT_MS = 12_000;
const OPS_PLUGIN_TIMEOUT_MS = 30 * 60 * 1000;
const OPS_MODEL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const OPS_MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAINTENANCE_DRAIN_TIMEOUT_MS = 30 * 60 * 1000;
const MAINTENANCE_POLL_MS = 50;
const MAINTENANCE_LOCK_TTL_MS = 90 * 60 * 1000;

export interface ComfyUIOpsEnvelope {
  available: boolean;
  stale: boolean;
  sampledAt: number | null;
  data: Record<string, unknown> | null;
  error?: string;
}

export function isComfyUIMaintenanceLocked(): boolean {
  const row = getDb().prepare(`SELECT value FROM service_config WHERE key = 'comfyui_maintenance_lock'`).get() as { value: string } | undefined;
  if (!row) return false;
  try {
    const value = JSON.parse(row.value) as { expiresAt?: number };
    if (typeof value.expiresAt === 'number' && value.expiresAt > Date.now()) return true;
  } catch {
    // Invalid or expired values are removed below.
  }
  getDb().prepare(`DELETE FROM service_config WHERE key = 'comfyui_maintenance_lock'`).run();
  return false;
}

function maintenanceLockActive(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = JSON.parse(value) as { expiresAt?: number };
    return typeof parsed.expiresAt === 'number' && parsed.expiresAt > Date.now();
  } catch {
    return false;
  }
}

function acquireMaintenanceLock(actorId: string, auditId: string): string {
  const now = Date.now();
  const db = getDb();
  const value = JSON.stringify({ actorId, auditId, expiresAt: now + MAINTENANCE_LOCK_TTL_MS });
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare(`SELECT value FROM service_config WHERE key = 'comfyui_maintenance_lock'`)
      .get() as { value?: string } | undefined;
    if (maintenanceLockActive(existing?.value)) {
      throw new Error('ComfyUI plugin maintenance is already in progress');
    }
    db.prepare(`
      INSERT INTO service_config (key, value, updated_at)
      VALUES ('comfyui_maintenance_lock', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(value, now);
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function clearMaintenanceLock(value: string): void {
  getDb().prepare(`DELETE FROM service_config WHERE key = 'comfyui_maintenance_lock' AND value = ?`).run(value);
}

function activeWorkerJobCount(): number {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS count
    FROM comfyui_jobs
    WHERE status = 'submitting'
       OR (prompt_id IS NOT NULL AND status IN ('queued', 'running'))
  `).get() as { count: number };
  return Number(row.count);
}

async function waitForActiveWorkerToDrain(): Promise<void> {
  const deadline = Date.now() + MAINTENANCE_DRAIN_TIMEOUT_MS;
  while (activeWorkerJobCount() > 0) {
    if (Date.now() >= deadline) {
      throw new Error('ComfyUI plugin maintenance timed out waiting for the active workflow to finish');
    }
    await new Promise((resolve) => setTimeout(resolve, MAINTENANCE_POLL_MS));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function opsJson(path: string, init: RequestInit = {}, timeoutMs = OPS_TIMEOUT_MS): Promise<Record<string, unknown>> {
  const target = resolveComfyUIOpsTarget();
  if (!target) {
    throw new Error(getServiceConfig().comfyuiEngine
      ? 'ComfyUI operations service is unavailable on the bound Engine'
      : 'ComfyUI operations require a paired Engine service');
  }
  const response = await fetchWithUpstreamTimeout(`${target.baseUrl}${path}`, {
    ...init,
    headers: {
      ...target.headers,
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  }, timeoutMs);
  const body = await readUpstreamFetchBody(response, OPS_MAX_JSON_BYTES);
  let parsed: unknown;
  try {
    parsed = body.length > 0 ? JSON.parse(body.toString('utf8')) : {};
  } catch {
    throw new Error(`ComfyUI operations agent returned invalid JSON (${response.status})`);
  }
  if (!response.ok) {
    const detail = isRecord(parsed) ? parsed.message ?? parsed.error : undefined;
    throw new Error(`ComfyUI operations agent request failed (${response.status}): ${String(detail ?? 'unknown error')}`);
  }
  if (!isRecord(parsed)) throw new Error('ComfyUI operations agent returned an invalid object');
  return parsed;
}

/**
 * ComfyUI telemetry is intentionally disabled until it has a dedicated,
 * bounded storage design. Keep the old operation entry point as an explicit
 * compatibility response so callers do not accidentally trigger polling or
 * recreate the retired history table.
 */
export async function sampleComfyUITelemetry(): Promise<ComfyUIOpsEnvelope> {
  return {
    available: false,
    stale: false,
    sampledAt: null,
    data: null,
    error: 'telemetry_disabled',
  };
}

export function getComfyUIMetrics(_from: number, _to: number, _limit = 10_000): Array<{ sampledAt: number; data: Record<string, unknown> }> {
  return [];
}

interface ComfyUIJobWindowSummary {
  submitted: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  successRate: number | null;
  durationP50Ms: number | null;
  durationP95Ms: number | null;
}

function nearestRank(values: number[], percentile: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(percentile * sorted.length) - 1)];
}

function jobWindowSummary(sourcePredicate: "source != 'preflight'" | "source = 'preflight'", since?: number): ComfyUIJobWindowSummary {
  const rows = getDb().prepare(`
    SELECT status, started_at AS startedAt, completed_at AS completedAt
    FROM comfyui_jobs
    WHERE ${sourcePredicate}
      ${since === undefined ? '' : 'AND created_at >= ?'}
  `).all(...(since === undefined ? [] : [since])) as Array<{
    status: string;
    startedAt: number | null;
    completedAt: number | null;
  }>;
  const completed = rows.filter((row) => row.status === 'completed').length;
  const failed = rows.filter((row) => row.status === 'failed').length;
  const timedOut = rows.filter((row) => row.status === 'timed_out').length;
  const durations = rows.flatMap((row) => (
    row.startedAt !== null && row.completedAt !== null && row.completedAt >= row.startedAt
      ? [row.completedAt - row.startedAt]
      : []
  ));
  const decided = completed + failed + timedOut;
  return {
    submitted: rows.length,
    completed,
    failed,
    cancelled: rows.filter((row) => row.status === 'cancelled').length,
    timedOut,
    successRate: decided > 0 ? completed / decided : null,
    durationP50Ms: nearestRank(durations, 0.5),
    durationP95Ms: nearestRank(durations, 0.95),
  };
}

export function getComfyUIJobSummary(): Record<string, ComfyUIJobWindowSummary> {
  const now = Date.now();
  return {
    lifetime: jobWindowSummary("source != 'preflight'"),
    last24h: jobWindowSummary("source != 'preflight'", now - 24 * 60 * 60 * 1000),
    last7d: jobWindowSummary("source != 'preflight'", now - 7 * 24 * 60 * 60 * 1000),
    preflight: jobWindowSummary("source = 'preflight'"),
  };
}

export function countAdminComfyUIJobs(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS count FROM comfyui_jobs').get() as { count: number };
  return Number(row.count);
}

export function listAdminComfyUIJobs(limit = 100, offset = 0): Array<Record<string, unknown>> {
  return getDb().prepare(`
    SELECT jobs.id AS jobId, jobs.api_key_id AS apiKeyId,
           COALESCE(keys.name, jobs.api_key_id) AS apiKeyName,
           jobs.prompt_id AS promptId, jobs.status, jobs.source, jobs.error,
           jobs.created_at AS createdAt, jobs.updated_at AS updatedAt,
           jobs.submitted_at AS submittedAt, jobs.started_at AS startedAt,
           jobs.completed_at AS completedAt
    FROM comfyui_jobs jobs
    LEFT JOIN api_keys keys ON keys.id = jobs.api_key_id
    ORDER BY jobs.created_at DESC
    LIMIT ? OFFSET ?
  `).all(
    Math.min(Math.max(Math.trunc(limit), 1), 100),
    Math.max(Math.trunc(offset), 0),
  ) as Array<Record<string, unknown>>;
}

/** Read only the durable record; inspection must not contact the shared worker. */
export function getAdminComfyUIJobDetail(jobId: string): Record<string, unknown> | null {
  const row = getDb().prepare(`
    SELECT jobs.id AS jobId, jobs.api_key_id AS apiKeyId,
           COALESCE(keys.name, jobs.api_key_id) AS apiKeyName,
           jobs.prompt_id AS promptId, jobs.status, jobs.source, jobs.error,
           jobs.created_at AS createdAt, jobs.updated_at AS updatedAt,
           jobs.submitted_at AS submittedAt, jobs.started_at AS startedAt,
           jobs.completed_at AS completedAt, jobs.last_checked_at AS lastCheckedAt,
           jobs.payload, jobs.outputs
    FROM comfyui_jobs jobs LEFT JOIN api_keys keys ON keys.id = jobs.api_key_id
    WHERE jobs.id = ?
  `).get(jobId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const { payload, outputs: rawOutputs, ...metadata } = row;
  let snapshot: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = typeof payload === 'string' ? JSON.parse(payload) : null;
    if (isRecord(parsed) && isRecord(parsed.prompt)) {
      // Transport ids, headers and arbitrary extra_data are not workflow parameters.
      snapshot = { prompt: parsed.prompt };
      if (Array.isArray(parsed.outputs_to_execute)) snapshot.outputs_to_execute = parsed.outputs_to_execute;
    }
  } catch {
    // Legacy or corrupt payloads remain inspectable without invented parameters.
  }
  let outputs: unknown[] = [];
  try {
    const parsed: unknown = typeof rawOutputs === 'string' ? JSON.parse(rawOutputs) : null;
    if (Array.isArray(parsed)) outputs = parsed.filter(isRecord).map((output) => ({
      filename: output.filename, subfolder: output.subfolder, type: output.type,
    }));
  } catch {
    // Invalid legacy output metadata is not a route failure.
  }
  const safeSnapshot = sanitizeJobDetail(snapshot) as Record<string, unknown> | null;
  return {
    ...metadata,
    apiKeyName: sanitizeJobDetail(metadata.apiKeyName),
    error: sanitizeJobDetail(metadata.error),
    payloadState: snapshot ? 'available' : 'unavailable',
    workflow: safeSnapshot?.prompt ?? null,
    outputs: sanitizeJobDetail(outputs),
    snapshot: safeSnapshot,
  };
}

function sanitizeJobDetail(value: unknown): unknown {
  const config = getServiceConfig();
  const comfyTarget = resolveComfyUITarget();
  const opsTarget = resolveComfyUIOpsTarget();
  const bearerToken = (auth?: string) => (auth?.startsWith('Bearer ') ? auth.slice(7) : '');
  const privateValues = [
    config.comfyuiBaseUrl,
    comfyTarget?.baseUrl,
    opsTarget?.baseUrl,
    bearerToken(comfyTarget?.headers.Authorization),
    bearerToken(opsTarget?.headers.Authorization),
    config.foundryImageEndpoint,
    config.foundryImageKey,
    config.azureSpeechKey,
  ].filter((item): item is string => Boolean(item));
  const sensitive = /(?:authorization|cookie|password|passwd|secret|token|credential|api[-_]?key|private[-_]?key|client[-_]?id|headers)/i;
  function visit(input: unknown, depth: number): unknown {
    if (depth > 64) return '[REDACTED]';
    if (typeof input === 'string') {
      let safe = input;
      for (const secret of privateValues) safe = safe.split(secret).join('[REDACTED]');
      return safe
        .replace(/\bcpx_[a-f0-9]{64}\b/gi, '[REDACTED]')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]+/gi, '$1 [REDACTED]')
        .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
        .replace(/([?&](?:[^=&\s]*(?:token|secret|password|credential|api[-_]?key|signature)[^=&\s]*)=)[^&\s]*/gi, '$1[REDACTED]');
    }
    if (Array.isArray(input)) return input.map((child) => visit(child, depth + 1));
    if (isRecord(input)) return Object.fromEntries(Object.entries(input).map(([key, child]) => [
      key, sensitive.test(key) ? '[REDACTED]' : visit(child, depth + 1),
    ]));
    return input;
  }
  return visit(value, 0);
}

export async function getComfyUIAdminStatus(): Promise<Record<string, unknown>> {
  const telemetry = await sampleComfyUITelemetry();
  const jobs = listAdminComfyUIJobs(200);
  return {
    telemetry,
    jobs: getComfyUIJobSummary(),
    queue: {
      running: jobs.filter((job) => job.status === 'running' || job.status === 'submitting'),
      pending: jobs.filter((job) => job.status === 'queued'),
    },
  };
}

export async function listComfyUIPlugins(): Promise<Record<string, unknown>> {
  return opsJson('/v1/plugins');
}

export async function getComfyUIServiceStatus(): Promise<Record<string, unknown>> {
  try {
    const status = await opsJson('/v1/status');
    const comfyui = isRecord(status.comfyui) ? status.comfyui : {};
    return {
      available: true,
      sampledAt: typeof status.sampledAt === 'number' ? status.sampledAt : Date.now(),
      version: typeof status.version === 'string' ? status.version : null,
      maintenance: status.maintenance === true,
      native: {
        healthy: !isRecord(comfyui.systemStats) || !('error' in comfyui.systemStats),
        queue: isRecord(comfyui.queue) ? comfyui.queue : null,
      },
    };
  } catch {
    return {
      available: false,
      sampledAt: null,
      version: null,
      maintenance: false,
      native: null,
      error: 'comfyui_operations_unavailable',
    };
  }
}

export async function listComfyUIModels(): Promise<Record<string, unknown>> {
  return opsJson('/v1/models');
}

function modelOperationInput(input: unknown): { category: string; filename: string; url?: string } {
  if (!isRecord(input)) throw new Error('ComfyUI model operation requires an object');
  const category = typeof input.category === 'string' ? input.category.trim() : '';
  const filename = typeof input.filename === 'string' ? input.filename.trim() : '';
  if (
    !category ||
    category.length > 128 ||
    category === '.' ||
    category === '..' ||
    category.includes('/') ||
    category.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(category)
  ) {
    throw new Error('ComfyUI model category is invalid');
  }
  if (
    !filename ||
    filename.length > 512 ||
    filename.startsWith('/') ||
    filename.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(filename) ||
    filename.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error('ComfyUI model filename is invalid');
  }
  const url = input.url;
  if (url !== undefined && (typeof url !== 'string' || url.length > 4096)) {
    throw new Error('ComfyUI model URL is invalid');
  }
  return { category, filename, ...(url !== undefined ? { url } : {}) };
}

export async function downloadComfyUIModel(input: unknown, actorId?: string): Promise<Record<string, unknown>> {
  const model = modelOperationInput(input);
  if (!model.url) throw new Error('ComfyUI model download requires a URL');
  return opsJson('/v1/models/download', {
    method: 'POST',
    body: JSON.stringify({ ...model, ...(actorId ? { actorId } : {}) }),
  }, OPS_MODEL_TIMEOUT_MS);
}

export async function getComfyUIModelDownload(jobId: string, actorId?: string): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(jobId)) throw new Error('ComfyUI model download job id is invalid');
  const query = actorId ? `?actorId=${encodeURIComponent(actorId)}` : '';
  return opsJson(`/v1/models/download/${encodeURIComponent(jobId)}${query}`, {}, OPS_TIMEOUT_MS);
}

export async function listComfyUIModelDownloads(actorId?: string, viewerId?: string): Promise<Record<string, unknown>> {
  const params = new URLSearchParams();
  if (actorId) params.set('actorId', actorId);
  if (viewerId) params.set('viewerId', viewerId);
  const query = params.toString() ? `?${params.toString()}` : '';
  return opsJson(`/v1/models/downloads${query}`, {}, OPS_TIMEOUT_MS);
}

export async function cancelComfyUIModelDownload(jobId: string, actorId?: string): Promise<Record<string, unknown>> {
  if (!/^[A-Za-z0-9-]{8,128}$/.test(jobId)) throw new Error('ComfyUI model download job id is invalid');
  const query = actorId ? `?actorId=${encodeURIComponent(actorId)}` : '';
  return opsJson(`/v1/models/download/${encodeURIComponent(jobId)}/cancel${query}`, {
    method: 'POST',
    body: JSON.stringify({}),
  }, OPS_TIMEOUT_MS);
}

export async function deleteComfyUIModel(input: unknown): Promise<Record<string, unknown>> {
  const model = modelOperationInput(input);
  return opsJson('/v1/models/delete', {
    method: 'POST',
    body: JSON.stringify(model),
  }, OPS_TIMEOUT_MS);
}

export async function applyComfyUIPluginAction(
  actorType: 'admin' | 'api-key' | 'trusted-lan',
  actorId: string,
  input: unknown,
): Promise<Record<string, unknown>> {
  if (!isRecord(input) || !['install', 'update', 'enable', 'disable', 'uninstall', 'rollback'].includes(String(input.action))) {
    throw new Error('Unsupported ComfyUI plugin action');
  }
  if (typeof input.packageId !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(input.packageId)) {
    throw new Error('ComfyUI plugin action requires a valid registry package id');
  }
  if (input.version !== undefined && (typeof input.version !== 'string' || input.version.length > 200)) {
    throw new Error('ComfyUI plugin version is invalid');
  }
  if (input.action === 'rollback' && actorType === 'api-key') {
    throw new Error('ComfyUI plugin rollback is restricted to Admin');
  }
  const auditId = `comfyuipa_${crypto.randomUUID()}`;
  const now = Date.now();
  getDb().prepare(`
    INSERT INTO comfyui_plugin_audit (
      id, actor_type, actor_id, action, package_id, requested_version,
      status, created_at, started_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?)
  `).run(
    auditId,
    actorType,
    actorId,
    String(input.action),
    typeof input.packageId === 'string' ? input.packageId : null,
    typeof input.version === 'string' ? input.version : null,
    now,
    now,
  );
  let lockValue: string | null = null;
  try {
    lockValue = acquireMaintenanceLock(actorId, auditId);
    await waitForActiveWorkerToDrain();
    const result = await opsJson(
      '/v1/plugins/actions',
      { method: 'POST', body: JSON.stringify(input) },
      OPS_PLUGIN_TIMEOUT_MS,
    );
    getDb().prepare(`
      UPDATE comfyui_plugin_audit
      SET status = 'completed', previous_version = ?, detail = ?, completed_at = ?
      WHERE id = ?
    `).run(
      typeof result.previousVersion === 'string' ? result.previousVersion : null,
      JSON.stringify(result).slice(0, 8_000),
      Date.now(),
      auditId,
    );
    return { auditId, ...result };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    getDb().prepare(`
      UPDATE comfyui_plugin_audit SET status = 'failed', detail = ?, completed_at = ? WHERE id = ?
    `).run(message.slice(0, 8_000), Date.now(), auditId);
    throw error;
  } finally {
    if (lockValue) clearMaintenanceLock(lockValue);
  }
}

export function listComfyUIPluginAudit(limit = 100): Array<Record<string, unknown>> {
  return getDb().prepare(`
    SELECT id, actor_type AS actorType, actor_id AS actorId, action,
           package_id AS packageId, requested_version AS requestedVersion,
           previous_version AS previousVersion, status, detail,
           created_at AS createdAt, started_at AS startedAt, completed_at AS completedAt
    FROM comfyui_plugin_audit
    ORDER BY created_at DESC
    LIMIT ?
  `).all(Math.min(Math.max(Math.trunc(limit), 1), 500)) as Array<Record<string, unknown>>;
}
