import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { ensureRollups, rollupDaily, rollupModels, rollupOverview, scatter } from './usageRollups';
import type { StatsFilter } from './stats';

const db = new DatabaseSync(workerData.path);
db.exec('PRAGMA busy_timeout=2500; PRAGMA synchronous=NORMAL');
ensureRollups(db);
const handlers = { overview: rollupOverview, daily: rollupDaily, models: rollupModels, points: scatter };
export type UsageHandlers = typeof handlers;
const cache = new Map<string, { until: number; value: unknown }>();
let revision = -1;
parentPort!.on('message', ({ id, task, scope }: {
  id: number; task: keyof UsageHandlers; scope: StatsFilter & { days: number };
}) => {
  try {
    // Each mutation creates a partition or increments its revision. Cache
    // writes themselves do neither. This includes deletes from preflight.
    const current = db.prepare('SELECT COALESCE(SUM(revision + 1), 0) AS n FROM usage_partitions').get()!.n as number;
    if (current !== revision) { cache.clear(); revision = current; }
    const now = Date.now();
    const key = JSON.stringify([task, { ...scope, fromMs: undefined },
      scope.fromMs == null ? null : Math.floor(scope.fromMs / 5000), new Date(now).toDateString()]);
    let hit = cache.get(key);
    if (!hit || hit.until <= now) {
      hit = { value: handlers[task](db, scope), until: now + 5000 };
      if (cache.size >= 16) cache.delete(cache.keys().next().value!);
      cache.set(key, hit);
    }
    parentPort!.postMessage({ id, value: hit.value });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});
