import * as crypto from 'node:crypto';
import { getDb } from './db';
import { isComfyUIConfigured, resolveComfyUITarget, type ResolvedMediaTarget } from './engineMedia';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import { isComfyUIMaintenanceLocked } from './comfyuiOps';
import { ownedInput, uploadLimit, uploadStagedFile } from './comfyuiUploads';
import { startComfyUIMaintenance, stopComfyUIMaintenance } from './comfyuiMaintenance';

export type ComfyUIJobStatus = 'submitting' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
export type ComfyUIJobSource = 'durable' | 'native' | 'preflight';

export interface ComfyUIOutputFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

interface ComfyUIJobRow {
  id: string;
  apiKeyId: string;
  promptId: string | null;
  status: ComfyUIJobStatus;
  source: ComfyUIJobSource;
  payloadJson: string | null;
  outputsJson: string;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  lastCheckedAt: number | null;
  completedAt: number | null;
  submittedAt: number | null;
  startedAt: number | null;
}

export interface ComfyUIJob {
  job_id: string;
  prompt_id: string | null;
  status: ComfyUIJobStatus;
  source: ComfyUIJobSource;
  outputs: ComfyUIOutputFile[];
  error: string | null;
  created_at: number;
  updated_at: number;
  last_checked_at: number | null;
  completed_at: number | null;
  submitted_at: number | null;
  started_at: number | null;
}

export class ComfyUIJobError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ComfyUIJobError';
  }
}

const ACTIVE_STATUSES: ComfyUIJobStatus[] = ['submitting', 'queued', 'running'];
const MONITOR_INTERVAL_MS = 2_000;
const MONITOR_REQUEST_TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const DEFAULT_JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const JOB_SELECT = `
  SELECT id,
         api_key_id AS apiKeyId,
         prompt_id AS promptId,
         status,
         source,
         payload AS payloadJson,
         outputs AS outputsJson,
         error,
         created_at AS createdAt,
         updated_at AS updatedAt,
         last_checked_at AS lastCheckedAt,
         completed_at AS completedAt
         ,submitted_at AS submittedAt
         ,started_at AS startedAt
  FROM comfyui_jobs
`;

let monitorTimer: NodeJS.Timeout | null = null;
let refreshInFlight: Promise<void> | null = null;
let dispatchInFlight: Promise<DispatchResult | null> | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function comfyTarget(): ResolvedMediaTarget {
  const target = resolveComfyUITarget();
  if (!target) {
    throw new ComfyUIJobError(
      503,
      'comfyui_not_configured',
      isComfyUIConfigured() ? 'ComfyUI Engine service is unavailable' : 'ComfyUI is not configured',
    );
  }
  return target;
}

function jobTimeoutMs(): number {
  return DEFAULT_JOB_TIMEOUT_MS;
}

function parseOutputs(value: string): ComfyUIOutputFile[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ComfyUIOutputFile => (
      isRecord(item) && typeof item.filename === 'string'
    ));
  } catch {
    return [];
  }
}

function publicJob(row: ComfyUIJobRow): ComfyUIJob {
  return {
    job_id: row.id,
    prompt_id: row.promptId,
    status: row.status,
    source: row.source,
    outputs: parseOutputs(row.outputsJson),
    error: row.error,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    last_checked_at: row.lastCheckedAt,
    completed_at: row.completedAt,
    submitted_at: row.submittedAt,
    started_at: row.startedAt,
  };
}

function getRowById(id: string): ComfyUIJobRow | undefined {
  return getDb().prepare(`${JOB_SELECT} WHERE id = ?`).get(id) as ComfyUIJobRow | undefined;
}

function truncateMessage(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return (text || 'Unknown ComfyUI error').slice(0, 1_000);
}

function connectionFailureLabel(error: unknown): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (isRecord(current)) {
      if (typeof current.code === 'string' && current.code) return current.code;
      current = current.cause;
      continue;
    }
    break;
  }
  return error instanceof Error && error.name ? error.name : 'connection error';
}

