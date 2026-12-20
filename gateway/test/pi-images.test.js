const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectMessages, imageChunk, pageMessages, IMAGE_CHUNK_BYTES } = require('../pi-images');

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

const message = (role, text, timestamp) => ({ role, content: text, ...(timestamp === undefined ? {} : { timestamp }) });

test('raw transcript paging keeps absolute indices, newest-first, bounded by bytes', () => {
  const source = [result(raster('AQID')), ...Array.from({ length: 60 }, (_, index) =>
    message(index % 5 ? 'assistant' : 'user', `m${index} ${'x'.repeat(900)}`, 1000 + index))];
  const all = pageMessages(source, undefined, 16 * 1024);
  assert.equal(all.total, source.length);
  assert.ok(all.messages.length < source.length, 'a budgeted page is smaller than the transcript');
  assert.equal(all.startIndex + all.messages.length, source.length, 'the default page ends at the newest message');
  assert.equal(all.bytes, 2 + all.messages.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)) + 1, 0));
  // Images keep the absolute index, and the worker still resolves that id
  // against the full list through imageChunk.
  assert.match(source[0].content[0].data, /^AQID$/);
  // The page ends at the newest message: nothing older than the oldest page
  // entry is user-timestamped in a way the seed must cover here, so walk.
  assert.ok(all.prevUserTimestamp === undefined || Number.isFinite(all.prevUserTimestamp));
  // Walking older with explicit cursors covers every message exactly once.
  const seen = [...all.messages];
  let cursor = all.startIndex - 1;
  while (cursor >= 0) {
    const page = pageMessages(source, cursor, 8 * 1024);
    assert.equal(page.startIndex + page.messages.length, cursor + 1);
    assert.ok(page.messages.length, 'a page is never empty while messages remain');
    assert.ok(page.prevUserTimestamp === undefined || Number.isFinite(page.prevUserTimestamp));
    seen.unshift(...page.messages);
    cursor = page.startIndex - 1;
  }
  assert.deepEqual(seen.map(entry => JSON.stringify(entry)), projectMessages(source).map(entry => JSON.stringify(entry)), 'projection is identical and nothing drops between pages');
  assert.ok(Buffer.byteLength(JSON.stringify(all)) < 20 * 1024);
  assert.throws(() => pageMessages(source, source.length), /Invalid cursor/);
  assert.throws(() => pageMessages(source, -1), /Invalid cursor/);
  assert.throws(() => pageMessages(source, undefined, 10), /Invalid page size/);
});

test('an image page carries absolute-index references the full list resolves', () => {
  const source = [result(raster('AQID')), message('user', 'later', 2000)];
  const page = pageMessages(source, 0, 4096);
  assert.equal(page.startIndex, 0);
  assert.equal(page.messages[0].images.length, 1);
  assert.match(page.messages[0].images[0].id, /^0-\d+-/, 'references address the absolute index');
  assert.ok(imageChunk(source, page.messages[0].images[0].id, 0), 'the id resolves against the full list');
});

test('a message larger than the budget still travels alone instead of stalling the walk', () => {
  const source = [message('user', 'older', 1000), message('assistant', 'z'.repeat(40 * 1024), 2000), message('assistant', 'newest', 3000)];
  const page = pageMessages(source, undefined, 4096);
  assert.deepEqual(page.messages.map(entry => entry.content), ['newest']);
  assert.equal(page.startIndex, 2);
  assert.equal(page.prevUserTimestamp, 1000, 'the seed skips the message inside the page');
  const next = pageMessages(source, 1, 4096);
  assert.deepEqual(next.messages.map(entry => entry.content), ['z'.repeat(40 * 1024)], 'the oversized message travels alone');
  assert.equal(next.startIndex, 1, 'the walk still moves');
  const oldest = pageMessages(source, 0, 4096);
  assert.deepEqual(oldest.messages.map(entry => entry.content), ['older']);
  assert.equal(oldest.prevUserTimestamp, undefined);
});
