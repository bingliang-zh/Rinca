const assert = require('node:assert/strict');
const test = require('node:test');
const { acceptsTextRaster } = require('../mock/workspace/scripts/text-raster.mjs');

const img = (x, channel = 200) => {
  const data = Buffer.alloc(32 * 16 * 4);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  for (let y = 4; y < 12; y++) for (let c = 0; c < 3; c++) data[(y * 32 + x) * 4 + c] = channel;
  return { width: 32, height: 16, data };
};
const bounds = [[3, 3, 8, 13]];
const reference = { signature: 'approved', bounds };
const facts = { signature: 'approved', bounds };

test('only bounded text-raster differences with matching DOM evidence are accepted', () => {
  assert.equal(acceptsTextRaster(img(4), img(5), reference, facts), true);
  assert.equal(acceptsTextRaster(img(4), img(5), undefined, facts), false);
  assert.equal(acceptsTextRaster(img(4), img(5), reference, { ...facts, signature: 'typo' }), false);
  assert.equal(acceptsTextRaster(img(4), img(10), reference, { ...facts, bounds: [[3, 3, 12, 13]] }), false);
  const recolored = img(5);
  recolored.data[(4 * 32 + 5) * 4] = 255;
  assert.equal(acceptsTextRaster(img(4), recolored, reference, facts), false);
  const block = img(4);
  for (let y = 2; y < 14; y++) for (let x = 3; x < 15; x++) {
    const i = (y * 32 + x) * 4;
    block.data.fill(255, i, i + 3);
  }
  const broad = [[0, 0, 32, 16]];
  assert.equal(acceptsTextRaster(img(4), block, { ...reference, bounds: broad }, { ...facts, bounds: broad }), false);
});
