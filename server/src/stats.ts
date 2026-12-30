import { getDb, getRequestsLogGeneration } from './db';
import { calcCost, getPricing, MODEL_PRICING } from './auth';
import type { RequestMetadata } from './requestMetadata';
import { computeRequestMetrics, type RequestMetrics } from './requestMetrics';

export interface StatsFilter {
  apiKeyId?: string | null;
  model?: string | null;
  provider?: string;
  providerIsNull?: boolean;
  surface?: UsageSurface;
  fromMs?: number;
  toMs?: number;
}

export type UsageSurface = 'llm' | 'img-gen' | 'comfyui';

export const SURFACE_PATH_CONDITIONS: Record<UsageSurface, string> = {
  llm: "(public_path LIKE '/api/v1/%' OR public_path LIKE '/api/%/v1/%')",
  'img-gen': "(public_path LIKE '/api/image/%' OR public_path LIKE '/api/extra/images/%')",
  'comfyui': "(public_path LIKE '/api/comfyui/%' OR public_path LIKE '/api/extra/comfyui/%')",
};
export const REQUEST_SUCCESS_SQL = "status BETWEEN 200 AND 299 AND (error IS NULL OR error = '')";

function buildConds(f: StatsFilter, opts?: { successOnly?: boolean }): { sql: string; params: (string | number)[] } {
  const conds: string[] = [];
  const params: (string | number)[] = [];
  // Aggregates count successful requests only; the request list keeps error
  // rows (successOnly: false) so users can debug failures.
  if (opts?.successOnly !== false) conds.push('status BETWEEN 200 AND 299');
  if (f.fromMs !== undefined) { conds.push('timestamp >= ?'); params.push(f.fromMs); }
  if (f.toMs !== undefined)   { conds.push('timestamp <= ?'); params.push(f.toMs); }
  if (f.apiKeyId)              { conds.push('api_key_id = ?'); params.push(f.apiKeyId); }
  if (f.model)                 { conds.push('model = ?');     params.push(f.model); }
  if (f.providerIsNull) conds.push('provider IS NULL');
  else if (f.provider !== undefined) { conds.push('provider = ?'); params.push(f.provider); }
  if (f.surface)               { conds.push(SURFACE_PATH_CONDITIONS[f.surface]); }
  return { sql: conds.length > 0 ? conds.join(' AND ') : '1=1', params };
}

export function buildWhere(f: StatsFilter, successOnly = true): { sql: string; params: (string | number)[] } {
  return buildConds(f, { successOnly });
}

/** Window start (ms) covering the last `days` calendar days. */
export function fromMsForDays(days: number): number {
  return Date.now() - Math.min(Math.max(Math.floor(days), 1), 365) * 86_400_000;
}

export interface SummaryRow {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
}

/** Request health for the full scoped log, including failed attempts. */
export interface RequestHealth {
  totalRequests: number;
  successRate: number | null;
}

export interface SummaryTotals extends SummaryRow, RequestHealth {}

const ZERO_SUMMARY: SummaryRow = {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0,
};

export interface RawUsageRow {
  requests?: number;
  costUsd?: number;
  timestamp: number;
  apiKeyId: string | null;
  model: string;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningEffort: string | null;
  metadata: string | null;
}

interface UsageSnapshotRow extends RawUsageRow {
  durationMs: number | null;
  endTsMs: number | null;
  firstTokenTsMs: number | null;
  lastTokenTsMs: number | null;
  stream: number;
}

interface UsageSnapshotCacheEntry {
  expiresAt: number;
  rows?: UsageSnapshotRow[];
  daily?: DailyUsageBundle;
  points?: PerfPoints;
}

// The admin Usage page requests the daily bundle and performance series
// together. Both used to scan and materialize the same success rows
// independently, which made a busy request log needlessly expensive to read.
// Keep a very short cache of the shared raw snapshot so the two endpoints can
// reuse one bounded read without turning the dashboard into a historical
// cache. A five-second bucket also keeps the rolling range stable between the
// two HTTP requests while limiting visible staleness.
const USAGE_SNAPSHOT_CACHE_TTL_MS = 5_000;
const USAGE_SNAPSHOT_CACHE_BUCKET_MS = 5_000;
const USAGE_SNAPSHOT_CACHE_MAX_ENTRIES = 4;
const usageSnapshotCache = new Map<string, UsageSnapshotCacheEntry>();

