import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pngjs from 'pngjs';
import { comparePixels } from './pixel-comparison.mjs';
import { matchesRaster } from './text-raster-gate.mjs';
import { createHash } from 'node:crypto';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url));
const records = JSON.parse(read('__visual__/linux/text-raster-goldens.json'));

test('a changed label and a two-pixel move remain visible to the page comparator', () => {
  const png = read('__visual__/linux/__baselines__/__page__/app-fleet-chat--tui-rename-follows-the-shared-header.png');
  const original = pngjs.PNG.sync.read(png);
  const changed = pngjs.PNG.sync.read(png);
  assert.equal(comparePixels(original, changed).count, 0);
  assert.throws(() => comparePixels(original, { ...changed, width: 100 }), /size mismatch/);
  for (let y = 53; y < 68; y++) {
    const start = (y * original.width + 23) * 4;
    changed.data.copyWithin(start + 8, start, start + 120 * 4);
  }
  assert.equal(comparePixels(original, changed).pass, false);
});

for (const state of ['model-picker', 'suggestions']) {
  test(`reviewed TUI ${state} paint cannot authorize changed content`, () => {
    const file = `app-fleet-chat-command-menus--tui-${state}.png`;
    const key = `__page__/${file}`, reference = records[key];
    const golden = read(`__visual__/linux/__baselines__/${key}`);
    assert.equal(createHash('sha256').update(golden).digest('hex'), reference.golden);
    const expected = pngjs.PNG.sync.read(golden);
    const actual = pngjs.PNG.sync.read(read(`tests/fixtures/tui-raster/${file}`));
    assert.equal(comparePixels(expected, actual).pass, false);
    const facts = { signature: reference.signature, bounds: reference.bounds };
    assert.equal(matchesRaster(expected, actual, reference, facts), true);
    assert.equal(matchesRaster(expected, actual, reference, { ...facts, signature: 'changed title' }), false);
    assert.equal(matchesRaster(expected, actual, reference, { ...facts, bounds: [] }), false);
    // The same raster with an unrelated visual regression must still fail.
    actual.data.fill(255, 0, 128 * 4);
    assert.equal(matchesRaster(expected, actual, reference, facts), false);
  });
}
