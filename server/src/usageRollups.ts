import type { DatabaseSync } from 'node:sqlite';
import { deserialize, serialize } from 'node:v8';
import {
  buildWhere, dailyFrom, fromMsForDays, localDate, overviewFrom, PERF_POINT_CAP, pointsFrom,
  reasoningEffortForRow, REQUEST_SUCCESS_SQL, rowCost, SURFACE_PATH_CONDITIONS,
  type RawUsageRow, type StatsFilter, type UsageSurface,
} from './stats';

const WIDTH = 6 * 3600_000;
const bucket = (ms: number) => Math.floor(ms / WIDTH) * WIDTH;
const mask: Record<UsageSurface, number> = { llm: 1, 'img-gen': 2, comfyui: 4 };
type Scope = StatsFilter & { days: number };
type Fact = RawUsageRow & { surface: number; billed: number; healthy: number };
type Group = RawUsageRow & {
  surface: number; requests: number; costUsd: number; attempts: number; healthy: number;
};
type Groups = Map<string, Group>;
const factsSql = `SELECT timestamp, api_key_id apiKeyId, provider, model,
  input_tokens inputTokens, output_tokens outputTokens, cache_read_tokens cacheReadTokens,
  cache_write_tokens cacheWriteTokens, metadata, reasoning_effort reasoningEffort,
  status BETWEEN 200 AND 299 billed, ${REQUEST_SUCCESS_SQL} healthy,
  (${SURFACE_PATH_CONDITIONS.llm} + 2 * ${SURFACE_PATH_CONDITIONS['img-gen']}
    + 4 * ${SURFACE_PATH_CONDITIONS.comfyui}) surface FROM requests`;

function add(groups: Groups, row: Fact) {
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
  if (!row.billed) return;
  g.requests++;
  g.costUsd += rowCost(row);
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    g[field] = (g[field] ?? 0) + (row[field] ?? 0);
  }
}

// Bound retained bytes, not just the number of scopes. Serialized entries also
// prevent a caller from mutating a cached aggregate or retaining raw metadata.
export class MemoryCache<T> {
  private entries = new Map<string, { buffer: Buffer; size: number }>();
  bytes = 0;
  constructor(private limit: number) {}
  clear() { this.entries.clear(); this.bytes = 0; }
  has(key: string) { return this.entries.has(key); }
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return deserialize(entry.buffer);
  }
  set(key: string, value: T) {
    const buffer = serialize(value);
    const size = buffer.byteLength + key.length * 2 + 128;
    this.bytes -= this.entries.get(key)?.size ?? 0;
    this.entries.delete(key);
    if (size > this.limit) return;
    while (this.bytes + size > this.limit) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.size;
      this.entries.delete(oldest);
    }
    this.bytes += size;
    this.entries.set(key, { buffer, size });
  }
}

export class UsageMemory {
  private partitions: MemoryCache<Groups>;
  private starts = new Set<number>();
  private lastId = 0;
  private epoch?: string;
  revision = 0;
  get bytes() { return this.partitions.bytes; }
  constructor(private db: DatabaseSync, budget = 24 * 1024 * 1024) {
    this.partitions = new MemoryCache(budget);
  }

  // One consistent WAL snapshot for the cursor, aggregates, and raw edges.
  // The writer supplies an epoch for non-append changes; the rowid cursor
  // handles normal inserts, including late arrivals with older timestamps.
  read<T>(epoch: string, run: () => T): T {
    this.db.exec('BEGIN');
    try {
      const id = Number(this.db.prepare('SELECT MAX(rowid) AS id FROM requests').get()!.id);
      if (epoch !== this.epoch || id < this.lastId || id - this.lastId > 4096) {
        this.partitions.clear();
        const starts = this.db.prepare(`SELECT DISTINCT (timestamp / ${WIDTH}) * ${WIDTH} AS start FROM requests`).all();
        this.starts = new Set(starts.map(row => Number(row.start)));
        this.epoch = epoch;
        this.revision++;
      } else if (id !== this.lastId) {
        const changes = new Map<string, Groups>();
        const facts = this.db.prepare(`${factsSql} WHERE rowid > ?`).iterate(this.lastId);
        for (const row of facts as unknown as Iterable<Fact>) {
          const start = bucket(row.timestamp);
          this.starts.add(start);
          const keys = [String(start)];
          if (row.apiKeyId) keys.push(`${start}:${row.apiKeyId}`);
          for (const key of keys) {
            const groups = changes.get(key) ?? this.partitions.get(key);
            if (groups) { add(groups, row); changes.set(key, groups); }
          }
        }
        for (const [key, groups] of changes) this.partitions.set(key, groups);
        this.revision++;
      }
      this.lastId = id;
      return run();
    } catch (error) {
      this.epoch = undefined;
      throw error;
    } finally { this.db.exec('ROLLBACK'); }
  }

