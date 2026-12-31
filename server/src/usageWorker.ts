import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { MemoryCache, UsageMemory, scatter } from './usageRollups';
import type { StatsFilter } from './stats';

const db = new DatabaseSync(workerData.path, { readOnly: true });
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2500');
const memory = new UsageMemory(db);
const handlers = {
  overview: () => memory.overview(),
  daily: (scope: StatsFilter & { days: number }) => memory.daily(scope),
  models: (scope: StatsFilter) => memory.models(scope),
  points: (scope: StatsFilter & { days: number }) => scatter(db, scope),
};
export type UsageHandlers = typeof handlers;
const cache = new MemoryCache<{ until: number; value: unknown }>(8 * 1024 * 1024);
let revision = -1;
let epoch: string = workerData.epoch;
parentPort!.on('message', ({ id, task, scope, stamp }: {
  id: number; task: keyof UsageHandlers; scope: StatsFilter & { days: number }; stamp: string;
}) => {
  try {
    epoch = stamp;
    const value = memory.read(epoch, () => {
      if (revision !== memory.revision) { cache.clear(); revision = memory.revision; }
      const now = Date.now();
      const key = JSON.stringify([task, { ...scope, fromMs: undefined },
        scope.fromMs == null ? null : Math.floor(scope.fromMs / 5000), new Date(now).toDateString()]);
      const hit = cache.get(key);
      if (hit && hit.until > now) return hit.value;
      const value = handlers[task](scope);
      cache.set(key, { value, until: now + 5000 });
      return value;
    });
    parentPort!.postMessage({ id, value });
  } catch (error) {
    parentPort!.postMessage({ id, error: String(error) });
  }
});

// Warm recent history first. Yield between partitions for incoming jobs and
// release the read transaction so a backfill cannot pin the entire WAL.
let order: number[] | undefined;
function warmNext() {
  try {
    order ??= memory.read(epoch, () => memory.warmOrder());
    const start = order.shift();
    if (start === undefined) return;
    memory.read(epoch, () => memory.warm(start));
    setTimeout(warmNext, 10).unref();
  } catch (error) {
    console.warn('[usage] background warmup stopped:', error);
  }
}
setTimeout(warmNext, 100).unref();
