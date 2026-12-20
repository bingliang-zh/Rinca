import { paths } from './paths';
/**
 * Per-key client history sync endpoints (spec 47). hub.db is authoritative;
 * the web app mirrors these into localStorage/IndexedDB as a local cache.
 *
 * - Chat: GET the whole session array, PUT a full-array replace
 *   (last-write-wins; the client merges its own edits locally first).
 * - Image: GET the metadata index, POST one entry, DELETE one entry,
 *   and per-image raw byte PUT/GET (blobs never ride the metadata JSON).
 *
 * All routes require the Bearer API key (apiKeyAuth upstream); the caller is
 * always scoped to req.apiKey.id. In trusted-LAN mode everything attributes
 * to the shared sentinel key.
 */
import { Router, Request, Response, raw as expressRaw } from 'express';
import sharp from 'sharp';
import {
  MAX_B64_IMAGE_BYTES,
  deleteClientHistoryForKey,
  deleteImageEntry,
  getChatHistory,
  getImageBlob,
  getImageHistory,
  normalizeChatEntries,
  normalizeImageEntry,
  putChatHistory,
  putImageBlob,
  upsertImageEntry,
} from './historyStore';
import {
  deleteTtsHistoryEntry,
  getTtsHistoryAudio,
  getTtsHistoryEntry,
  listTtsHistory,
} from './ttsHistoryStore';

export const historyRouter = Router();

// The app-level express.json skips non-JSON bodies; collect raw bytes
// for the blob PUT route (the 16MB store limit doubles as the upload cap).
const collectRawImageBody = expressRaw({ limit: MAX_B64_IMAGE_BYTES, type: () => true });
const MAX_THUMBNAIL_INPUT_PIXELS = 40_000_000;

function keyId(req: Request): string | null {
  return req.apiKey?.id ?? null;
}

// ─── Chat ────────────────────────────────────────────────────────────────

/** GET /api/chat/history — the key's full chat session array. */
historyRouter.get(paths.api.chat.history, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json(getChatHistory(id));
});

/** PUT /api/chat/history — full-array replace, last-write-wins. */
historyRouter.put(paths.api.chat.history, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const body = req.body as { entries?: unknown } | undefined;
  if (!body || !Array.isArray(body.entries)) {
    res.status(400).json({ error: 'Body must be { entries: [...] }.' });
    return;
  }
  const { entries, dropped } = normalizeChatEntries(body.entries);
  if (body.entries.length > 0 && entries.length === 0) {
    // The whole payload was malformed — do not silently wipe the history.
    res.status(400).json({ error: 'No valid chat entries in payload.' });
    return;
  }
  if (dropped > 0) {
    console.warn(`[history] chat PUT dropped ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'} for key ${id.slice(0, 8)}`);
  }
  const updatedAt = putChatHistory(id, entries);
  res.json({ updated: true, count: entries.length, updatedAt });
});

// ─── Image metadata ──────────────────────────────────────────────────────

/** GET /api/image/history — the key's image metadata index (no blobs). */
historyRouter.get(paths.api.image.history._index, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.json(getImageHistory(id));
});

/** POST /api/image/history — upsert one image entry (metadata only). */
historyRouter.post(paths.api.image.history._index, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entry = normalizeImageEntry(req.body);
  if (!entry) {
    res.status(400).json({ error: 'Body must be a valid image history entry (id required).' });
    return;
  }
  const updatedAt = upsertImageEntry(id, entry);
  res.json({ updated: true, id: entry.id, updatedAt });
});

/** DELETE /api/image/history/:entryId — one entry plus its blobs. */
historyRouter.delete(paths.api.image.history.byEntryId, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = String(req.params.entryId ?? '').slice(0, 64).trim();
  if (!entryId) { res.status(400).json({ error: 'Missing entry id.' }); return; }
  const removed = deleteImageEntry(id, entryId);
  res.json({ removed });
});

// ─── Image blobs ─────────────────────────────────────────────────────────
// Raw bytes are read by a per-route middleware in server.ts (express.json
// must skip them). The index must be a small non-negative integer.
function readImageIndex(req: Request, res: Response): number | null {
  const raw = String(req.params.index ?? '');
  if (!/^\d{1,3}$/.test(raw)) { res.status(400).json({ error: 'Invalid image index.' }); return null; }
  return parseInt(raw, 10);
}