function n(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function rawRows(whereSql: string, params: (string | number)[]): Iterable<RawUsageRow> {
  return getDb().prepare(`
    SELECT timestamp,
           api_key_id         AS apiKeyId,
           model,
           provider,
           input_tokens       AS inputTokens,
           output_tokens      AS outputTokens,
           cache_read_tokens  AS cacheReadTokens,
           cache_write_tokens AS cacheWriteTokens,
           reasoning_effort   AS reasoningEffort,
           metadata
    FROM requests WHERE ${whereSql}
  `).iterate(...params) as unknown as Iterable<RawUsageRow>;
}

function projection(f: StatsFilter & { days: number }): UsageSnapshotCacheEntry {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const fromMs = f.fromMs ?? fromMsForDays(days);
  const key = JSON.stringify([
    days, getRequestsLogGeneration(), localDate(Date.now()),
    f.apiKeyId ?? '',
    f.model ?? '',
    f.provider ?? null,
    f.providerIsNull ?? false,
    f.surface ?? '',
    f.toMs ?? '',
    Math.floor(fromMs / USAGE_SNAPSHOT_CACHE_BUCKET_MS),
  ]);
  const now = Date.now();
  const cached = usageSnapshotCache.get(key);
  if (cached && cached.expiresAt > now) return cached;
  for (const [id, entry] of usageSnapshotCache) {
    if (entry.expiresAt <= now) usageSnapshotCache.delete(id);
  }
  const entry = { expiresAt: now + USAGE_SNAPSHOT_CACHE_TTL_MS };
  usageSnapshotCache.set(key, entry);
  while (usageSnapshotCache.size > USAGE_SNAPSHOT_CACHE_MAX_ENTRIES) {
    usageSnapshotCache.delete(usageSnapshotCache.keys().next().value!);
  }
  const timer = setTimeout(() => {
    if (usageSnapshotCache.get(key) === entry) usageSnapshotCache.delete(key);
  }, USAGE_SNAPSHOT_CACHE_TTL_MS);
  timer.unref();
  return entry;
}

function usageSnapshot(f: StatsFilter & { days: number }, entry = projection(f)): UsageSnapshotRow[] {
  if (entry.rows) return entry.rows;
  const w = buildWhere({ ...f, fromMs: f.fromMs ?? fromMsForDays(f.days) });
  const rows = getDb().prepare(`
    SELECT timestamp,
           api_key_id         AS apiKeyId,
           model,
           provider,
           input_tokens       AS inputTokens,
           output_tokens      AS outputTokens,
           cache_read_tokens  AS cacheReadTokens,
           cache_write_tokens AS cacheWriteTokens,
           CASE WHEN model GLOB 'gpt-image*' THEN metadata END AS metadata,
           duration_ms        AS durationMs,
           end_ts_ms          AS endTsMs,
           first_token_ts_ms  AS firstTokenTsMs,
           last_token_ts_ms   AS lastTokenTsMs,
           stream
    FROM requests WHERE ${w.sql} ORDER BY timestamp
  `).all(...w.params) as unknown as UsageSnapshotRow[];
  entry.rows = rows;
  return rows;
}

export function rowCost(row: Pick<RawUsageRow, 'timestamp' | 'model' | 'provider' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'metadata'>): number {
  // Bill from the current table at query time; the historical timestamp is
  // carried for future time-based billing periods only.
  return calcCost(
    row.model,
    n(row.inputTokens),
    n(row.outputTokens),
    n(row.cacheReadTokens),
    n(row.cacheWriteTokens),
    row.model?.startsWith('gpt-image') ? parseMetadata(row.metadata) : null,
    row.timestamp,
    row.provider,
  );
}

function addSummary(acc: SummaryRow, row: RawUsageRow): SummaryRow {
  return addSummaryWithCost(acc, row, rowCost(row));
}

function addSummaryWithCost(acc: SummaryRow, row: RawUsageRow, costUsd: number): SummaryRow {
  acc.inputTokens += n(row.inputTokens);
  acc.outputTokens += n(row.outputTokens);
  acc.cacheReadTokens += n(row.cacheReadTokens);
  acc.cacheWriteTokens += n(row.cacheWriteTokens);
  acc.costUsd += costUsd;
  acc.requests += row.requests ?? 1;
  return acc;
}

function summarizeRows(rows: Iterable<RawUsageRow>): SummaryRow {
  const total = { ...ZERO_SUMMARY };
  for (const row of rows) addSummary(total, row);
  return total;
}

export function summary(f: StatsFilter = {}): SummaryTotals {
  const w = buildWhere(f);
  const totals = summarizeRows(rawRows(w.sql, w.params));
  const health = requestHealth(f);
  return { ...totals, ...health };
}

/**
 * Count all logged attempts independently from the success-only accounting
 * aggregates. A 2xx row with an in-band stream error is not successful even
 * though its HTTP status was already committed to the client.
 */
export function requestHealth(f: StatsFilter = {}): RequestHealth {
  const w = buildConds(f, { successOnly: false });
  const row = getDb().prepare(`
    SELECT COUNT(*) AS totalRequests,
           COALESCE(SUM(CASE
             WHEN ${REQUEST_SUCCESS_SQL} THEN 1
             ELSE 0
           END), 0) AS successfulRequests
    FROM requests WHERE ${w.sql}
  `).get(...w.params) as { totalRequests: number; successfulRequests: number };
  const totalRequests = n(row.totalRequests);
  const successfulRequests = n(row.successfulRequests);
  return {
    totalRequests,
    successRate: totalRequests > 0 ? successfulRequests / totalRequests : null,
  };
}

export interface ModelBreakdown extends SummaryRow {
  provider: string | null;
  model: string;
  pricing: ReturnType<typeof getPricing>;
  reasoning: ReasoningBreakdown[];
}

export interface ReasoningBreakdown extends SummaryRow {
  effort: string;
}

interface ModelGroupAcc {
  provider: string | null;
  model: string;
  summary: SummaryRow;
  reasoning: Map<string, SummaryRow>;
}

function accumulateModelRow(
  grouped: Map<string, ModelGroupAcc>,
  row: RawUsageRow,
  costUsd: number,
  effort: string,
): void {
  const key = `${row.provider ?? '\0'}\x01${row.model}`;
  let current = grouped.get(key);
  if (!current) {
    current = { provider: row.provider, model: row.model, summary: { ...ZERO_SUMMARY }, reasoning: new Map<string, SummaryRow>() };
    grouped.set(key, current);
  }
  addSummaryWithCost(current.summary, row, costUsd);
  let reasoningCurrent = current.reasoning.get(effort);
  if (!reasoningCurrent) {
    reasoningCurrent = { ...ZERO_SUMMARY };
    current.reasoning.set(effort, reasoningCurrent);
  }
  addSummaryWithCost(reasoningCurrent, row, costUsd);
}

function finalizeModelGroups(grouped: Map<string, ModelGroupAcc>): ModelBreakdown[] {
  const out: ModelBreakdown[] = [];
  for (const row of grouped.values()) {
    out.push({
      provider: row.provider,
      model: row.model,
      ...row.summary,
      pricing: getPricing(row.model, row.provider),
      reasoning: reasoningBreakdowns(row.reasoning),
    });
  }
  return out;
}

export function byModel(f: StatsFilter = {}): ModelBreakdown[] {
  const w = buildWhere(f);
  const grouped = new Map<string, ModelGroupAcc>();
  for (const row of rawRows(w.sql, w.params)) {
    const costUsd = rowCost(row);
    const effort = reasoningEffortForRow(row);
    accumulateModelRow(grouped, row, costUsd, effort);
  }
  return finalizeModelGroups(grouped);
}

interface AdminOverviewResult {
  models: ModelBreakdown[];
  grandTotal: SummaryTotals;
  modelsByKeyId: Map<string, ModelBreakdown[]>;
}

let adminOverviewCache: {
  db: ReturnType<typeof getDb>;
  generation: number;
  count: number;
  maxId: number;
  result: AdminOverviewResult;
} | null = null;

/**
 * Single-pass overview projection for GET /admin/api/stats.
 * Replaces separate full-table scans for byModel(), summary(), and N per-key
 * byModel({ apiKeyId }) calls with one read and one metadata/cost pass, and
 * caches the result across polls while the requests table is unchanged.
 */
export function adminOverviewStats(): AdminOverviewResult {
  const db = getDb();
  const generation = getRequestsLogGeneration();
  const sig = db.prepare('SELECT (SELECT COUNT(*) FROM requests) AS count, COALESCE(MAX(rowid), 0) AS maxId FROM requests').get() as { count: number; maxId: number };
  if (
    adminOverviewCache
    && adminOverviewCache.db === db
    && adminOverviewCache.generation === generation
    && adminOverviewCache.count === sig.count
    && adminOverviewCache.maxId === sig.maxId
  ) {
    return adminOverviewCache.result;
  }

  const w = buildWhere({});
  const result = overviewFrom(rawRows(w.sql, w.params), requestHealth({}));
  adminOverviewCache = { db, generation, count: sig.count, maxId: sig.maxId, result };
  return result;
}

export function overviewFrom(rows: Iterable<RawUsageRow>, health: RequestHealth): AdminOverviewResult {
  const globalGrouped = new Map<string, ModelGroupAcc>();
  const keyGrouped = new Map<string, Map<string, ModelGroupAcc>>();
  const grandSummary: SummaryRow = { ...ZERO_SUMMARY };

  for (const row of rows) {
    const costUsd = row.costUsd ?? rowCost(row);
    const effort = reasoningEffortForRow(row);
    addSummaryWithCost(grandSummary, row, costUsd);
    accumulateModelRow(globalGrouped, row, costUsd, effort);
    if (row.apiKeyId) {
      let byKey = keyGrouped.get(row.apiKeyId);
      if (!byKey) {
        byKey = new Map<string, ModelGroupAcc>();
        keyGrouped.set(row.apiKeyId, byKey);
      }
      accumulateModelRow(byKey, row, costUsd, effort);
    }
  }

  const modelsByKeyId = new Map<string, ModelBreakdown[]>();
  for (const [keyId, grouped] of keyGrouped.entries()) {
    modelsByKeyId.set(keyId, finalizeModelGroups(grouped));
  }

  return {
    models: finalizeModelGroups(globalGrouped),
    grandTotal: { ...grandSummary, ...health },
    modelsByKeyId,
  };
}

export interface DailyRow extends SummaryRow {
  date: string;
}


export function localDate(timestamp: number): string {
  const d = new Date(timestamp);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Dense calendar-day axis for the rolling usage window [now − days·24h,
 * now]: every calendar day the window INTERSECTS, oldest → newest.
 *
 * For every `days` value the historical axis also kept the head day's
 * partial rows (window start `now − days` always lands MID-CALENDAR DAY)
 * off-axis; the `days + 1` slot covers the full intersection. The user-
 * visible consequence is largest at days = 1: a rolling 24h window always
 * crosses local midnight, so the axis is [yesterday, today] (partial
 * yesterday + partial today) instead of a single today slot — which
 * silently dropped the whole previous-calendar half of the 24h window
 * from every chart while the summary cards still counted it.
 *
 * Days are stepped by the local NOON marker: a fixed 24h ms increment
 * can miscount calendar days across DST folds; noon local is safe.
 */
export function dailyDates(days: number): string[] {
  const now = Date.now();
  const out: string[] = [];
  const cursor = new Date(now - days * 86_400_000);
  cursor.setHours(12, 0, 0, 0);
  const end = localDate(now);
  for (;;) {
    const ymd = localDate(cursor.getTime());
    out.push(ymd);
    if (ymd === end) break;
    cursor.setTime(cursor.getTime() + 86_400_000);
  }
  return out;
}

/** Daily totals, contiguous and zero-filled across EVERY calendar day the rolling window intersects (days+1 slots; head/tail days are partial, matching the data scope). */
export function daily(f: StatsFilter & { days: number }): DailyRow[] {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const fromMs = f.fromMs ?? fromMsForDays(days);
  const w = buildWhere({ ...f, fromMs });
  const grouped = new Map<string, SummaryRow>();
  for (const row of rawRows(w.sql, w.params)) {
    const date = localDate(row.timestamp);
    const current = grouped.get(date) ?? { ...ZERO_SUMMARY };
    addSummary(current, row);
    grouped.set(date, current);
  }

  return dailyDates(days).map((date) => ({ date, ...(grouped.get(date) ?? ZERO_SUMMARY) }));
}

export interface DailyByKeyRow extends SummaryRow {
  date: string;
  apiKeyId: string | null;
}

/**
 * Daily totals split per api_key. Used by the admin chart when no key filter
 * is selected, so each day's bar can be stacked by which key drove the volume.
 * Returned rows are sparse — the consumer fills missing (date, key) cells
 * with zeros if it needs a dense matrix.
 */
export interface DailyByModelRow extends SummaryRow {
  provider: string | null;
  date: string;
  model: string;
}

export interface DailyUsageBundle {
  days: number;
  summary: SummaryTotals;
  series: DailyRow[];
  byKey: DailyByKeyRow[];
  byModel: DailyByModelRow[];
  modelTotals: Array<SummaryRow & { model: string; provider: string | null }>;
}

/**
 * The Admin LLM page needs the daily series, model split, key split, and
 * summary for the same scope. Keep those success-only aggregates on one raw
 * request read so a large request log is not scanned and repriced four times
 * before the first usage paint. Request health remains a separate cheap SQL
 * aggregate because it intentionally includes failed rows.
 */
export function dailyUsageBundle(f: StatsFilter & { days: number }): DailyUsageBundle {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const fromMs = f.fromMs ?? fromMsForDays(days);
  const scoped = { ...f, fromMs };
  const entry = projection({ ...scoped, days });
  if (entry.daily) return entry.daily;
  const rows = usageSnapshot({ ...scoped, days }, entry);
  if (entry.points) delete entry.rows;
  return entry.daily = dailyFrom(rows, days, requestHealth(scoped));
}

export function dailyFrom(rows: Iterable<RawUsageRow>, days: number, health: RequestHealth): DailyUsageBundle {
  const summaryRow = { ...ZERO_SUMMARY };
  const byDate = new Map<string, SummaryRow>();
  const byKey = new Map<string, DailyByKeyRow>();
  const byModel = new Map<string, DailyByModelRow>();
  const modelTotals = new Map<string, SummaryRow>();

  for (const row of rows) {
    const costUsd = row.costUsd ?? rowCost(row);
    addSummaryWithCost(summaryRow, row, costUsd);
    const date = localDate(row.timestamp);
    const dateSummary = byDate.get(date) ?? { ...ZERO_SUMMARY };
    addSummaryWithCost(dateSummary, row, costUsd);
    byDate.set(date, dateSummary);

    const key = `${date}\n${row.apiKeyId ?? ''}`;
    const keySummary = byKey.get(key) ?? {
      date,
      apiKeyId: row.apiKeyId,
      ...ZERO_SUMMARY,
    };
    addSummaryWithCost(keySummary, row, costUsd);
    byKey.set(key, keySummary);

    const modelKey = JSON.stringify([date, row.provider, row.model]);
    const modelSummary = byModel.get(modelKey) ?? {
      date,
      model: row.model,
      provider: row.provider,
      ...ZERO_SUMMARY,
    };
    addSummaryWithCost(modelSummary, row, costUsd);
    byModel.set(modelKey, modelSummary);

    const identity = JSON.stringify([row.provider, row.model]);
    const modelTotal = modelTotals.get(identity) ?? { ...ZERO_SUMMARY };
    addSummaryWithCost(modelTotal, row, costUsd);
    modelTotals.set(identity, modelTotal);
  }

  return {
    days,
    summary: { ...summaryRow, ...health },
    series: dailyDates(days).map((date) => ({ date, ...(byDate.get(date) ?? ZERO_SUMMARY) })),
    byKey: [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.apiKeyId ?? '').localeCompare(b.apiKeyId ?? '')),
    byModel: [...byModel.values()].sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model)),
    modelTotals: [...modelTotals.entries()]
      .map(([key, totals]) => ({ provider: JSON.parse(key)[0] as string | null, model: JSON.parse(key)[1] as string, ...totals }))
      .sort((a, b) => a.model.localeCompare(b.model)),
  };
}

