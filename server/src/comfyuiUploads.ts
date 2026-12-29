import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  linkSync,
  unlinkSync,
  opendirSync,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { getDb } from './db';
import { isComfyUIConfigured, resolveComfyUITarget } from './engineMedia';
import { fetchWithUpstreamTimeout } from './upstream';

export class InputError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export function stagingDir(): string {
  const root =
    process.env.AI_PROXY_HUB_DATA_DIR || join(__dirname, '..', 'data');
  const dir = join(root, 'comfyui-staging');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
export function inputNamespace(owner: string): string {
  return `hub/${createHash('sha256').update(`input:${owner}`).digest('hex').slice(0, 24)}`;
}
export function parseUploadLimit(stats: unknown): number {
  const argv = (stats as { system?: { argv?: unknown } })?.system?.argv;
  if (!Array.isArray(argv) || argv.some((v) => typeof v !== 'string'))
    throw new InputError(
      'upload_limit_unknown',
      'Upload limit metadata unavailable',
    );
  let size = 100;
  for (let i = 0; i < argv.length; i++) {
    let value: string | undefined;
    if (argv[i] === '--max-upload-size') value = argv[++i];
    else if (argv[i].startsWith('--max-upload-size='))
      value = argv[i].slice('--max-upload-size='.length);
    else continue;
    if (
      typeof value !== 'string' ||
      !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
    )
      throw new InputError(
        'upload_limit_unknown',
        'Upload limit metadata invalid',
      );
    size = Number(value);
  }
  if (!Number.isFinite(size) || size < 0)
    throw new InputError(
      'upload_limit_unknown',
      'Upload limit metadata invalid',
    );
  const rawBytes = size * 1024 * 1024;
  const floor = Math.floor(rawBytes);
  // Python's round(), used by ComfyUI, rounds exact ties to even.
  const bytes =
    rawBytes - floor === 0.5 ? floor + (floor % 2) : Math.round(rawBytes);
  if (!Number.isSafeInteger(bytes))
    throw new InputError(
      'upload_limit_unknown',
      'Upload limit is not representable',
    );
  return bytes; // aiohttp treats zero as an unlimited request-body budget.
}
export async function uploadLimit(): Promise<number> {
  const target = resolveComfyUITarget();
  if (!target)
    throw new InputError(
      'comfyui_not_configured',
      isComfyUIConfigured() ? 'ComfyUI Engine service is unavailable' : 'ComfyUI is not configured',
    );
  try {
    const res = await fetchWithUpstreamTimeout(
      `${target.baseUrl}/system_stats`,
      { headers: target.headers },
      15000,
    );
    if (!res.ok) throw new Error();
    return parseUploadLimit(await res.json());
  } catch {
    throw new InputError(
      'upload_limit_unknown',
      'Unable to discover upstream upload limit',
    );
  }
}
interface StoredFile {
  id: string;
  api_key_id: string;
  digest: string;
  filename: string;
  size: number;
}
export function ownedInput(owner: string, id: string): StoredFile {
  const row = getDb()
    .prepare(
      `SELECT f.*, b.size FROM comfyui_input_files f JOIN comfyui_input_blobs b ON b.digest=f.digest WHERE f.id=? AND f.api_key_id=?`,
    )
    .get(id, owner) as unknown as StoredFile | undefined;
  if (!row || !existsSync(join(stagingDir(), row.digest)))
    throw new InputError('file_not_found', 'Input file not found');
  return row;
}
export function inputReference(file: StoredFile): string {
  return `${inputNamespace(file.api_key_id)}/${file.id}-${file.filename}`;
}
function fileResult(file: StoredFile) {
  return {
    file_id: file.id,
    input_ref: inputReference(file),
    filename: file.filename,
    size: file.size,
    sha256: file.digest,
  };
}
interface Upload {
  owner: string;
  filename: string;
  size: number;
  sha256: string;
  received: number;
  file: FileHandle;
  path: string;
  hash: ReturnType<typeof createHash>;
  timer: NodeJS.Timeout;
}
const uploads = new Map<string, Upload>();
function validFilename(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\u0000-\u001f\u007f"\\/]/.test(value) &&
    value !== '.' &&
    value !== '..'
  );
}
export async function beginUpload(
  owner: string,
  metadata: unknown,
): Promise<{
  upload_required: boolean;
  transfer_id?: string;
  file?: ReturnType<typeof fileResult>;
  upload_limit_bytes: number;
}> {
  const m = metadata as {
    filename?: unknown;
    size?: unknown;
    sha256?: unknown;
  };
  if (
    !m ||
    !validFilename(m.filename) ||
    typeof m.size !== 'number' ||
    !Number.isSafeInteger(m.size) ||
    m.size < 0 ||
    typeof m.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(m.sha256)
  )
    throw new InputError(
      'invalid_upload',
      'Invalid filename, size, or SHA-256',
    );
  const limit = await uploadLimit();
  const id = `file_${randomUUID()}`;
  const reference = `${inputNamespace(owner)}/${id}-${m.filename}`;
  const { head, tail } = multipartEnvelope(reference);
  if (limit && m.size + head.length + tail.length > limit)
    throw new InputError(
      'upload_too_large',
      'Upload exceeds upstream request budget',
    );
  const existing = getDb()
    .prepare(
      `SELECT f.*,b.size FROM comfyui_input_files f JOIN comfyui_input_blobs b ON b.digest=f.digest WHERE f.api_key_id=? AND f.digest=? AND b.size=? LIMIT 1`,
    )
    .get(owner, m.sha256, m.size) as unknown as StoredFile | undefined;
  if (existing && existsSync(join(stagingDir(), existing.digest))) {
    // Create a fresh logical reference to protect a newly requested reuse from
    // cleanup of the source task while the caller prepares its next submission.
    getDb()
      .prepare(
        'INSERT INTO comfyui_input_files(id,api_key_id,digest,filename,created_at) VALUES(?,?,?,?,?)',
      )
      .run(id, owner, existing.digest, m.filename, Date.now());
    return {
      upload_required: false,
      file: fileResult(ownedInput(owner, id)),
      upload_limit_bytes: limit,
    };
  }
  const transfer = randomUUID();
  const path = join(stagingDir(), `${transfer}.part`);
  const file = await open(path, 'wx', 0o600);
  const timer = setTimeout(
    () => void abortUpload(owner, transfer).catch(() =>
      console.warn('[comfyui-upload] idle upload cleanup failed')),
    15 * 60 * 1000,
  );
  timer.unref();
  uploads.set(transfer, {
    owner,
    filename: m.filename,
    size: m.size,
    sha256: m.sha256,
    received: 0,
    file,
    path,
    hash: createHash('sha256'),
    timer,
  });
  return {
    upload_required: true,
    transfer_id: transfer,
    upload_limit_bytes: limit,
  };
}
export async function appendUpload(
  owner: string,
  id: string,
  bytes: Buffer,
): Promise<void> {
  const u = uploads.get(id);
  if (!u || u.owner !== owner)
    throw new InputError('upload_not_found', 'Upload not found');
  if (u.received + bytes.length > u.size) {
    await abortUpload(owner, id);
    throw new InputError(
      'upload_size_mismatch',
      'Upload exceeds declared length',
    );
  }
  let pos = 0;
  while (pos < bytes.length) {
    const { bytesWritten } = await u.file.write(bytes, pos, bytes.length - pos);
    pos += bytesWritten;
  }
  u.hash.update(bytes);
  u.received += bytes.length;
  u.timer.refresh();
}
export async function abortUpload(owner: string, id: string): Promise<void> {
  const u = uploads.get(id);
  if (!u || u.owner !== owner) return;
  uploads.delete(id);
  clearTimeout(u.timer);
  await u.file.close().catch(() => {});
  await rm(u.path, { force: true });
}
export async function finishUpload(owner: string, id: string) {
  const u = uploads.get(id);
  if (!u || u.owner !== owner)
    throw new InputError('upload_not_found', 'Upload not found');
  if (u.received !== u.size || u.hash.digest('hex') !== u.sha256) {
    await abortUpload(owner, id);
    throw new InputError(
      'upload_integrity_failed',
      'Upload checksum or size mismatch',
    );
  }
  try {
    await u.file.sync();
    await u.file.close();
  } catch (e) {
    await abortUpload(owner, id);
    throw e;
  }
  const db = getDb();
  const fileId = `file_${randomUUID()}`;
  const dest = join(stagingDir(), u.sha256);
  db.exec('BEGIN IMMEDIATE');
  try {
    try {
      linkSync(u.path, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    db.prepare(
      'INSERT OR IGNORE INTO comfyui_input_blobs(digest,size,created_at) VALUES(?,?,?)',
    ).run(u.sha256, u.size, Date.now());
    db.prepare(
      'INSERT INTO comfyui_input_files(id,api_key_id,digest,filename,created_at) VALUES(?,?,?,?,?)',
    ).run(fileId, owner, u.sha256, u.filename, Date.now());
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    uploads.delete(id);
    clearTimeout(u.timer);
    await rm(u.path, { force: true });
  }
  return fileResult(ownedInput(owner, fileId));
}
const boundary = 'hub-comfyui-0f3fe10615414c6d8c74';
export function multipartEnvelope(reference: string) {
  const split = reference.lastIndexOf('/');
  const folder = reference.slice(0, split);
  const filename = reference.slice(split + 1);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="subfolder"\r\n\r\n${folder}\r\n--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  return {
    head,
    tail: Buffer.from(`\r\n--${boundary}--\r\n`),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
export async function uploadStagedFile(
  owner: string,
  id: string,
  comfyUser: string,
  limit: number,
): Promise<void> {
  const f = ownedInput(owner, id);
  const ref = inputReference(f);
  const { head, tail, contentType } = multipartEnvelope(ref);
  const length = head.length + f.size + tail.length;
  if (limit && length > limit)
    throw new InputError(
      'upload_too_large',
      'Input exceeds current upstream upload budget',
    );
  const stream = Readable.from(
    (async function* () {
      yield head;
      for await (const chunk of createReadStream(join(stagingDir(), f.digest)))
        yield chunk;
      yield tail;
    })(),
  );
  try {
    const target = resolveComfyUITarget();
    if (!target) throw new Error();
    const response = await fetchWithUpstreamTimeout(
      `${target.baseUrl}/upload/image`,
      {
        method: 'POST',
        headers: {
          ...target.headers,
          'content-type': contentType,
          'content-length': String(length),
          'comfy-user': comfyUser,
        },
        body: stream as unknown as BodyInit,
        duplex: 'half',
      } as RequestInit,
      15 * 60 * 1000,
    );
    if (!response.ok) throw new Error();
    const result = (await response.json()) as {
      name?: string;
      subfolder?: string;
      type?: string;
    };
    if (`${result.subfolder}/${result.name}` !== ref || result.type !== 'input')
      throw new Error();
  } catch {
    throw new InputError(
      'input_materialization_failed',
      'Failed to materialize task input',
    );
  } finally {
    stream.destroy();
  }
}
export function reclaimInputs(now = Date.now()): number {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const deleted = db
      .prepare(
        `DELETE FROM comfyui_input_files WHERE id IN (SELECT id FROM comfyui_input_files WHERE (attached=1 OR created_at < ?) AND NOT EXISTS(SELECT 1 FROM comfyui_task_inputs WHERE file_id=comfyui_input_files.id) LIMIT 250)`,
      )
      .run(now - 90 * 86400000);
    const blobs = db
      .prepare(
        'SELECT digest FROM comfyui_input_blobs WHERE NOT EXISTS(SELECT 1 FROM comfyui_input_files WHERE digest=comfyui_input_blobs.digest) LIMIT 250',
      )
      .all() as { digest: string }[];
    for (const { digest } of blobs)
      db.prepare('DELETE FROM comfyui_input_blobs WHERE digest=?').run(digest);
    db.exec('COMMIT');
    // Commit reference removal before touching disk. A crash may leave an
    // orphan blob, but must never restore live metadata for an unlinked file.
    for (const { digest } of blobs) {
      try {
        unlinkSync(join(stagingDir(), digest));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
    }
    return Number(deleted.changes);
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}
export async function resetIncompleteUploads(): Promise<void> {
  // Finish startup cleanup synchronously before the listener can admit uploads.
  // Keep the ownership check and unlink in one event-loop turn.
  const dir = opendirSync(stagingDir());
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      const f = entry.name;
      if (
        f.endsWith('.part') ||
        f.endsWith('.json-message') ||
        (/^[a-f0-9]{64}$/.test(f) &&
          !getDb()
            .prepare('SELECT 1 FROM comfyui_input_blobs WHERE digest=?')
            .get(f))
      )
        unlinkSync(join(stagingDir(), f));
    }
  } finally {
    dir.closeSync();
  }
}

export async function nativeUpload(
  req: import('express').Request,
  owner: string,
  comfyUser?: string,
): Promise<Response> {
  const { default: Busboy } = await import('busboy');
  const { createWriteStream } = await import('node:fs');
  const { Transform } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  const { stat } = await import('node:fs/promises');
  const limit = await uploadLimit();
  const path = join(stagingDir(), `${randomUUID()}.part`);
  const controller = new AbortController();
  const timed = setTimeout(() => controller.abort(), 15 * 60 * 1000);
  timed.unref();
  let filename = '';
  let fileDone: Promise<void> | undefined;
  let count = 0;
  let error: unknown;
  try {
    const multipart = Busboy({ headers: req.headers, defParamCharset: 'utf8' });
    multipart.on('file', (field, stream, info) => {
      if (field !== 'image' || fileDone || !validFilename(info.filename)) {
        error = new InputError('invalid_upload', 'Invalid image upload');
        stream.resume();
        return;
      }
      filename = info.filename;
      fileDone = pipeline(
        stream,
        createWriteStream(path, { flags: 'wx', mode: 0o600 }),
        { signal: controller.signal },
      );
      void fileDone.catch((e) => {
        error = e;
        multipart.destroy(e);
      });
    });
    const budget = new Transform({
      transform(chunk, _enc, next) {
        count += chunk.length;
        next(
          limit && count > limit
            ? new InputError(
                'upload_too_large',
                'Upload exceeds upstream request budget',
              )
            : null,
          chunk,
        );
      },
    });
    await pipeline(req, budget, multipart, { signal: controller.signal });
    if (fileDone) await fileDone;
    if (error) throw error;
    if (!filename) throw new InputError('invalid_upload', 'Missing image');
    const { head, tail, contentType } = multipartEnvelope(
      `${inputNamespace(owner)}/${filename}`,
    );
    // Native uploads must not overwrite an existing shared input. ComfyUI may rename.
    const safeHead = Buffer.from(
      head
        .toString()
        .replace(
          'name="overwrite"\r\n\r\ntrue',
          'name="overwrite"\r\n\r\nfalse',
        ),
    );
    const length = (await stat(path)).size + safeHead.length + tail.length;
    if (limit && length > limit)
      throw new InputError(
        'upload_too_large',
        'Upload exceeds upstream request budget',
      );
    const body = Readable.from(
      (async function* () {
        yield safeHead;
        for await (const bytes of createReadStream(path)) yield bytes;
        yield tail;
      })(),
    );
    try {
      const target = resolveComfyUITarget();
      if (!target) throw new InputError('comfyui_not_configured', 'ComfyUI is not configured');
      return await fetchWithUpstreamTimeout(
        `${target.baseUrl}/upload/image`,
        {
          method: 'POST',
          headers: {
            ...target.headers,
            'content-type': contentType,
            'content-length': String(length),
            ...(comfyUser ? { 'comfy-user': comfyUser } : {}),
          },
          body: body as unknown as BodyInit,
          duplex: 'half',
        } as RequestInit,
        15 * 60 * 1000,
      );
    } finally {
      body.destroy();
    }
  } finally {
    clearTimeout(timed);
    await rm(path, { force: true });
  }
}
