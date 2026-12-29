import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { pipeline } from 'node:stream';
import { parser } from 'stream-json';
import { pick } from 'stream-json/filters/Pick';
import { streamArray } from 'stream-json/streamers/StreamArray';
import WebSocket from 'ws';
import { verifyKeyDetailed, updateKey, canUseExtraProvider, onApiKeyChange } from './auth';
import { EXTRA_PROVIDER } from './providerTypes';
import { isTrustedLanMode, trustedLanApiKey } from './trustedLanMode';
import { isComfyUIConfigured, resolveComfyUITarget } from './engineMedia';
import { trackUpgradedSocket } from './upgradedConnections';
import {
  getComfyUIJob,
  cancelComfyUIJob,
  submitComfyUIJob,
} from './comfyuiJobs';
import {
  stagingDir,
  beginUpload,
  appendUpload,
  finishUpload,
  abortUpload,
  InputError,
  ownedInput,
  inputReference,
  inputNamespace,
} from './comfyuiUploads';

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  return JSON.stringify(v);
}
function safeError(e: unknown) {
  const code = (e as { code?: string })?.code;
  return {
    code: typeof code === 'string' ? code : 'invalid_request',
    message: e instanceof InputError ? e.message : 'Operation failed',
  };
}
export async function submitAgentTask(owner: string, task: unknown) {
  const t = task as {
    submission_id?: unknown;
    client_ref?: unknown;
    prompt?: unknown;
    input_files?: unknown;
    extra_data?: unknown;
    outputs_to_execute?: unknown;
  };
  if (
    !t ||
    typeof t.submission_id !== 'string' ||
    !t.submission_id ||
    typeof t.prompt !== 'object' ||
    !t.prompt ||
    Array.isArray(t.prompt)
  )
    throw new InputError(
      'invalid_request',
      'Task requires submission_id and prompt',
    );
  const rawFiles = t.input_files ?? [];
  if (!Array.isArray(rawFiles) || rawFiles.some((x) => typeof x !== 'string'))
    throw new InputError(
      'invalid_request',
      'input_files must contain file ids',
    );
  const files = rawFiles as string[];
  const payload = {
    prompt: t.prompt,
    ...(t.extra_data === undefined ? {} : { extra_data: t.extra_data }),
    ...(t.outputs_to_execute === undefined
      ? {}
      : { outputs_to_execute: t.outputs_to_execute }),
  };
  const namespace = inputNamespace(owner);
  function check(v: unknown) {
    if (typeof v === 'string' && v.startsWith(`${namespace}/file_`)) {
      const id = v.slice(namespace.length + 1, namespace.length + 1 + 41);
      if (!files.includes(id))
        throw new InputError(
          'invalid_request',
          'Staged input must be declared in input_files',
        );
    }
    if (
      typeof v === 'string' &&
      v.startsWith('hub/') &&
      !v.startsWith(`${namespace}/`)
    )
      throw new InputError('input_not_owned', 'Foreign input reference');
    if (Array.isArray(v)) v.forEach(check);
    else if (v && typeof v === 'object') Object.values(v).forEach(check);
  }
  check(payload);
  // Resolve declared dependencies without guessing arbitrary node input names.
  const serialized = canonical(payload);
  for (const id of files) {
    const f = ownedInput(owner, id);
    const ref = inputReference(f);
    if (!serialized.includes(JSON.stringify(ref)))
      throw new InputError(
        'invalid_request',
        'Declared input is not referenced by the workflow',
      );
  }
  const digest = createHash('sha256')
    .update(canonical({ payload, input_files: [...new Set(files)].sort() }))
    .digest('hex');
  const job = await submitComfyUIJob(owner, payload, 'durable', {
    submissionId: t.submission_id,
    digest,
    inputFiles: files,
  });
  return { client_ref: t.client_ref, task_id: job.job_id, status: job.status };
}

