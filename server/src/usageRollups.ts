import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import {
  buildWhere, dailyFrom, fromMsForDays, localDate, overviewFrom, PERF_POINT_CAP, pointsFrom,
  reasoningEffortForRow, REQUEST_SUCCESS_SQL, rowCost, SURFACE_PATH_CONDITIONS,
  type RawUsageRow, type StatsFilter, type UsageSurface,
} from './stats';

// Small fixed UTC partitions bound the cost of an append. Group by local date
// inside each partition too: a UTC boundary need not coincide with midnight.
const WIDTH = 6 * 3600_000;
const bucket = (ms: number) => Math.floor(ms / WIDTH) * WIDTH;
const version = createHash('sha256').update(Intl.DateTimeFormat().resolvedOptions().timeZone)
  .update(readFileSync(join(__dirname, 'auth' + extname(__filename))))
  .update(readFileSync(join(__dirname, 'stats' + extname(__filename))))
  .update(readFileSync(__filename)).digest('hex');

export function ensureRollups(db: DatabaseSync) {
  // Install invalidation before enumerating history. Never hold a writer lock
  // while scanning requests. Repeating the seed after an interrupted boot is safe.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS usage_partitions (
      start INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, version TEXT, payload TEXT
    )`);
    const invalidate = (source: string) => `
      INSERT INTO usage_partitions(start) VALUES ((${source}.timestamp / ${WIDTH}) * ${WIDTH})
      ON CONFLICT(start) DO UPDATE SET revision=revision+1, payload=NULL;`;
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS usage_dirty_${op} AFTER ${op} ON requests BEGIN
        ${op !== 'INSERT' ? invalidate('OLD') : ''}
        ${op !== 'DELETE' ? invalidate('NEW') : ''}
      END`);
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  const starts = db.prepare(`SELECT DISTINCT (timestamp / ${WIDTH}) * ${WIDTH} AS start FROM requests`).all();
  const seed = db.prepare('INSERT OR IGNORE INTO usage_partitions(start) VALUES (?)');
  for (const row of starts) seed.run(row.start);
}

type Scope = StatsFilter & { days: number };
type Group = RawUsageRow & {
  surface: number; requests: number; costUsd: number; attempts: number; healthy: number;
};
type Partition = { start: number; revision: number; version: string; payload: string | null };

function aggregate(db: DatabaseSync, start: number, end: number, apiKeyId?: string | null) {
  const rows = db.prepare(`SELECT timestamp, api_key_id apiKeyId, provider, model,
    input_tokens inputTokens, output_tokens outputTokens, cache_read_tokens cacheReadTokens,
    cache_write_tokens cacheWriteTokens, metadata, reasoning_effort reasoningEffort,
    status BETWEEN 200 AND 299 billed, ${REQUEST_SUCCESS_SQL} healthy,
    (${SURFACE_PATH_CONDITIONS.llm} + 2 * ${SURFACE_PATH_CONDITIONS['img-gen']}
      + 4 * ${SURFACE_PATH_CONDITIONS.comfyui}) surface
    FROM requests WHERE timestamp >= ? AND timestamp < ? ${apiKeyId ? 'AND api_key_id = ?' : ''}`)
    .iterate(start, end, ...(apiKeyId ? [apiKeyId] : [])) as unknown as
    Iterable<RawUsageRow & { surface: Group['surface']; billed: number; healthy: number }>;
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const { timestamp, apiKeyId, provider, model, surface } = row;
    const reasoningEffort = reasoningEffortForRow(row);
    const key = JSON.stringify([localDate(timestamp), apiKeyId, provider, model, surface, reasoningEffort]);
    let g = groups.get(key);
    if (!g) {
      g = { timestamp, apiKeyId, provider, model, surface, reasoningEffort, metadata: null,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        requests: 0, costUsd: 0, attempts: 0, healthy: 0 };
      groups.set(key, g);
    }
    g.attempts++;
    if (row.healthy) g.healthy++;
    if (!row.billed) continue;
    g.requests++;
    g.costUsd += rowCost(row); // apply long-context thresholds and image metadata per request
    for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
      g[field] = (g[field] ?? 0) + (row[field] ?? 0);
    }
  }
  return [...groups.values()];
}