export function dailyByKey(f: Omit<StatsFilter, 'apiKeyId'> & { days: number }): DailyByKeyRow[] {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const fromMs = f.fromMs ?? fromMsForDays(days);
  const w = buildWhere({ ...f, fromMs });
  const grouped = new Map<string, DailyByKeyRow>();
  for (const row of rawRows(w.sql, w.params)) {
    const date = localDate(row.timestamp);
    const key = `${date}\n${row.apiKeyId ?? ''}`;
    const current = grouped.get(key) ?? { date, apiKeyId: row.apiKeyId, ...ZERO_SUMMARY };
    addSummary(current, row);
    grouped.set(key, current);
  }
  return [...grouped.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/* ── Daily performance series (request performance charts) ─────────────
 * Per (local date, model) cells for the admin Usage tab's line charts.
 * Success-only scope; `ttft`/`prefill`/`decode` exist only for streaming rows with
 * the timing columns, `e2e` covers all rows (legacy duration_ms fallback).
 * A cell is null when the window has no successful request carrying the
 * metric — the chart renders that as a hollow baseline dot, never 0.
 */

export interface PerfStatsPoint {
  avg: number;
  p95: number;
  p99: number;
}

/**
 * Sample summary: mean plus linearly-interpolated percentiles (numpy type
 * 7: index = (n-1)·q). Null for an empty sample so "no data" is
 * distinguishable from a zero reading.
 */
export function describeSamples(values: number[]): PerfStatsPoint | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const quantile = (q: number) => {
    const index = (sorted.length - 1) * q;
    const lower = Math.floor(index);
    const frac = index - lower;
    return lower + 1 < sorted.length
      ? sorted[lower] + (sorted[lower + 1] - sorted[lower]) * frac
      : sorted[lower];
  };
  const avg = sorted.reduce((sum, v) => sum + v, 0) / sorted.length;
  return { avg, p95: quantile(0.95), p99: quantile(0.99) };
}

export interface DailyPerfRow {
  provider: string | null;
  date: string;
  model: string;
  /** seconds = start -> first output token — streaming rows only. */
  ttft: PerfStatsPoint | null;
  /**
   * tokens/s = (input + cache-read) ÷ TTFT — streaming rows only.
   * Average/equivalent rate: the window is the observed start → first-token
   * span (upstream queue + network included), so the value is always ≤ the
   * engine's true prefill speed; the UI renders it with that caveat.
   */
  prefill: PerfStatsPoint | null;
  /** tokens/s = output ÷ first→last-token window — streaming rows only. */
  decode: PerfStatsPoint | null;
  /** seconds = end − start — all rows. */
  e2e: PerfStatsPoint | null;
}

export interface DailyPerf {
  days: number;
  /** Dense local dates, oldest → newest (same construction as `daily`). */
  dates: string[];
  /** One row per (date, model) with ≥ 1 successful request. */
  rows: DailyPerfRow[];
  /** Distinct scoped models, sorted. */
  models: string[];
}

/**
 * Daily per-model performance stats. The raw read mirrors `recent`'s timing
 * columns because `rawRows` does not select them.
 */
export function dailyPerf(f: StatsFilter & { days: number }): DailyPerf {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const raw = usageSnapshot({ ...f, days });

  interface Acc { ttft: number[]; prefill: number[]; decode: number[]; e2e: number[] }
  const grouped = new Map<string, { date: string; model: string; provider: string | null } & Acc>();
  for (const r of raw) {
    const m = computeRequestMetrics({
      timestamp: r.timestamp,
      durationMs: r.durationMs,
      endTs: r.endTsMs,
      firstTokenTs: r.firstTokenTsMs,
      lastTokenTs: r.lastTokenTsMs,
      stream: !!r.stream,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
    });
    const date = localDate(r.timestamp);
    const key = JSON.stringify([date, r.provider, r.model]);
    let acc = grouped.get(key);
    if (!acc) {
      acc = { date, model: r.model, provider: r.provider, ttft: [], prefill: [], decode: [], e2e: [] };
      grouped.set(key, acc);
    }
    if (m.ttft !== null) acc.ttft.push(m.ttft);
    if (m.prefillTps !== null) acc.prefill.push(m.prefillTps);
    if (m.decodeTps !== null) acc.decode.push(m.decodeTps);
    if (m.duration !== null) acc.e2e.push(m.duration);
  }

  const rows: DailyPerfRow[] = [...grouped.values()]
    .sort((a, b) => a.date.localeCompare(b.date) || a.model.localeCompare(b.model))
    .map((acc) => ({
      date: acc.date,
      model: acc.model,
      provider: acc.provider,
      ttft: describeSamples(acc.ttft),
      prefill: describeSamples(acc.prefill),
      decode: describeSamples(acc.decode),
      e2e: describeSamples(acc.e2e),
    }));

  return { days, dates: dailyDates(days), rows, models: [...new Set(raw.map((r) => r.model))].sort() };
}

export interface PerfPoint {
  provider: string | null;
  /** Request start, ms epoch (server clock); the client renders browser-local. */
  ts: number;
  model: string;
  /** seconds — start → first output token; streaming rows only. */
  ttft: number | null;
  /** tokens/s — (input + cache-read) ÷ ttft; streaming rows only. */
  prefill: number | null;
  /** tokens/s — output ÷ first→last-token window; streaming rows only. */
  decode: number | null;
  /**
   * True when a streaming request reported output tokens but its observed
   * first→last-token window was shorter than BURST_WINDOW_SECONDS, or no
   * output-advancing frame was observed at all. The window is then too
   * short to resolve the engine's real decode time (upstream buffering can
   * flush an entire short response in one frame), so the shared scatter
   * renders the point hollow, caps its drawn position, excludes it from
   * the y scale, and keeps the raw rate in the hover only.
   */
  burst: boolean;
  /** seconds — end − start; every successful row. */
  e2e: number | null;
}

/**
 * Maximum number of raw request points the performance scatter series
 * exposes (spec 30). Above the cap, the server keeps a deterministic
 * uniform time-stride subset (first and last point preserved) so large
 * windows stay renderable; point values are never altered or aggregated.
 */
export const PERF_POINT_CAP = 4000;

/**
 * First→last-token window below which a streamed response is treated as a
 * delivery burst (spec 30): token-frame timestamps cannot resolve the
 * engine's decode time, so such points are flagged `burst` on the wire and
 * the shared scatter renders them hollow with the measured rate hover-only.
 * The scale is sized from non-burst rate points; the cap keeps dissolved
 * dots at the visible top edge instead of orbiting the y-axis.
 */
export const BURST_WINDOW_SECONDS = 0.1;

export interface PerfPoints {
  days: number;
  /** Rolling window edges, ms epoch — the scatter x-axis spans [fromMs, toMs]. */
  fromMs: number;
  toMs: number;
  /**
   * One point per in-window SUCCESSFUL request: raw read-time metric values,
   * never aggregated across days (the admin charts plot each request). When
   * the window exceeds PERF_POINT_CAP this is the deterministic stride
   * subset (see `sampled`). Null metric values = not derivable for that row
   * (same rules as dailyPerf, single requests instead of sample summaries).
   */
  points: PerfPoint[];
  /** True when `points` was thinned from `total` to the cap. */
  sampled: boolean;
  /** All in-window successful requests, before sampling. */
  total: number;
  /** Distinct models among the exposed points, sorted. */
  models: string[];
}

/**
 * Request-level performance scatter data: same success-only scope and
 * per-metric null rules as dailyPerf, but one raw point per request instead
 * of per-(day, model) sample summaries. Points are time-sorted so the chart
 * needs no second pass; usageSnapshot already scopes the query to
 * [fromMs, now], so this is a read-time projection of that snapshot.
 */
export function perfPoints(f: StatsFilter & { days: number }, cap: number = PERF_POINT_CAP): PerfPoints {
  const days = Math.min(Math.max(Math.floor(f.days), 1), 365);
  const entry = projection({ ...f, days });
  if (cap === PERF_POINT_CAP && entry.points) return entry.points;
  const raw = usageSnapshot({ ...f, days }, entry);
  // Select the same chronological stride before computing expensive metrics.
  const ordered = raw.slice().sort((a, b) => a.timestamp - b.timestamp || a.model.localeCompare(b.model));
  const total = ordered.length;
  const sampled = total > cap;
  const step = sampled && cap > 1 ? (total - 1) / (cap - 1) : 1;
  const selected = Array.from({ length: Math.min(total, cap) }, (_, i) => ordered[Math.round(i * step)]);
  const result = pointsFrom({ ...f, days }, selected, total);
  if (cap === PERF_POINT_CAP) {
    entry.points = result;
    if (entry.daily) delete entry.rows;
  }
  return result;
}

export function pointsFrom(f: StatsFilter & { days: number }, rows: UsageSnapshotRow[], total: number): PerfPoints {
  const out: PerfPoint[] = [];
  for (const r of rows) {
    const m = computeRequestMetrics({
      timestamp: r.timestamp,
      durationMs: r.durationMs,
      endTs: r.endTsMs,
      firstTokenTs: r.firstTokenTsMs,
      lastTokenTs: r.lastTokenTsMs,
      stream: !!r.stream,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
    });
    const burst = !!r.stream && (r.outputTokens ?? 0) > 0
      && (m.decode === null || m.decode < BURST_WINDOW_SECONDS);
    out.push({
      ts: r.timestamp,
      model: r.model,
      provider: r.provider,
      ttft: m.ttft,
      prefill: m.prefillTps,
      decode: m.decodeTps,
      burst,
      e2e: m.duration,
    });
  }
  const shownModels = new Set<string>();
  for (const p of out) shownModels.add(p.model);

  return {
    days: f.days,
    fromMs: f.fromMs ?? fromMsForDays(f.days),
    toMs: Date.now(),
    points: out,
    sampled: total > rows.length,
    total,
    models: [...shownModels].sort(),
  };
}

/**
 * A recent-request row. Performance metrics (duration/ttft/prefillTps/
 * decode/decodeTps — seconds and tokens/s) are computed at read time from the
 * raw timestamps; the
 * raw timestamp columns themselves are never included in the response.
 */
export interface RecentRow extends RequestMetrics {
  requestId: string;
  timestamp: number;
  apiKeyId: string | null;
  model: string;
  provider: string | null;
  publicPath: string | null;
  upstreamPath: string | null;
  endpoint: string | null;
  reasoningEffort: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  status: number;
  /** Backward-compatible end-to-end duration in milliseconds. */
  durationMs: number | null;
  stream: boolean;
  error: string | null;
}

function parseMetadata(raw: unknown): RequestMetadata | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Ignore bad historical metadata rows; recent usage should still render.
  }
  return null;
}

