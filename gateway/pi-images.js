const { createHash } = require('node:crypto');

const IMAGE_CHUNK_BYTES = 384 * 1024; // Divisible by 3; the base64 response fits the 1 MiB transport limit.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_ID = /^(0|[1-9]\d{0,9})-(?:0|[1-9]\d{0,9})-[0-9a-f]{64}$/;
const mimeTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const roles = new Set(['user', 'assistant', 'toolResult']);
const descriptors = new WeakMap();

function describe(part) {
  const { data, mimeType } = part;
  const cached = descriptors.get(part);
  if (cached && cached.data === data && cached.mimeType === mimeType) return cached.value;
  let value = null;
  if (mimeTypes.has(mimeType) && typeof data === 'string' && data.length && data.length % 4 === 0 &&
      data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    const bytes = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    if (bytes <= MAX_IMAGE_BYTES) {
      value = { mimeType, bytes, hash: createHash('sha256').update(mimeType).update(':').update(data).digest('hex') };
    }
  }
  descriptors.set(part, { data, mimeType, value });
  return value;
}

function imageParts(message, index) {
  if (!message || message.partial || !roles.has(message.role) || !Array.isArray(message.content)) return [];
  const images = [];
  for (let i = 0; i < message.content.length && images.length < 8; i++) {
    const part = message.content[i];
    if (part?.type !== 'image') continue;
    const descriptor = describe(part);
    if (descriptor) images.push({ id: `${index}-${i}-${descriptor.hash}`, part, descriptor });
  }
  return images;
}

function projectMessage(message, index) {
  if (!Array.isArray(message.content) || !message.content.some(part => part?.type === 'image')) return message;
  const images = imageParts(message, index).map(({ id }) => ({ id }));
  return { ...message, content: message.content.filter(part => part?.type !== 'image'), ...(images.length ? { images } : {}) };
}

function projectMessages(messages) {
  return messages.map(projectMessage);
}

function imageChunk(messages, id, offset) {
  const match = typeof id === 'string' && IMAGE_ID.exec(id);
  if (!match || !Number.isSafeInteger(offset) || offset < 0 || offset % IMAGE_CHUNK_BYTES !== 0) return null;
  const index = Number(match[1]);
  const image = imageParts(messages[index], index).find(candidate => candidate.id === id);
  if (!image || offset >= image.descriptor.bytes) return null;
  const { mimeType, bytes } = image.descriptor;
  return { mimeType, bytes, data: image.part.data.slice(offset / 3 * 4, (offset + IMAGE_CHUNK_BYTES) / 3 * 4) };
}

/* Raw transcript paging for the Gateway↔worker `messages` op.

   A pane never needs the whole transcript: the Fleet chat view renders a
   byte-budgeted window and walks older content through cursors, images ship
   as separate chunks, and session lists only use message counts. Serializing
   the full transcript on every snapshot scales with the whole session (tens
   of megabytes after a long day) even though only the newest window is read,
   so the worker pages raw messages instead: `{ before, maxBytes }` selects
   the newest page ending at absolute index `before` (inclusive, default:
   the newest message). `startIndex` lets the Gateway re-attach absolute
   indices, and `prevUserTimestamp` carries the user timestamp page-local
   end-to-end timing would otherwise lose across page boundaries.

   The last message is included even when it alone exceeds maxBytes: an
   empty page that still has older content would strand the walker. */
const RAW_PAGE_BYTES = 2 * 1024 * 1024;
function pageMessages(messages, before, maxBytes) {
  const total = messages.length;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0 || before >= total)) throw Error('Invalid cursor');
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 4096)) throw Error('Invalid page size');
  const limit = Math.min(maxBytes === undefined ? RAW_PAGE_BYTES : maxBytes, 8 * 1024 * 1024);
  const end = before === undefined ? total - 1 : before;
  const page = [];
  let bytes = 2;  for (let index = end; index >= 0; index--) {
    const projected = projectMessage(messages[index], index);
    const size = Buffer.byteLength(JSON.stringify(projected)) + 1;
    if (page.length && bytes + size > limit) break;
    page.unshift(projected);
    bytes += size;
  }
  let prevUserTimestamp;
  for (let index = end - page.length; index >= 0; index--) {
    const message = messages[index];
    if (message && message.role === 'user' && Number.isFinite(message.timestamp)) {
      prevUserTimestamp = message.timestamp;
      break;
    }
  }
  return { total, startIndex: end - page.length + 1, bytes,
    ...(prevUserTimestamp === undefined ? {} : { prevUserTimestamp }), messages: page };
}

module.exports = { projectMessages, imageChunk, pageMessages, IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES, IMAGE_ID, RAW_PAGE_BYTES };