  private aggregate(start: number, end: number, key?: string | null) {
    const rows = this.db.prepare(`${factsSql} WHERE timestamp >= ? AND timestamp < ? ${key ? 'AND api_key_id = ?' : ''}`)
      .iterate(start, end, ...(key ? [key] : []));
    const groups: Groups = new Map();
    for (const row of rows as unknown as Iterable<Fact>) add(groups, row);
    return groups;
  }

  private partition(start: number, scope?: string | null) {
    const global = this.partitions.get(String(start));
    if (global) return global;
    const key = scope ? `${start}:${scope}` : String(start);
    const cached = this.partitions.get(key);
    if (cached) return cached;
    const groups = this.aggregate(start, start + WIDTH, scope);
    this.partitions.set(key, groups);
    return groups;
  }

  warmOrder() { return [...this.starts].sort((a, b) => b - a); }
  warm(start: number) {
    if (this.starts.has(start) && !this.partitions.has(String(start))) this.partition(start);
  }

  private readGroups(f: StatsFilter, includeFailures = false) {
    const from = f.fromMs ?? -Infinity;
    const until = f.toMs === undefined ? Infinity : f.toMs + 1;
    const rows: Group[] = [];
    let totalRequests = 0, healthy = 0;
    for (const start of this.starts) {
      if (start >= until || start + WIDTH <= from) continue;
      const groups = start < from || start + WIDTH > until
        ? this.aggregate(Math.max(start, from), Math.min(start + WIDTH, until), f.apiKeyId)
        : this.partition(start, f.apiKeyId);
      for (const g of groups.values()) {
        if ((f.apiKeyId && f.apiKeyId !== g.apiKeyId) || (f.surface && !(mask[f.surface] & g.surface))
          || (f.model && f.model !== g.model) || (f.providerIsNull ? g.provider !== null
            : f.provider !== undefined && f.provider !== g.provider)) continue;
        totalRequests += g.attempts;
        healthy += g.healthy;
        if (g.requests || includeFailures) rows.push(g);
      }
    }
    return { rows, health: { totalRequests, successRate: totalRequests ? healthy / totalRequests : null } };
  }

  overview() {
    const { rows, health } = this.readGroups({});
    return overviewFrom(rows, health);
  }
  daily(f: Scope) {
    const { rows, health } = this.readGroups({ ...f, fromMs: f.fromMs ?? fromMsForDays(f.days) });
    return dailyFrom(rows, f.days, health);
  }
  models(f: StatsFilter) {
    const { rows } = this.readGroups(f, true);
    const pairs = new Map<string, { model: string; provider: string | null }>();
    for (const { model, provider } of rows) if (model) pairs.set(JSON.stringify([provider, model]), { provider, model });
    return [...pairs.values()].sort((a, b) => Number(a.provider !== null) - Number(b.provider !== null)
      || Buffer.compare(Buffer.from(a.provider ?? ''), Buffer.from(b.provider ?? ''))
      || Buffer.compare(Buffer.from(a.model), Buffer.from(b.model)));
  }
}

// Only hydrate the selected scatter rows. Called inside UsageMemory.read().
export function scatter(db: DatabaseSync, f: Scope) {
  const w = buildWhere({ ...f, fromMs: f.fromMs ?? fromMsForDays(f.days) });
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
}
