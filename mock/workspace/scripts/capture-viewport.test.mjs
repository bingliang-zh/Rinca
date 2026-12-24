import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCaptureViewport } from './capture-viewport.mjs';

test('long shots keep the 0.8 iframe scale and restore the outer viewport on failure', async () => {
  const calls = [];
  const resize = async (w, h) => { calls.push([w, h]); return { width: 1280, height: 720 }; };
  const viewport = { width: 1200, height: 900, scale: 0.8 };
  await withCaptureViewport(viewport, 900, resize, () => {});
  assert.deepEqual(calls, []);
  await assert.rejects(withCaptureViewport(viewport, 1673, resize, () => { throw Error('capture failed'); }), /capture failed/);
  assert.deepEqual(calls, [[960, 1340], [1280, 720]]);
});