export function reasoningEffortForRow(row: Pick<RawUsageRow, 'reasoningEffort' | 'metadata'>): string {
  if (typeof row.reasoningEffort === 'string' && row.reasoningEffort.trim()) {
    return row.reasoningEffort.trim();
  }
  const metadata = parseMetadata(row.metadata);
  if (typeof metadata?.reasoning_effort === 'string' && metadata.reasoning_effort.trim()) {
    return metadata.reasoning_effort.trim();
  }
  const reasoning = metadata?.reasoning;
  if (
    reasoning &&
    typeof reasoning === 'object' &&
    !Array.isArray(reasoning) &&
    typeof (reasoning as Record<string, unknown>).effort === 'string' &&
    String((reasoning as Record<string, unknown>).effort).trim()
  ) {
    return String((reasoning as Record<string, unknown>).effort).trim();
  }
  return 'none';
}

function reasoningSortRank(effort: string): number {
  if (effort === 'high') return 0;
  if (effort === 'medium') return 1;
  if (effort === 'low') return 2;
  if (effort === 'none') return 4;
  return 3;
}

function reasoningBreakdowns(rows: Map<string, SummaryRow>): ReasoningBreakdown[] {
  return [...rows.entries()]
    .filter(([effort]) => effort !== 'none')
    .map(([effort, summary]) => ({ effort, ...summary }))
    .sort((a, b) => {
      const rank = reasoningSortRank(a.effort) - reasoningSortRank(b.effort);
      if (rank !== 0) return rank;
      return a.effort.localeCompare(b.effort);
    });
}

