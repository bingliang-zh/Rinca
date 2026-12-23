import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { availableParallelism } from 'node:os';
import { Worker, workerData, parentPort, isMainThread } from 'node:worker_threads';
import pngjs from 'pngjs';
import pixelmatch from 'pixelmatch';
import { pixelOptions } from './pixel-options.mjs';

// Use the same pixelmatch version and configuration as vitest-plugin-vis.
export function comparePixels(expected, actual) {
  const { width, height } = expected;
  if (width !== actual.width || height !== actual.height) {
    throw new Error(`size mismatch: ${width}×${height} vs ${actual.width}×${actual.height}`);
  }
  const { failureThreshold, diffOptions } = pixelOptions(width, height);
  const data = Buffer.alloc(width * height * 4);
  const count = pixelmatch(expected.data, actual.data, data, width, height, diffOptions);
  return { pass: count <= failureThreshold, count, failureThreshold, diff: { data, width, height } };
}

// PNG decoding and pixelmatch are CPU-bound. Partition file names, not
// decoded RGBA buffers, and keep at most one pair per worker in memory.
export async function comparePages(ids, paths) {
  const count = Math.min(ids.length, 4, availableParallelism());
  const groups = Array.from({ length: count }, () => []);
  ids.forEach((id, i) => groups[i % count].push(id));
  const results = await Promise.all(groups.map(group => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { group, paths } });
    worker.once('error', reject);
    worker.once('message', resolve);
    worker.once('exit', code => reject(new Error(`Page worker exited before reporting: ${code}`)));
  })));
  return results.flat();
}

if (!isMainThread && workerData?.group) {
  const { group, paths: { baseline, expected, actual, diffs } } = workerData;
  const results = [];
  for (const id of group) {
    const file = `${id}.png`;
    try {
      await copyFile(join(baseline, file), join(expected, file));
      const [before, after] = await Promise.all([expected, actual].map(dir => readFile(join(dir, file))));
      if (before.equals(after)) continue;
      const result = comparePixels(pngjs.PNG.sync.read(before), pngjs.PNG.sync.read(after));
      if (result.pass) continue;
      await writeFile(join(diffs, file), pngjs.PNG.sync.write(result.diff));
      results.push({ id, mismatch: `${result.count} differing pixels (gate ${result.failureThreshold})` });
    } catch (error) { results.push({ id, error: error.message }); }
  }
  parentPort.postMessage(results);
}
