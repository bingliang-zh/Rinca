import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import { getDb, requestHistoryEpoch } from './db';
import type { UsageHandlers } from './usageWorker';
import type { StatsFilter } from './stats';

let active: Worker | undefined;
let nextId = 0;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: Error) => void }>();

function start() {
  const source = __filename.endsWith('.ts');
  const worker = new Worker(join(__dirname, source ? 'usageWorker.ts' : 'usageWorker.js'), {
    workerData: { path: getDb().location(), epoch: requestHistoryEpoch() },
    ...(source ? { execArgv: ['--require', require.resolve('tsx/cjs')] } : {}),
  });
  function stop(error: Error) {
    if (active !== worker) return;
    active = undefined;
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  }
  worker.on('error', stop);
  worker.on('exit', code => stop(new Error(`Usage worker exited (${code})`)));
  worker.on('message', ({ id, value, error }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (error) job.reject(new Error(error));
    else job.resolve(value);
  });
  worker.unref();
  return worker;
}

export function warmUsage() {
  try { active ??= start(); }
  catch (error) { console.warn('[usage] worker warmup unavailable:', error); }
}

// One reader per server, not per request. Limit work queued behind a backfill.
export async function usageJob<K extends keyof UsageHandlers>(task: K,
  ...args: K extends 'overview' ? [] : [scope: StatsFilter & (K extends 'models' ? {} : { days: number })]
): Promise<ReturnType<UsageHandlers[K]>> {
  if (pending.size >= 64) throw Object.assign(new Error('Usage queue full'), { status: 503 });
  const worker = active ??= start();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    worker.postMessage({ id, task, scope: args[0] ?? {}, stamp: requestHistoryEpoch() });
    pending.set(id, { resolve: value => resolve(value as ReturnType<UsageHandlers[K]>), reject });
  });
}