function mapRecentRow(r: any): RecentRow {
  const { durationMs, endTsMs, firstTokenTsMs, lastTokenTsMs, ...rest } = r;
  const metadata = parseMetadata(r.metadata);
  const legacyReasoningEffort = typeof metadata?.reasoning_effort === 'string' ? metadata.reasoning_effort.trim() || null : null;
  const reasoningEffort = typeof r.reasoningEffort === 'string' ? r.reasoningEffort : legacyReasoningEffort;
  return {
    ...rest,
    // Keep the established public field while the new read-time metrics use
    // seconds. Existing /usage/recent consumers must not break.
    durationMs,
    costUsd: rowCost(r),
    stream: !!r.stream,
    endpoint: r.publicPath ?? null,
    reasoningEffort,
    ...computeRequestMetrics({
      timestamp: r.timestamp,
      durationMs,
      endTs: endTsMs,
      firstTokenTs: firstTokenTsMs,
      lastTokenTs: lastTokenTsMs,
      stream: !!r.stream,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
    }),
  };
}

/**
 * One page of the most recent requests, newest first. Unlike the other stats
 * functions it keeps error rows (no success-only filter) so users can debug
 * failures. Time scoping comes from `days` (server-derived window start) or
 * explicit fromMs/toMs; without either the whole history is listed. The count
 * uses the same conditions as the page query.
 */
