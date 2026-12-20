import { getDb } from './db';
import { reclaimInputs, resetIncompleteUploads } from './comfyuiUploads';
const DAY = 86400000;
let timer: NodeJS.Timeout | null = null;
let generation = 0;
let pending: Promise<void> | null = null;
export function maintainComfyUIOnce(
  now = Date.now(),
  stopped = () => false,
): Promise<void> {
  if (pending) return pending;
  pending = (async () => {
    while (!stopped()) {
      const result = getDb()
        .prepare(
          `DELETE FROM comfyui_jobs WHERE id IN (
    SELECT id FROM comfyui_jobs WHERE status IN ('completed','failed','cancelled','timed_out')
     AND COALESCE(completed_at,updated_at) < ? LIMIT 250
   )`,
        )
        .run(now - 90 * DAY);
      const reclaimed = reclaimInputs(now);
      if (Number(result.changes) < 250 && reclaimed < 250) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })().finally(() => {
    pending = null;
  });
  return pending;
}
export function startComfyUIMaintenance(): void {
  if (timer) return;
  const g = ++generation;
  const run = () => {
    void maintainComfyUIOnce(Date.now(), () => generation !== g).catch(() =>
      console.warn('[comfyui-maintenance] cleanup failed; will retry'),
    );
  };
  void resetIncompleteUploads()
    .then(() => {
      if (generation === g) run();
    })
    .catch(() =>
      console.warn('[comfyui-maintenance] incomplete upload cleanup failed'),
    );
  timer = setInterval(run, DAY);
  timer.unref();
}
export function stopComfyUIMaintenance(): void {
  generation++;
  if (timer) clearInterval(timer);
  timer = null;
}