/** PUT /api/image/history/:entryId/images/:index — one image (≤16MB). */
historyRouter.put(paths.api.image.history.byEntryIdImagesByIndex, collectRawImageBody, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = String(req.params.entryId ?? '').slice(0, 64).trim();
  const index = readImageIndex(req, res);
  if (!entryId || index === null) return;
  const data: Buffer | undefined = req.body instanceof Buffer ? req.body : undefined;
  if (!data || data.length === 0) {
    res.status(400).json({ error: 'Empty image body.' });
    return;
  }
  if (data.length > MAX_B64_IMAGE_BYTES) {
    res.status(413).json({ error: 'Image too large (max 16MB).' });
    return;
  }
  const mime = (typeof req.headers['content-type'] === 'string' && req.headers['content-type'].split(';')[0].trim()) || 'application/octet-stream';
  putImageBlob(id, entryId, index, mime, data);
  res.json({ stored: true, bytes: data.length });
});

/** GET /api/image/history/:entryId/images/:index — one image's bytes. */
historyRouter.get(paths.api.image.history.byEntryIdImagesByIndex, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = String(req.params.entryId ?? '').slice(0, 64).trim();
  const index = readImageIndex(req, res);
  if (!entryId || index === null) return;
  const blob = getImageBlob(id, entryId, index);
  if (!blob) { res.status(404).json({ error: 'Image not found.' }); return; }
  res.setHeader('Content-Type', blob.mime);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', blob.data.length);
  res.status(200).send(blob.data);
});

// ─── TTS history ────────────────────────────────────────────────────────

function ttsEntryId(req: Request, res: Response): string | null {
  const id = String(req.params.entryId ?? '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    res.status(400).json({ error: 'Invalid TTS history entry id.' });
    return null;
  }
  return id;
}

/** GET /api/tts/history — metadata only; audio is fetched on explicit action. */
historyRouter.get(paths.api.tts.history._index, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ entries: listTtsHistory(id) });
});

/** GET /api/tts/history/:entryId — one metadata record, never its audio. */
historyRouter.get(paths.api.tts.history.byEntryId, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = ttsEntryId(req, res);
  if (!entryId) return;
  const entry = getTtsHistoryEntry(id, entryId);
  if (!entry) { res.status(404).json({ error: 'TTS history entry not found.' }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json(entry);
});

/** GET /api/tts/history/:entryId/audio — explicit Play or Download fetch. */
historyRouter.get(paths.api.tts.history.byEntryIdAudio, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = ttsEntryId(req, res);
  if (!entryId) return;
  const item = getTtsHistoryAudio(id, entryId);
  if (!item) { res.status(404).json({ error: 'TTS history audio not found.' }); return; }
  res.setHeader('Content-Type', item.contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', item.audio.length);
  res.status(200).end(item.audio);
});

/** DELETE /api/tts/history/:entryId — remove one owned record and audio. */
historyRouter.delete(paths.api.tts.history.byEntryId, (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = ttsEntryId(req, res);
  if (!entryId) return;
  if (!deleteTtsHistoryEntry(id, entryId)) {
    res.status(404).json({ error: 'TTS history entry not found.' });
    return;
  }
  res.json({ removed: true });
});

/** GET /api/image/history/:entryId/images/:index/thumbnail — small WebP preview. */
historyRouter.get(paths.api.image.history.byEntryIdImagesByIndexThumbnail, async (req: Request, res: Response) => {
  const id = keyId(req);
  if (!id) { res.status(401).json({ error: 'Unauthorized' }); return; }
  const entryId = String(req.params.entryId ?? '').slice(0, 64).trim();
  const index = readImageIndex(req, res);
  if (!entryId || index === null) return;
  const blob = getImageBlob(id, entryId, index);
  if (!blob) { res.status(404).json({ error: 'Image not found.' }); return; }

  let thumbnail: Buffer;
  try {
    thumbnail = await sharp(blob.data, {
      failOn: 'error',
      limitInputPixels: MAX_THUMBNAIL_INPUT_PIXELS,
      sequentialRead: true,
    })
      .rotate()
      .resize({ width: 256, height: 256, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
  } catch {
    // Invalid/corrupt originals use the same missing-image state as an
    // absent blob; decoder details and original bytes are never exposed.
    res.status(404).json({ error: 'Image not found.' });
    return;
  }

  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', thumbnail.length);
  res.status(200).send(thumbnail);
});