// Stream raw RFC 6455 frame payloads directly to disk/files. The standard ws
// Receiver assembles complete messages, which would buffer unrestricted uploads.
export class Wire {
  private iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private offset = 0;
  private sending: Promise<void> = Promise.resolve();
  private framing: Promise<void> = Promise.resolve();
  constructor(
    private socket: Socket,
    head: Buffer,
  ) {
    if (head.length) socket.unshift(head);
    this.iterator = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  }
  async read(n: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let left = n;
    while (left) {
      if (this.offset === this.buffer.length) {
        const next = await this.iterator.next();
        if (next.done) throw new Error('Disconnected');
        this.buffer = next.value;
        this.offset = 0;
      }
      const count = Math.min(left, this.buffer.length - this.offset);
      chunks.push(this.buffer.subarray(this.offset, this.offset + count));
      this.offset += count;
      left -= count;
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  }
  private async write(bytes: Buffer) {
    if (this.socket.destroyed) throw new Error('Disconnected');
    if (!this.socket.write(bytes))
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          this.socket.off('drain', drain);
          this.socket.off('close', close);
          this.socket.off('error', fail);
        };
        const drain = () => {
          cleanup();
          resolve();
        };
        const close = () => {
          cleanup();
          reject(new Error('Disconnected'));
        };
        const fail = (e: Error) => {
          cleanup();
          reject(e);
        };
        this.socket.once('drain', drain);
        this.socket.once('close', close);
        this.socket.once('error', fail);
      });
  }
  private frame(opcode: number, bytes: Buffer, fin = true): Promise<void> {
    const next = this.framing.then(() => this.writeFrame(opcode, bytes, fin));
    this.framing = next.catch(() => {});
    return next;
  }
  private async writeFrame(opcode: number, bytes: Buffer, fin = true) {
    const h = Buffer.alloc(
      bytes.length < 126 ? 2 : bytes.length < 65536 ? 4 : 10,
    );
    h[0] = (fin ? 128 : 0) | opcode;
    if (h.length === 2) h[1] = bytes.length;
    else if (h.length === 4) {
      h[1] = 126;
      h.writeUInt16BE(bytes.length, 2);
    } else {
      h[1] = 127;
      h.writeBigUInt64BE(BigInt(bytes.length), 2);
    }
    await this.write(h);
    await this.write(bytes);
  }
  send(value: unknown) {
    return this.sendParts(
      (async function* () {
        yield JSON.stringify(value);
      })(),
    );
  }
  sendParts(parts: AsyncIterable<string>) {
    const next = this.sending.then(async () => {
      let first = true;
      for await (const part of parts) {
        await this.frame(first ? 1 : 0, Buffer.from(part), false);
        first = false;
      }
      await this.frame(first ? 1 : 0, Buffer.alloc(0));
    });
    this.sending = next.catch(() => {});
    return next;
  }
  async receive(
    onStart: (opcode: number) => Promise<void>,
    onData: (bytes: Buffer) => Promise<void>,
    onEnd: () => Promise<void>,
  ) {
    let active = 0;
    for (;;) {
      const h = await this.read(2);
      const fin = !!(h[0] & 128);
      const op = h[0] & 15;
      if (h[0] & 112 || !(h[1] & 128)) throw new Error('Invalid frame');
      const encoding = h[1] & 127;
      let length = encoding;
      if (encoding === 126) {
        length = (await this.read(2)).readUInt16BE();
        if (length < 126) throw new Error('Non-minimal frame length');
      } else if (encoding === 127) {
        const n = (await this.read(8)).readBigUInt64BE();
        if (n < 65536n || n > BigInt(Number.MAX_SAFE_INTEGER))
          throw new Error('Invalid frame length');
        length = Number(n);
      }
      if (op >= 8 && (!fin || length > 125))
        throw new Error('Invalid control frame');
      const mask = await this.read(4);
      if (op >= 8) {
        const data = Buffer.from(await this.read(length));
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
        if (op === 8) {
          if (data.length === 1) throw new Error('Invalid close payload');
          if (data.length >= 2) {
            const code = data.readUInt16BE();
            if (
              !(
                (code >= 1000 &&
                  code <= 1014 &&
                  ![1004, 1005, 1006].includes(code)) ||
                (code >= 3000 && code <= 4999)
              )
            )
              throw new Error('Invalid close status');
            new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(2));
          }
          await this.frame(8, data);
          this.socket.end();
          return;
        }
        if (op === 9) await this.frame(10, data);
        else if (op !== 10) throw new Error('Invalid control opcode');
        continue;
      }
      if (op === 0) {
        if (!active) throw new Error('Invalid continuation');
      } else {
        if (active || (op !== 1 && op !== 2))
          throw new Error('Invalid data opcode');
        active = op;
        await onStart(op);
      }
      let pos = 0;
      while (pos < length) {
        const data = Buffer.from(
          await this.read(Math.min(65536, length - pos)),
        );
        for (let i = 0; i < data.length; i++) data[i] ^= mask[(pos + i) % 4];
        await onData(data);
        pos += data.length;
      }
      if (fin) {
        await onEnd();
        active = 0;
      }
    }
  }
}
async function envelope(path: string) {
  const p = parser();
  const src = createReadStream(path);
  pipeline(src, p, () => {});
  let depth = 0;
  let key = '';
  const meta: Record<string, unknown> = {};
  const seen = new Set<string>();
  let root = false;
  let dataObject = false;
  let dataKey = '';
  const kinds: Record<string, string> = {};
  const dataSeen = new Set<string>();
  for await (const token of p) {
    if (token.name === 'startObject' || token.name === 'startArray') {
      if (depth === 1 && key === 'data')
        dataObject = token.name === 'startObject';
      if (depth === 2 && dataObject) kinds[dataKey] = token.name;
      if (!depth) {
        if (token.name !== 'startObject' || root)
          throw new InputError('invalid_request', 'Invalid envelope');
        root = true;
      }
      depth++;
    } else if (token.name === 'endObject' || token.name === 'endArray') depth--;
    else if (token.name === 'keyValue' && depth === 2 && dataObject) {
      dataKey = token.value;
      if (dataSeen.has(dataKey))
        throw new InputError('invalid_request', 'Duplicate data field');
      dataSeen.add(dataKey);
    } else if (token.name === 'keyValue' && depth === 1) {
      key = token.value;
      if (seen.has(key))
        throw new InputError('invalid_request', 'Duplicate envelope field');
      seen.add(key);
    } else if (
      depth === 1 &&
      [
        'stringValue',
        'numberValue',
        'nullValue',
        'trueValue',
        'falseValue',
      ].includes(token.name)
    )
      meta[key] =
        token.name === 'numberValue' ? Number(token.value) : token.value;
  }
  if (
    !root ||
    !dataObject ||
    meta.version !== 1 ||
    typeof meta.request_id !== 'string' ||
    typeof meta.type !== 'string' ||
    !seen.has('data')
  )
    throw new InputError('invalid_request', 'Invalid versioned envelope');
  const type = String(meta.type);
  if (
    type.startsWith('tasks.') &&
    kinds[type === 'tasks.submit' ? 'tasks' : 'ids'] !== 'startArray'
  )
    throw new InputError('invalid_request', 'Missing task array');
  return meta as { request_id: string; type: string };
}
async function* items(path: string, field: string) {
  const src = createReadStream(path);
  const p = parser();
  const filter = pick({ filter: `data.${field}` });
  const arr = streamArray();
  pipeline(src, p, filter, arr, () => {});
  let n = 0;
  for await (const entry of arr) {
    n++;
    yield entry.value;
  }
  // An empty array is valid; a missing array is rejected by operation validation.
  if (!n) return;
}
async function dataObject(path: string): Promise<Record<string, unknown>> {
  const src = createReadStream(path);
  const tokens = parser();
  pipeline(src, tokens, () => {});
  const result: Record<string, unknown> = {};
  const fields = new Set(['filename', 'size', 'sha256', 'transfer_id']);
  let depth = 0;
  let rootKey = '';
  let field = '';
  // Only scalar upload metadata is needed. Never assemble arbitrary extra
  // objects/arrays from an unrestricted control message in memory.
  for await (const token of tokens) {
    if (token.name === 'startObject' || token.name === 'startArray') depth++;
    else if (token.name === 'endObject' || token.name === 'endArray') depth--;
    else if (token.name === 'keyValue' && depth === 1) rootKey = token.value;
    else if (token.name === 'keyValue' && depth === 2 && rootKey === 'data')
      field = token.value;
    else if (
      depth === 2 &&
      rootKey === 'data' &&
      fields.has(field) &&
      [
        'stringValue',
        'numberValue',
        'nullValue',
        'trueValue',
        'falseValue',
      ].includes(token.name)
    )
      result[field] =
        token.name === 'numberValue' ? Number(token.value) : token.value;
  }
  return result;
}
const buckets = new Map<string, { at: number; count: number }>();
// ComfyUI has one connection per client id. Share that connection across
// subscribers instead of letting a second agent evict the first one's feed.
const feeds = new Map<
  string,
  {
    socket: WebSocket;
    listeners: Set<(event: unknown) => Promise<void>>;
  }
