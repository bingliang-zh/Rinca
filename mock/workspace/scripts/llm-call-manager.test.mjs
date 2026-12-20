import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlmCallManager } from './llm-call-manager.mjs';
test('limits concurrent calls to two and starts queued work in order', async () => {
  const run = createLlmCallManager(), releases = [], started = [];
  let active = 0, maximum = 0;
  const jobs = Array.from({ length: 8 }, (_, i) => run(() => new Promise(resolve => {
    started.push(i); active++; maximum = Math.max(maximum, active);
    releases[i] = () => { active--; resolve(i); };
  })));
  await assert.rejects(run(async () => 'overflow'), { code: 'LLM_BUSY' });
  assert.deepEqual(started, [0, 1]);
  releases[1](); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [0, 1, 2]);
  for (let i = 0; i < 8; i++) { if (i !== 1) { while (!releases[i]) await new Promise(resolve => setImmediate(resolve)); releases[i](); } }
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(maximum, 2);
});
test('retries each failed call at most twice and releases the slot', async () => {
  const run = createLlmCallManager({ slots: 1 }); let attempts = 0;
  await assert.rejects(run(async () => { attempts++; throw new Error('failed'); }), /failed/);
  assert.equal(attempts, 3); assert.equal(await run(async () => 'next'), 'next');
});
