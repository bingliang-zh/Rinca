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

function projectMessages(messages) {
  return messages.map((message, index) => {
    if (!Array.isArray(message.content) || !message.content.some(part => part?.type === 'image')) return message;
    const images = imageParts(message, index).map(({ id }) => ({ id }));
    return { ...message, content: message.content.filter(part => part?.type !== 'image'), ...(images.length ? { images } : {}) };
  });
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

module.exports = { projectMessages, imageChunk, IMAGE_CHUNK_BYTES, MAX_IMAGE_BYTES, IMAGE_ID };