>();
function progressFeed(
  url: string,
  headers: Record<string, string>,
  listener: (event: unknown) => Promise<void>,
) {
  let feed = feeds.get(url);
  if (!feed || feed.socket.readyState >= WebSocket.CLOSING) {
    const socket = Object.keys(headers).length ? new WebSocket(url, { headers }) : new WebSocket(url);
    feed = { socket, listeners: new Set() };
    feeds.set(url, feed);
    const current = feed;
    socket.on('error', () => {});
    socket.on('close', () => {
      if (feeds.get(url) === current) feeds.delete(url);
    });
    socket.on('message', (bytes, binary) => {
      if (binary) return;
      let event: unknown;
      try {
        event = JSON.parse(bytes.toString());
      } catch {
        return;
      }
      socket.pause();
      void Promise.all(
        [...current.listeners].map((fn) => fn(event).catch(() => {})),
      ).finally(() => {
        if (socket.readyState === WebSocket.OPEN) socket.resume();
      });
    });
  }
  const current = feed;
  current.listeners.add(listener);
  return {
    socket: current.socket,
    release: () => {
      current.listeners.delete(listener);
      if (!current.listeners.size) {
        if (feeds.get(url) === current) feeds.delete(url);
        current.socket.close();
      }
    },
  };
}
function rate(owner: string) {
  const now = Date.now();
  for (const [id, b] of buckets) if (now - b.at > 60000) buckets.delete(id);
  const b = buckets.get(owner) || { at: now, count: 0 };
  buckets.set(owner, b);
  if (++b.count > 120)
    throw new InputError('rate_limited', 'Too many control operations');
}
export function upgradeComfyUIAgent(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
): boolean {
  if (req.url?.split('?')[0] !== '/api/comfyui/ws') return false;
  const raw = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const auth = () =>
    isTrustedLanMode()
      ? trustedLanApiKey()
      : raw
        ? (() => {
            const r = verifyKeyDetailed(raw);
            return r.ok && canUseExtraProvider(r.key, EXTRA_PROVIDER.comfyui) ? r.key : null;
          })()
        : null;
  const owner = auth();
  const key = req.headers['sec-websocket-key'];
  const url = new URL(req.url!, 'http://hub.local');
  if (
    !owner ||
    !isComfyUIConfigured() ||
    [...url.searchParams.keys()].length ||
    req.method !== 'GET' ||
    req.headers.upgrade?.toLowerCase() !== 'websocket' ||
    req.headers['sec-websocket-version'] !== '13' ||
    typeof key !== 'string' ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key)
  ) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return true;
  }
  const ownerId = owner.id;
  const accept = createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  updateKey(ownerId, { lastUsedAt: Date.now() });
  const untrack = trackUpgradedSocket(socket, upgraded => upgraded.destroy());
  socket.once('close', untrack);
  const wire = new Wire(socket, head);
  let transfer: string | undefined;
  let path: string | undefined;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let opcode = 0;
  let decoder: TextDecoder | undefined;
  const subscriptions = new Map<
    string,
    { snapshot: string; upstream?: WebSocket; release?: () => void }
  >();
  let polling = false;
  const allowed = () => {
    if (auth()?.id !== ownerId || !isComfyUIConfigured()) {
      socket.destroy();
      throw new InputError('access_revoked', 'Access revoked');
    }
  };
  const unsubscribe = onApiKeyChange(ownerId, () => {
    try { allowed(); } catch { /* The access check closes revoked sockets. */ }
  });
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    void (async () => {
      allowed();
      for (const [id, s] of subscriptions) {
        const job = getComfyUIJob(ownerId, id);
        if (!job) {
          s.release?.();
          subscriptions.delete(id);
          continue;
        }
        const snapshot = JSON.stringify(job);
        if (snapshot !== s.snapshot) {
          s.snapshot = snapshot;
          await wire.send({
            version: 1,
            type: 'tasks.updated',
            data: publicTask(job),
          });
        }
        if (
          job.status === 'running' ||
          (job.status === 'queued' && job.prompt_id)
        ) {
          // Native client ids belong to the browser's existing connection.
          // Connecting with that id would evict the unmodified ComfyUI UI.
          if (job.source === 'native') continue;
          if (!s.upstream || s.upstream.readyState >= WebSocket.CLOSING) {
            s.release?.();
            const clientId = id;
            const target = resolveComfyUITarget();
            if (!target) continue;
            const base = target.baseUrl
              .replace(/^http/, 'ws')
              .replace(/\/+$/, '');
            const feed = progressFeed(
              `${base}/ws?clientId=${encodeURIComponent(clientId)}`,
              target.headers,
              async (value) => {
                try {
                  const event = value as {
                    type?: string;
                    data?: { prompt_id?: string };
                  };
                  allowed();
                  const current = getComfyUIJob(ownerId, id);
                  if (
                    current?.prompt_id &&
                    event.data?.prompt_id === current.prompt_id &&
                    ['progress', 'executing'].includes(event.type || '')
                  ) {
                    await wire.send({
                      version: 1,
                      type: 'tasks.progress',
                      data: { task_id: id, progress: event.data },
                    });
                  }
                } catch {
                  socket.destroy();
                }
              },
            );
            s.upstream = feed.socket;
            s.release = feed.release;
          }
        } else {
          s.release?.();
          s.release = undefined;
          s.upstream = undefined;
        }
      }
    })()
      .catch(() => socket.destroy())
      .finally(() => {
        polling = false;
      });
  }, 2000);
  timer.unref();
  const publicTask = (job: NonNullable<ReturnType<typeof getComfyUIJob>>) => ({
    ...job,
    task_id: job.job_id,
    outputs: job.outputs.map((f) => ({
      ...f,
      url: `/comfyui/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder || '', type: f.type || 'output' })}`,
    })),
  });
  async function process(path: string) {
    const m = await envelope(path);
    try {
      await execute(path, m);
    } catch (e) {
      await wire.send({
        version: 1,
        request_id: m.request_id,
        error: safeError(e),
      });
    }
  }
  async function execute(
    path: string,
    m: { request_id: string; type: string },
  ) {
    allowed();
    if (m.type !== 'tasks.submit') rate(ownerId);
    updateKey(ownerId, { lastUsedAt: Date.now() });
    if (
      [
        'tasks.submit',
        'tasks.get',
        'tasks.cancel',
        'tasks.subscribe',
        'tasks.unsubscribe',
      ].includes(m.type)
    ) {
      const field = m.type === 'tasks.submit' ? 'tasks' : 'ids';
      await wire.sendParts(
        (async function* () {
          yield JSON.stringify({ version: 1, request_id: m.request_id }).slice(
            0,
            -1,
          ) + ',"data":{"results":[';
          let first = true;
          for await (const item of items(path, field)) {
            allowed();
            let result: unknown;
            try {
              if (m.type === 'tasks.submit') {
                rate(ownerId);
                result = await submitAgentTask(ownerId, item);
              } else {
                if (typeof item !== 'string')
                  throw new InputError(
                    'invalid_request',
                    'Task id must be a string',
                  );
                const job = getComfyUIJob(ownerId, item);
                if (!job)
                  throw new InputError('task_not_found', 'Task not found');
                if (m.type === 'tasks.get') result = publicTask(job);
                else if (m.type === 'tasks.cancel')
                  result = {
                    task_id: item,
                    cancelled: await cancelComfyUIJob(ownerId, item),
                  };
                else if (m.type === 'tasks.subscribe') {
                  if (!subscriptions.has(item))
                    subscriptions.set(item, { snapshot: '' });
                  result = { task_id: item, subscribed: true };
                } else {
                  subscriptions.get(item)?.release?.();
                  subscriptions.delete(item);
                  result = { task_id: item, subscribed: false };
                }
              }
            } catch (e) {
              result = {
                ...(m.type === 'tasks.submit'
                  ? { client_ref: item?.client_ref }
                  : { task_id: item }),
                error: safeError(e),
              };
            }
            yield (first ? '' : ',') + JSON.stringify(result);
            first = false;
          }
          yield ']}}';
        })(),
      );
      return;
    }
    const data = (await dataObject(path)) as { transfer_id?: string };
    let result: unknown;
    if (m.type === 'files.upload.begin') {
      if (transfer)
        throw new InputError('upload_busy', 'An upload is already active');
      const r = await beginUpload(ownerId, data);
      transfer = r.transfer_id;
      result = r;
    } else if (m.type === 'files.upload.finish') {
      if (!transfer || data?.transfer_id !== transfer)
        throw new InputError('upload_not_found', 'Upload not found');
      const id = transfer;
      transfer = undefined;
      result = await finishUpload(ownerId, id);
    } else if (m.type === 'files.upload.abort') {
      if (!transfer || data?.transfer_id !== transfer)
        throw new InputError('upload_not_found', 'Upload not found');
      await abortUpload(ownerId, transfer);
      transfer = undefined;
      result = { aborted: true };
    } else
      throw new InputError('unsupported_operation', 'Unsupported operation');
    await wire.send({ version: 1, request_id: m.request_id, data: result });
  }
  void wire
    .receive(
      async (op) => {
        allowed();
        opcode = op;
        decoder =
          op === 1 ? new TextDecoder('utf-8', { fatal: true }) : undefined;
        if (op === 1) {
          path = join(stagingDir(), `${randomUUID()}.json-message`);
          file = await open(path, 'wx', 0o600);
        } else if (!transfer)
          throw new InputError('upload_not_found', 'No active upload');
      },
      async (bytes) => {
        allowed();
        if (opcode === 1) {
          decoder!.decode(bytes, { stream: true });
          let pos = 0;
          while (pos < bytes.length) {
            const r = await file!.write(bytes, pos, bytes.length - pos);
            pos += r.bytesWritten;
          }
        } else await appendUpload(ownerId, transfer!, bytes);
      },
      async () => {
        if (opcode !== 1) return;
        decoder!.decode();
        const p = path!;
        await file!.close();
        file = undefined;
        try {
          await process(p);
        } catch (e) {
          await wire.send({ version: 1, error: safeError(e) });
        } finally {
          await rm(p, { force: true });
          path = undefined;
        }
      },
    )
    .catch(() => socket.destroy())
    .finally(async () => {
      clearInterval(timer);
      unsubscribe();
      for (const s of subscriptions.values()) s.release?.();
      if (transfer) await abortUpload(ownerId, transfer);
      await file?.close().catch(() => {});
      if (path) await rm(path, { force: true });
    })
    .catch(() => console.warn('[comfyui-agent] upload cleanup failed'));
  return true;
}