export interface RecentPage {
  rows: RecentRow[];
  total: number;
  limit: number;
  offset: number;
}

export function recent(
  f: (StatsFilter & { limit?: number; offset?: number; days?: number }) = {},
): RecentPage {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 200);
  const offset = Math.min(Math.max(f.offset ?? 0, 0), 1_000_000);
  const fromMs = f.fromMs ?? (f.days !== undefined ? fromMsForDays(f.days) : undefined);
  const w = buildConds(
    { ...f, fromMs },
    { successOnly: false },
  );
  const countRow = getDb().prepare(`SELECT COUNT(*) AS n FROM requests WHERE ${w.sql}`).get(...w.params) as { n: number };
  const rows = getDb().prepare(`
    SELECT request_id        AS requestId,
           timestamp,
           api_key_id         AS apiKeyId,
           provider,
           public_path        AS publicPath,
           upstream_path      AS upstreamPath,
           model,
           input_tokens       AS inputTokens,
           output_tokens      AS outputTokens,
           cache_read_tokens  AS cacheReadTokens,
           cache_write_tokens AS cacheWriteTokens,
           status,
           duration_ms        AS durationMs,
           end_ts_ms          AS endTsMs,
           first_token_ts_ms  AS firstTokenTsMs,
           last_token_ts_ms   AS lastTokenTsMs,
           stream,
           error,
           reasoning_effort   AS reasoningEffort,
           metadata
    FROM requests WHERE ${w.sql}
    ORDER BY timestamp DESC
    LIMIT ?
    OFFSET ?
  `).all(...w.params, limit, offset) as any[];
  return { rows: rows.map(mapRecentRow), total: n(countRow.n), limit, offset };
}

/**
 * Distinct models inside the scoped window, for the model filter dropdown.
 * All statuses (not just successful) are considered because the request list
 * this filter drives also shows errors.
 */
export function modelList(f: StatsFilter = {}): string[] {
  const w = buildConds({ ...f, model: undefined }, { successOnly: false });
  const rows = getDb().prepare(`SELECT DISTINCT model FROM requests WHERE ${w.sql} ORDER BY model`).all(...w.params) as { model: string }[];
  return rows.map((row) => row.model).filter((model) => model.length > 0);
}

export function providerModelList(f: StatsFilter = {}): Array<{ provider: string | null; model: string }> {
  const w = buildConds({ ...f, model: undefined, provider: undefined, providerIsNull: undefined }, { successOnly: false });
  return getDb().prepare(`SELECT DISTINCT provider, model FROM requests WHERE ${w.sql} AND model != '' ORDER BY provider, model`).all(...w.params) as Array<{ provider: string | null; model: string }>;
}

export { MODEL_PRICING };
