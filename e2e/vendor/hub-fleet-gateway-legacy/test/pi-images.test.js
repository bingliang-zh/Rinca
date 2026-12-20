const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectMessages, imageChunk, IMAGE_CHUNK_BYTES } = require('../pi-images');

const raster = (data, mimeType = 'image/png') => ({ type: 'image', mimeType, data });
const result = (...content) => ({ role: 'toolResult', content });

test('projects stable image references, not payloads or partial results', () => {
  const image = raster('AQID');
  const text = { type: 'text', text: 'Screenshot' };
  const messages = [result(text, image, raster('AQID', 'image/svg+xml')), { ...result(image), partial: true }];
  const projected = projectMessages(messages);
  assert.deepEqual(projected[0].content, [text]);
  assert.equal(projected[0].images.length, 1);
  assert.equal(projected[1].images, undefined);
  assert.deepEqual(projected[1].content, []);
  assert.deepEqual(projectMessages(messages), projected);
  const id = projected[0].images[0].id;
  assert.deepEqual(imageChunk(messages, id, 0), { mimeType: 'image/png', bytes: 3, data: 'AQID' });
  assert.equal(imageChunk([result(text, raster('BwgJ'))], id, 0), null);
  assert.equal(imageChunk(messages, id, IMAGE_CHUNK_BYTES), null);
});

test('slices raster bytes on base64 boundaries, rejects invalid or oversized data and caps references', () => {
  const bytes = Buffer.alloc(IMAGE_CHUNK_BYTES + 2, 47);
  const messages = [result(raster(bytes.toString('base64')), raster('bad!'), raster('A'.repeat(12 * 1024 * 1024)),
    ...Array.from({ length: 10 }, () => raster('AQID')))];
  const [{ images }] = projectMessages(messages);
  assert.equal(images.length, 8);
  assert.match(images[1].id, /^0-3-/);
  const id = images[0].id;
  const first = imageChunk(messages, id, 0), last = imageChunk(messages, id, IMAGE_CHUNK_BYTES);
  assert.equal(first.bytes, bytes.length);
  assert.equal(Buffer.from(first.data, 'base64').length, IMAGE_CHUNK_BYTES);
  assert.deepEqual(Buffer.concat([first, last].map(chunk => Buffer.from(chunk.data, 'base64'))), bytes);
});