async function requestJson(path: string, init: RequestInit = {}): Promise<unknown> {
  const target = comfyTarget();
  let response: Response;
  try {
    response = await fetchWithUpstreamTimeout(
      `${target.baseUrl}${path}`,
      { ...init, headers: { ...target.headers, ...(init.headers as Record<string, string> | undefined) } },
      MONITOR_REQUEST_TIMEOUT_MS,
    );
  } catch (error) {
    throw new ComfyUIJobError(
      502,
      'comfyui_upstream_unreachable',
      `ComfyUI upstream connection failed (${connectionFailureLabel(error)})`,
    );
  }
  const body = await readUpstreamFetchBody(response, MAX_JSON_BYTES);
  let parsed: unknown;
  try {
    parsed = body.length > 0 ? JSON.parse(body.toString('utf8')) : {};
  } catch {
    throw new ComfyUIJobError(502, 'comfyui_invalid_response', `ComfyUI returned invalid JSON (${response.status})`);
  }
  if (!response.ok) {
    const detail = isRecord(parsed)
      ? parsed.message ?? parsed.error ?? parsed.detail ?? `status ${response.status}`
      : `status ${response.status}`;
    throw new ComfyUIJobError(502, 'comfyui_upstream_error', `ComfyUI request failed: ${truncateMessage(detail)}`);
  }
  return parsed;
}

function requireWorkflow(payload: unknown): Record<string, unknown> {
  if (!isRecord(payload) || !isRecord(payload.prompt)) {
    throw new ComfyUIJobError(400, 'invalid_request', 'ComfyUI prompt must include a native workflow object');
  }
  return payload;
}