const mask: Record<UsageSurface, number> = { llm: 1, 'img-gen': 2, comfyui: 4 };
function readGroups(db: DatabaseSync, f: StatsFilter, includeFailures = false) {
  const from = f.fromMs ?? Number.MIN_SAFE_INTEGER;
  const pending: [string, number, number][] = [];
  const rows: Group[] = [];
  const until = f.toMs === undefined ? Infinity : f.toMs + 1;
  let totalRequests = 0, healthy = 0;
  // Readers see a single WAL snapshot. Never hold a write lock during aggregation.
  db.exec('BEGIN');
  try {
    const parts = db.prepare('SELECT * FROM usage_partitions WHERE start >= ? ORDER BY start')
      .all(bucket(from)) as unknown as Partition[];
    // A single user's first visit must not pay for backfilling every other
    // key. Use the (key,timestamp) index until an admin has seeded history.
    const scopedRead = f.apiKeyId && parts.filter(p => !p.payload || p.version !== version).length > 1;
    for (const part of parts) {
      const { start, revision, payload } = part;
      if (start >= until) break;
      let groups: Group[];
      if (start < from || start + WIDTH > until) {
        groups = aggregate(db, Math.max(start, from), Math.min(start + WIDTH, until), f.apiKeyId);
      } else if (payload && part.version === version) groups = JSON.parse(payload);
      else if (scopedRead) groups = aggregate(db, start, start + WIDTH, f.apiKeyId);
      else {
        groups = aggregate(db, start, start + WIDTH);
        pending.push([JSON.stringify(groups), start, revision]);
      }
      for (const g of groups) {
        if ((f.apiKeyId && f.apiKeyId !== g.apiKeyId) || (f.surface && !(mask[f.surface] & g.surface))
          || (f.model && f.model !== g.model) || (f.providerIsNull ? g.provider !== null
            : f.provider !== undefined && f.provider !== g.provider)) continue;
        totalRequests += g.attempts;
        healthy += g.healthy;
        if (g.requests || includeFailures) rows.push(g);
      }
    }
  } finally { db.exec('ROLLBACK'); }
  // A concurrent insert/update/delete advances the revision. Never publish a
  // stale partition over that invalidation, even during the initial backfill.
  if (pending.length) {
    const save = db.prepare('UPDATE usage_partitions SET version=?, payload=? WHERE start=? AND revision=?');
    for (const args of pending) save.run(version, ...args);
  }
  return { rows, health: { totalRequests, successRate: totalRequests ? healthy / totalRequests : null } };
}

export function rollupOverview(db: DatabaseSync) {
  const { rows, health } = readGroups(db, {});
  return overviewFrom(rows, health);
}
export function rollupDaily(db: DatabaseSync, f: Scope) {
  const { rows, health } = readGroups(db, { ...f, fromMs: f.fromMs ?? fromMsForDays(f.days) });
  return dailyFrom(rows, f.days, health);
}
export function rollupModels(db: DatabaseSync, f: StatsFilter) {
  if (f.apiKeyId) {
    const w = buildWhere({ ...f, model: undefined, provider: undefined, providerIsNull: undefined }, false);
    return db.prepare(`SELECT DISTINCT provider, model FROM requests WHERE ${w.sql} AND model != '' ORDER BY provider, model`)
      .all(...w.params) as Array<{ provider: string | null; model: string }>;
  }
  const { rows } = readGroups(db, f, true);
  const pairs = new Map<string, { model: string; provider: string | null }>();
  for (const { model, provider } of rows) if (model) pairs.set(JSON.stringify([provider, model]), { provider, model });
  return [...pairs.values()].sort((a, b) => Number(a.provider !== null) - Number(b.provider !== null)
    || Buffer.compare(Buffer.from(a.provider ?? ''), Buffer.from(b.provider ?? ''))
    || Buffer.compare(Buffer.from(a.model), Buffer.from(b.model)));
}

// Only hydrate the selected scatter rows. Keep the same locale-aware tie
// ordering as the default perf contract, even for identical millisecond stamps.
export function scatter(db: DatabaseSync, f: Scope) {
  const w = buildWhere({ ...f, fromMs: f.fromMs ?? fromMsForDays(f.days) });
  db.exec('BEGIN');
  try {
    const ids = db.prepare(`SELECT rowid, timestamp, model FROM requests WHERE ${w.sql} ORDER BY timestamp`)
      .all(...w.params) as { rowid: number; timestamp: number; model: string }[];
    ids.sort((a, b) => a.timestamp - b.timestamp || a.model.localeCompare(b.model));
    const step = Math.max(1, (ids.length - 1) / (PERF_POINT_CAP - 1));
    const selection = Array.from({ length: Math.min(ids.length, PERF_POINT_CAP) }, (_, i) => ids[Math.round(i * step)].rowid);
    const rows = db.prepare(`SELECT timestamp, model, provider, duration_ms durationMs, end_ts_ms endTsMs,
      first_token_ts_ms firstTokenTsMs, last_token_ts_ms lastTokenTsMs, stream, input_tokens inputTokens,
      output_tokens outputTokens, cache_read_tokens cacheReadTokens
      FROM json_each(?) AS selected CROSS JOIN requests r ON r.rowid=selected.value ORDER BY selected.key`)
      .all(JSON.stringify(selection));
    return pointsFrom(f, rows as unknown as Parameters<typeof pointsFrom>[1], ids.length);
  } finally { db.exec('ROLLBACK'); }
}