export async function submitComfyUIJob(
  apiKeyId: string,
  input: unknown,
  source: ComfyUIJobSource = 'durable',
  agent?: { submissionId: string; digest: string; inputFiles: string[] },
): Promise<ComfyUIJob> {
  if (isComfyUIMaintenanceLocked()) {
    throw new ComfyUIJobError(423, 'comfyui_maintenance_locked', 'ComfyUI is temporarily paused for plugin maintenance');
  }
  const payload = requireWorkflow(input);
  const payloadJson = JSON.stringify(payload);
  if (!agent && Buffer.byteLength(payloadJson) > MAX_JSON_BYTES) {
    throw new ComfyUIJobError(413, 'comfyui_prompt_too_large', 'ComfyUI workflow exceeds the 8 MB limit');
  }
  const id = `comfyui_${crypto.randomUUID()}`;
  const now = Date.now();
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (agent) {
      const prior = db.prepare('SELECT job_id,digest FROM comfyui_submission_ids WHERE api_key_id=? AND submission_id=?')
        .get(apiKeyId, agent.submissionId) as { job_id: string; digest: string } | undefined;
      if (prior) {
        if (prior.digest !== agent.digest) throw new ComfyUIJobError(409, 'submission_conflict', 'Submission id has different content');
        const result = getComfyUIJob(apiKeyId, prior.job_id)!;
        db.exec('COMMIT');
        return result;
      }
      for (const file of agent.inputFiles) ownedInput(apiKeyId, file);
    }
    db.prepare(`
      INSERT INTO comfyui_jobs (id, api_key_id, status, source, payload, created_at, updated_at)
      VALUES (?, ?, 'queued', ?, ?, ?, ?)
    `).run(id, apiKeyId, source, payloadJson, now, now);
    if (agent) {
      db.prepare('INSERT INTO comfyui_submission_ids(api_key_id,submission_id,digest,job_id) VALUES(?,?,?,?)')
        .run(apiKeyId, agent.submissionId, agent.digest, id);
      for (const file of new Set(agent.inputFiles)) {
        db.prepare('INSERT INTO comfyui_task_inputs(job_id,file_id) VALUES(?,?)').run(id, file);
        db.prepare('UPDATE comfyui_input_files SET attached=1 WHERE id=?').run(file);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  if (agent) {
    void dispatchNextComfyUIJob().catch(() => {});
    return publicJob(getRowById(id)!);
  }
  const dispatch = await dispatchNextComfyUIJob();
  if (dispatch?.jobId === id && dispatch.error) throw dispatch.error;
  return publicJob(getRowById(id)!);
}

export function listComfyUIJobs(apiKeyId: string, limit = 50): ComfyUIJob[] {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100);
  const rows = getDb().prepare(`
    ${JOB_SELECT}
    WHERE api_key_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(apiKeyId, safeLimit) as unknown as ComfyUIJobRow[];
  return rows.map(publicJob);
}

export function getComfyUIJob(apiKeyId: string, jobId: string): ComfyUIJob | null {
  const row = getDb().prepare(`
    ${JOB_SELECT}
    WHERE id = ? AND api_key_id = ?
  `).get(jobId, apiKeyId) as ComfyUIJobRow | undefined;
  return row ? publicJob(row) : null;
}

export function getComfyUIJobOwnerId(jobId: string): string | null {
  const row = getDb().prepare(`SELECT api_key_id AS apiKeyId FROM comfyui_jobs WHERE id = ?`)
    .get(jobId) as { apiKeyId?: string } | undefined;
  return row?.apiKeyId ?? null;
}

export function getComfyUIJobOutput(apiKeyId: string, jobId: string, index: number): ComfyUIOutputFile | null {
  const job = getComfyUIJob(apiKeyId, jobId);
  if (!job || job.status !== 'completed') return null;
  return job.outputs[index] ?? null;
}

function nativeQueueItem(row: ComfyUIJobRow): unknown[] {
  let payload: Record<string, unknown> = {};
  try {
    payload = row.payloadJson ? JSON.parse(row.payloadJson) as Record<string, unknown> : {};
  } catch {
    payload = {};
  }
  return [
    row.createdAt,
    row.promptId ?? row.id,
    isRecord(payload.prompt) ? payload.prompt : {},
    isRecord(payload.extra_data) ? payload.extra_data : {},
    Array.isArray(payload.outputs_to_execute) ? payload.outputs_to_execute : [],
  ];
}

export function getComfyUINativeQueue(apiKeyId: string): { queue_running: unknown[][]; queue_pending: unknown[][] } {
  const rows = getDb().prepare(`
    ${JOB_SELECT}
    WHERE api_key_id = ? AND status IN ('submitting', 'queued', 'running')
    ORDER BY created_at ASC
  `).all(apiKeyId) as unknown as ComfyUIJobRow[];
  return {
    queue_running: rows.filter((row) => row.status === 'running' || row.status === 'submitting').map(nativeQueueItem),
    queue_pending: rows.filter((row) => row.status === 'queued').map(nativeQueueItem),
  };
}

function ownedRowForVisiblePrompt(apiKeyId: string, visiblePromptId: string): ComfyUIJobRow | undefined {
  return getDb().prepare(`
    ${JOB_SELECT}
    WHERE api_key_id = ? AND (id = ? OR prompt_id = ?)
    LIMIT 1
  `).get(apiKeyId, visiblePromptId, visiblePromptId) as ComfyUIJobRow | undefined;
}

function registerHistoryCompletion(row: ComfyUIJobRow, entry: unknown): boolean {
  if (!isRecord(entry) || !isRecord(entry.status) || entry.status.completed !== true || historyError(entry)) return true;
  const now = Date.now();
  getDb().prepare(`
    UPDATE comfyui_jobs SET status = 'completed', outputs = ?, error = NULL,
      updated_at = ?, last_checked_at = ?, completed_at = COALESCE(completed_at, ?)
    WHERE id = ? AND status IN ('submitting', 'queued', 'running', 'completed')
  `).run(JSON.stringify(extractOutputFiles(entry)), now, now, now, row.id);
  const current = getDb().prepare('SELECT status FROM comfyui_jobs WHERE id = ?').get(row.id) as { status: string } | undefined;
  return current?.status === 'completed';
}

export async function getComfyUINativeHistory(apiKeyId: string, visiblePromptId?: string): Promise<Record<string, unknown>> {
  const rows = visiblePromptId
    ? [ownedRowForVisiblePrompt(apiKeyId, visiblePromptId)].filter((row): row is ComfyUIJobRow => !!row)
    : getDb().prepare(`
        ${JOB_SELECT}
        WHERE api_key_id = ? AND prompt_id IS NOT NULL
        ORDER BY created_at DESC
        LIMIT 50
      `).all(apiKeyId) as unknown as ComfyUIJobRow[];
  const result: Record<string, unknown> = {};
  if (!visiblePromptId) {
    try {
      const upstream = await requestJson('/history?max_items=200');
      if (!isRecord(upstream)) return result;
      for (const row of rows) {
        if (row.promptId && upstream[row.promptId] !== undefined && !explicitHistoryError(upstream)
            && registerHistoryCompletion(row, upstream[row.promptId])) {
          result[row.promptId] = upstream[row.promptId];
        }
      }
    } catch {
      // Durable Hub jobs remain available while native history is offline.
    }
    return result;
  }
  await Promise.all(rows.map(async (row) => {
    const visibleId = visiblePromptId ?? row.promptId ?? row.id;
    if (!row.promptId) return;
    try {
      const upstream = await requestJson(`/history/${encodeURIComponent(row.promptId)}`);
      const entry = isRecord(upstream) ? upstream[row.promptId] : undefined;
      if (entry !== undefined && !explicitHistoryError(upstream) && registerHistoryCompletion(row, entry)) result[visibleId] = entry;
    } catch {
      // A temporarily unavailable history endpoint is represented as absent;
      // the durable Hub job remains available through /api/comfyui/jobs.
    }
  }));
  return result;
}

export function canAccessComfyUIOutput(
  apiKeyId: string,
  filename: string,
  subfolder = '',
  type = '',
): boolean {
  return getOwnedComfyUIOutput(apiKeyId, filename, subfolder, type) !== null;
}

export function getOwnedComfyUIOutput(
  apiKeyId: string,
  filename: string,
  subfolder = '',
  type = '',
): ComfyUIOutputFile | null {
  const rows = getDb().prepare(`
    SELECT outputs FROM comfyui_jobs
    WHERE api_key_id = ? AND status = 'completed' AND instr(outputs, ?) > 0
  `).all(apiKeyId, filename) as Array<{ outputs: string }>;
  for (const row of rows) {
    const match = parseOutputs(row.outputs).find((file) => (
      file.filename === filename &&
      (file.subfolder ?? '') === subfolder &&
      (file.type ?? '') === type
    ));
    if (match) return match;
  }
  return null;
}

export function ownsComfyUIPrompt(apiKeyId: string, promptId: string): boolean {
  return !!ownedRowForVisiblePrompt(apiKeyId, promptId)?.promptId;
}

async function cancelUpstreamPrompt(promptId: string): Promise<void> {
  const queue = await loadQueueState();
  if (queue?.running.has(promptId)) {
    await requestJson('/interrupt', { method: 'POST' });
    return;
  }
  await requestJson('/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ delete: [promptId] }),
  });
}

export async function cancelComfyUIJob(apiKeyId: string, visiblePromptId: string): Promise<boolean> {
  const row = ownedRowForVisiblePrompt(apiKeyId, visiblePromptId);
  if (!row || !ACTIVE_STATUSES.includes(row.status)) return false;
  if (row.promptId) {
    await cancelUpstreamPrompt(row.promptId);
  }
  const now = Date.now();
  const cancelled = getDb().prepare(`
    UPDATE comfyui_jobs
    SET status = 'cancelled', updated_at = ?, completed_at = ?
    WHERE id = ? AND status IN ('submitting', 'queued', 'running')
  `).run(now, now, row.id);
  if (Number(cancelled.changes) !== 1) return false;
  await dispatchNextComfyUIJob();
  return true;
}

function extractOutputFiles(entry: unknown): ComfyUIOutputFile[] {
  if (!isRecord(entry) || !isRecord(entry.outputs)) return [];
  const files: ComfyUIOutputFile[] = [];
  const seen = new Set<string>();
  for (const node of Object.values(entry.outputs)) {
    if (!isRecord(node)) continue;
    for (const field of ['gifs', 'videos', 'images', 'audio']) {
      const entries = Array.isArray(node[field]) ? node[field] : [];
      for (const candidate of entries) {
        if (!isRecord(candidate) || typeof candidate.filename !== 'string') continue;
        const file: ComfyUIOutputFile = { filename: candidate.filename };
        if (typeof candidate.subfolder === 'string' && candidate.subfolder) file.subfolder = candidate.subfolder;
        if (typeof candidate.type === 'string' && candidate.type) file.type = candidate.type;
        const key = `${file.type ?? ''}\0${file.subfolder ?? ''}\0${file.filename}`;
        if (!seen.has(key)) {
          seen.add(key);
          files.push(file);
        }
      }
    }
  }
  return files;
}

function explicitHistoryError(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.error === 'string' && value.error) {
    const message = typeof value.message === 'string' && value.message
      ? `: ${value.message}`
      : '';
    return truncateMessage(`${value.error}${message}`);
  }
  if (isRecord(value.error)) {
    const errorCode = typeof value.error.error === 'string' && value.error.error
      ? value.error.error
      : typeof value.error.code === 'string' && value.error.code
        ? value.error.code
        : null;
    const message = typeof value.error.message === 'string' && value.error.message
      ? value.error.message
      : null;
    if (errorCode || message) return truncateMessage([errorCode, message].filter(Boolean).join(': '));
  }
  return null;
}

function historyError(entry: unknown): string | null {
  const explicitError = explicitHistoryError(entry);
  if (explicitError) return explicitError;
  if (!isRecord(entry) || !isRecord(entry.status)) return null;
  if (entry.status.status_str === 'error') {
    return truncateMessage(entry.status.messages ?? 'ComfyUI workflow failed');
  }
  const messages = Array.isArray(entry.status.messages) ? entry.status.messages : [];
  const executionError = messages.find((message) => (
    Array.isArray(message) && message[0] === 'execution_error'
  ));
  return executionError ? truncateMessage(executionError) : null;
}

interface QueueState {
  running: Set<string>;
  queued: Set<string>;
}

interface DispatchResult {
  jobId: string;
  error?: ComfyUIJobError;
}

function queuePromptIds(value: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(value)) return ids;
  for (const item of value) {
    if (Array.isArray(item) && typeof item[1] === 'string') ids.add(item[1]);
  }
  return ids;
}

async function loadQueueState(): Promise<QueueState | null> {
  try {
    const value = await requestJson('/queue');
    if (!isRecord(value)) return null;
    return {
      running: queuePromptIds(value.queue_running),
      queued: queuePromptIds(value.queue_pending),
    };
  } catch (error) {
    console.warn('[comfyui-jobs] failed to read queue:', error instanceof Error ? error.message : error);
    return null;
  }
}

function nextPendingRow(): ComfyUIJobRow | undefined {
  const owner = getDb().prepare(`
    WITH owner_queue AS (
      SELECT pending.api_key_id AS apiKeyId,
             MIN(pending.created_at) AS oldestCreatedAt,
             COALESCE((
               SELECT MAX(served.submitted_at)
               FROM comfyui_jobs served
               WHERE served.api_key_id = pending.api_key_id
             ), 0) AS lastServedAt
      FROM comfyui_jobs pending
      WHERE pending.status = 'queued' AND pending.prompt_id IS NULL
      GROUP BY pending.api_key_id
    )
    SELECT apiKeyId
    FROM owner_queue
    ORDER BY lastServedAt ASC, oldestCreatedAt ASC, apiKeyId ASC
    LIMIT 1
  `).get() as { apiKeyId: string } | undefined;
  if (!owner) return undefined;
  return getDb().prepare(`
    ${JOB_SELECT}
    WHERE api_key_id = ? AND status = 'queued' AND prompt_id IS NULL
    ORDER BY created_at ASC, rowid ASC
    LIMIT 1
  `).get(owner.apiKeyId) as ComfyUIJobRow | undefined;
}

async function dispatchNextUnlocked(): Promise<DispatchResult | null> {
  if (isComfyUIMaintenanceLocked()) return null;
  const queue = await loadQueueState();
  // The queue probe yields to the event loop; a maintenance action may have
  // acquired the lock while it was in flight.
  if (isComfyUIMaintenanceLocked()) return null;
  if (!queue) return null;
  const upstreamIds = new Set([...queue.running, ...queue.queued]);
  const claimed = getDb().prepare(`SELECT prompt_id FROM comfyui_jobs
    WHERE (prompt_id IS NOT NULL OR status='submitting') AND status IN ('submitting','queued','running')`)
    .all() as { prompt_id: string | null }[];
  const reserved = claimed.filter(row => !row.prompt_id || !upstreamIds.has(row.prompt_id)).length;
  if (upstreamIds.size + reserved >= 2) return null;

  const row = nextPendingRow();
  if (!row || !row.payloadJson) return null;
  const startedAt = Date.now();
  const claim = getDb().prepare(`
    UPDATE comfyui_jobs
    SET status = 'submitting', updated_at = ?, started_at = COALESCE(started_at, ?)
    WHERE id = ? AND status = 'queued' AND prompt_id IS NULL
  `).run(startedAt, startedAt, row.id);
  if (Number(claim.changes) !== 1) return null;

  try {
    const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
    const inputs = getDb().prepare('SELECT file_id FROM comfyui_task_inputs WHERE job_id=?').all(row.id) as { file_id: string }[];
    if (inputs.length) {
      const { ensureComfyUser } = await import('./comfyuiNative');
      const comfyUser = await ensureComfyUser(row.apiKeyId);
      const limit = await uploadLimit();
      for (const input of inputs) await uploadStagedFile(row.apiKeyId, input.file_id, comfyUser, limit);
    }
    const stillClaimed = getRowById(row.id);
    if (!stillClaimed || stillClaimed.status !== 'submitting' || isComfyUIMaintenanceLocked()) {
      if (stillClaimed?.status === 'submitting') getDb().prepare("UPDATE comfyui_jobs SET status='queued',started_at=NULL WHERE id=?").run(row.id);
      return { jobId: row.id };
    }
    const clientId = row.source === 'native' && typeof payload.client_id === 'string' && payload.client_id
      ? payload.client_id
      : row.id;
    const response = await requestJson('/prompt', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(() => {
          const user = getDb().prepare('SELECT comfy_user_id FROM comfyui_users WHERE api_key_id=?').get(row.apiKeyId) as { comfy_user_id: string } | undefined;
          return user ? { 'comfy-user': user.comfy_user_id } : {} as Record<string,string>;
        })(),
      },
      body: JSON.stringify({ ...payload, client_id: clientId }),
    });
    const promptId = isRecord(response) && typeof response.prompt_id === 'string'
      ? response.prompt_id
      : '';
    if (!promptId) throw new ComfyUIJobError(502, 'comfyui_missing_prompt_id', 'ComfyUI did not return a prompt id');
    const submittedAt = Date.now();
    const submitted = getDb().prepare(`
      UPDATE comfyui_jobs
      SET prompt_id = ?, status = 'queued', error = NULL, updated_at = ?, submitted_at = ?
      WHERE id = ? AND status = 'submitting' AND prompt_id IS NULL
    `).run(promptId, submittedAt, submittedAt, row.id);
    if (Number(submitted.changes) !== 1) {
      // Cancellation or timeout won the race while the upstream request was
      // in flight. Do not resurrect the durable job; best-effort removal
      // prevents the orphaned prompt from consuming the shared GPU.
      try {
        await cancelUpstreamPrompt(promptId);
      } catch (cancelError) {
        console.warn(
          `[comfyui-jobs] failed to cancel orphaned prompt ${promptId}:`,
          cancelError instanceof Error ? cancelError.message : cancelError,
        );
      }
    }
    return { jobId: row.id };
  } catch (error) {
    const comfyuiError = error instanceof ComfyUIJobError
      ? error
      : new ComfyUIJobError(502, 'comfyui_upstream_error', error instanceof Error ? error.message : String(error));
    const failedAt = Date.now();
    const failed = getDb().prepare(`
      UPDATE comfyui_jobs
      SET status = 'failed', error = ?, updated_at = ?, completed_at = ?
      WHERE id = ? AND status = 'submitting'
    `).run(comfyuiError.message.slice(0, 1_000), failedAt, failedAt, row.id);
    return Number(failed.changes) === 1
      ? { jobId: row.id, error: comfyuiError }
      : { jobId: row.id };
  }
}

export function dispatchNextComfyUIJob(): Promise<DispatchResult | null> {
  if (dispatchInFlight) return dispatchInFlight;
  dispatchInFlight = dispatchNextUnlocked().finally(() => {
    dispatchInFlight = null;
  });
  return dispatchInFlight;
}

function setChecked(jobId: string, status?: ComfyUIJobStatus): void {
  const now = Date.now();
  if (status) {
    getDb().prepare(`
      UPDATE comfyui_jobs
      SET status = ?, updated_at = ?, last_checked_at = ?
      WHERE id = ? AND status IN ('submitting', 'queued', 'running')
    `).run(status, now, now, jobId);
  } else {
    getDb().prepare(`UPDATE comfyui_jobs SET last_checked_at = ? WHERE id = ?`).run(now, jobId);
  }
}

async function refreshJob(row: ComfyUIJobRow, queue: QueueState | null): Promise<void> {
  if (!row.promptId) {
    setChecked(row.id);
    return;
  }
  try {
    const history = await requestJson(`/history/${encodeURIComponent(row.promptId)}`);
    // Some upstream/proxy error envelopes can retain a stale completed flag.
    // Never let an explicit error response reach the success branch below.
    const responseError = explicitHistoryError(history);
    if (responseError) {
      const now = Date.now();
      getDb().prepare(`
        UPDATE comfyui_jobs
        SET status = 'failed', error = ?, updated_at = ?, last_checked_at = ?, completed_at = ?
        WHERE id = ? AND status IN ('submitting', 'queued', 'running')
      `).run(responseError, now, now, now, row.id);
      return;
    }
    const entry = isRecord(history) ? history[row.promptId] : undefined;
    const error = historyError(entry);
    if (error) {
      const now = Date.now();
      getDb().prepare(`
        UPDATE comfyui_jobs
        SET status = 'failed', error = ?, updated_at = ?, last_checked_at = ?, completed_at = ?
        WHERE id = ? AND status IN ('submitting', 'queued', 'running')
      `).run(error, now, now, now, row.id);
      return;
    }

    const files = extractOutputFiles(entry);
    const completed = isRecord(entry) && isRecord(entry.status) && entry.status.completed === true;
    if (completed || files.length > 0) {
      const now = Date.now();
      getDb().prepare(`
        UPDATE comfyui_jobs
        SET status = 'completed', outputs = ?, error = NULL,
            updated_at = ?, last_checked_at = ?, completed_at = ?
        WHERE id = ? AND status IN ('submitting', 'queued', 'running')
      `).run(JSON.stringify(files), now, now, now, row.id);
      return;
    }

    if (queue?.running.has(row.promptId)) setChecked(row.id, 'running');
    else if (queue?.queued.has(row.promptId)) setChecked(row.id, 'queued');
    else setChecked(row.id);
  } catch (error) {
    // ComfyUI may be temporarily unreachable. Keep the durable job active so a
    // later monitor cycle (including after a hub restart) can recover it.
    console.warn(`[comfyui-jobs] failed to refresh ${row.id}:`, error instanceof Error ? error.message : error);
  }
}

async function refreshAllActiveJobs(): Promise<void> {
  const rows = getDb().prepare(`
    ${JOB_SELECT}
    WHERE status IN (${ACTIVE_STATUSES.map(() => '?').join(', ')})
    ORDER BY created_at ASC
  `).all(...ACTIVE_STATUSES) as unknown as ComfyUIJobRow[];
  if (rows.length === 0) return;

  const queue = await loadQueueState();
  const deadline = Date.now() - jobTimeoutMs();
  const refreshable: ComfyUIJobRow[] = [];
  for (const row of rows) {
    if (row.startedAt === null || row.startedAt > deadline) {
      refreshable.push(row);
      continue;
    }
    try {
      if (row.promptId && queue?.running.has(row.promptId)) {
        await requestJson('/interrupt', { method: 'POST' });
      } else if (row.promptId && queue?.queued.has(row.promptId)) {
        await requestJson('/queue', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete: [row.promptId] }),
        });
      }
    } catch (error) {
      console.warn(`[comfyui-jobs] failed to stop timed-out ${row.id}:`, error instanceof Error ? error.message : error);
    }
    const timedOutAt = Date.now();
    getDb().prepare(`
      UPDATE comfyui_jobs
      SET status = 'timed_out', error = ?, updated_at = ?, last_checked_at = ?, completed_at = ?
      WHERE id = ? AND status IN ('submitting', 'queued', 'running')
    `).run(`ComfyUI execution timeout exceeded ${jobTimeoutMs()} ms`, timedOutAt, timedOutAt, timedOutAt, row.id);
  }
  for (let offset = 0; offset < refreshable.length; offset += 4) {
    await Promise.all(refreshable.slice(offset, offset + 4).map((row) => refreshJob(row, queue)));
  }
  await dispatchNextComfyUIJob();
}

export function refreshComfyUIJobsOnce(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshAllActiveJobs()
    .catch((error) => {
      console.warn('[comfyui-jobs] monitor cycle failed:', error instanceof Error ? error.message : error);
    })
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

export function startComfyUIJobMonitor(): void {
  if (monitorTimer) return;
  startComfyUIMaintenance();
  void refreshComfyUIJobsOnce();
  monitorTimer = setInterval(() => void refreshComfyUIJobsOnce(), MONITOR_INTERVAL_MS);
  monitorTimer.unref();
}

export function stopComfyUIJobMonitorForTests(): void {
  stopComfyUIMaintenance();
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
  refreshInFlight = null;
  dispatchInFlight = null;
}
