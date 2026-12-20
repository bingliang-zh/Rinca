import { Request } from 'express';
import * as https from 'https';
import * as http from 'http';
import * as crypto from 'crypto';
import { GPT_IMAGE_PRICING_MODE } from './auth';
import { getDefaultImageModel } from './config';
import { getServiceConfig } from './serviceConfig';
import { configureUpstreamRequest, readUpstreamBody } from './upstream';
import {
  MAX_B64_IMAGE_BYTES,
  MAX_IMAGE_HISTORY_IMAGES,
  type ImageHistoryBlob,
  type StoredImageEntry,
} from './historyStore';

type ImageOp = 'generations' | 'edits';

function getFoundryConfig(): { endpoint: string; apiKey: string; deployment: string } {
  const config = getServiceConfig();
  const endpoint = config.foundryImageEndpoint;
  const apiKey = config.foundryImageKey;
  const deployment = getDefaultImageModel();
  if (!endpoint) throw new Error('FOUNDRY_IMAGE_ENDPOINT not set');
  if (!apiKey) throw new Error('FOUNDRY_IMAGE_KEY not set');
  return { endpoint: endpoint.replace(/\/+$/, ''), apiKey, deployment };
}

export interface ImageHistoryPayload {
  entry: StoredImageEntry;
  blobs: ImageHistoryBlob[];
}

export interface ProxyResult {
  requestId: string;
  model: string;
  imageCount: number;
  status: number;
  error: string | null;
  durationMs: number;
  metadata: Record<string, unknown>;
  body: Buffer;
  contentType: string;
  history?: ImageHistoryPayload;
}

export class ImageMaterializationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ImageMaterializationError';
  }
}

function makeRequest(
  url: string,
  headers: Record<string, string>,
  body: Buffer,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: { 'Content-Length': body.length, ...headers },
      },
      resolve,
    );
    configureUpstreamRequest(req);
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function jsonBody(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value));
}

function resultBase(
  requestId: string,
  model: string,
  status: number,
  error: string | null,
  durationMs: number,
  metadata: Record<string, unknown>,
  body: Buffer,
  contentType = 'application/json',
): ProxyResult {
  return { requestId, model, imageCount: 0, status, error, durationMs, metadata, body, contentType };
}

function validMime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const mime = value.split(';', 1)[0].trim().toLowerCase();
  return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : null;
}

function mimeForFormat(format: string): string {
  return format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png';
}

function formatForMime(mime: string, fallback: string): string {
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpeg';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/png') return 'png';
  return fallback;
}

function normalizeFormat(value: unknown, fallback = 'png'): string {
  return value === 'jpeg' || value === 'webp' || value === 'png' ? value : fallback;
}

function decodeBase64(value: string, format: string): ImageHistoryBlob {
  const normalized = value.replace(/\s/g, '');
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    throw new ImageMaterializationError('Upstream returned invalid base64 image data.');
  }
  const estimatedBytes = Math.floor(normalized.length * 3 / 4);
  if (estimatedBytes > MAX_B64_IMAGE_BYTES) {
    throw new ImageMaterializationError('Upstream image exceeds the 16MB history limit.');
  }
  const data = Buffer.from(normalized, 'base64');
  if (data.length === 0 || data.length > MAX_B64_IMAGE_BYTES) {
    throw new ImageMaterializationError('Upstream image is empty or exceeds the 16MB history limit.');
  }
  return { mime: mimeForFormat(format), data };
}

function decodeDataUrl(value: string, fallbackFormat: string): ImageHistoryBlob {
  const comma = value.indexOf(',');
  if (!value.startsWith('data:') || comma < 0) {
    throw new ImageMaterializationError('Upstream returned an invalid data URL image.');
  }
  const header = value.slice(5, comma);
  const [rawMime, ...flags] = header.split(';');
  const mime = validMime(rawMime) ?? mimeForFormat(fallbackFormat);
  const payload = value.slice(comma + 1);
  let data: Buffer;
  try {
    data = flags.includes('base64')
      ? decodeBase64(payload, formatForMime(mime, fallbackFormat)).data
      : Buffer.from(decodeURIComponent(payload), 'utf8');
  } catch (err) {
    if (err instanceof ImageMaterializationError) throw err;
    throw new ImageMaterializationError('Upstream returned an invalid data URL image.', { cause: err });
  }
  if (data.length === 0 || data.length > MAX_B64_IMAGE_BYTES) {
    throw new ImageMaterializationError('Upstream image is empty or exceeds the 16MB history limit.');
  }
  return { mime, data };
}

function downloadImageUrl(value: string, fallbackFormat: string, redirects = 0): Promise<ImageHistoryBlob> {
  if (value.startsWith('data:')) return Promise.resolve(decodeDataUrl(value, fallbackFormat));
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (err) {
    return Promise.reject(new ImageMaterializationError('Upstream returned an invalid image URL.', { cause: err }));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new ImageMaterializationError('Upstream image URL must use http or https.'));
  }
  if (parsed.username || parsed.password) {
    return Promise.reject(new ImageMaterializationError('Upstream image URL may not contain credentials.'));
  }
  if (redirects > 3) {
    return Promise.reject(new ImageMaterializationError('Too many redirects while downloading upstream image.'));
  }

  return new Promise((resolve, reject) => {
    const mod = parsed.protocol === 'https:' ? https : http;
    const request = mod.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        headers: { Accept: 'image/*,*/*;q=0.8' },
      },
      (response) => {
        const status = response.statusCode ?? 502;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location) {
          response.resume();
          try {
            void downloadImageUrl(new URL(location, parsed).toString(), fallbackFormat, redirects + 1)
              .then(resolve, reject);
          } catch (err) {
            reject(new ImageMaterializationError('Upstream returned an invalid image redirect.', { cause: err }));
          }
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new ImageMaterializationError(`Failed to download upstream image (HTTP ${status}).`));
          return;
        }
        const contentLength = Number(response.headers['content-length'] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_B64_IMAGE_BYTES) {
          response.destroy();
          reject(new ImageMaterializationError('Upstream image exceeds the 16MB history limit.'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_B64_IMAGE_BYTES) {
            settled = true;
            response.destroy();
            reject(new ImageMaterializationError('Upstream image exceeds the 16MB history limit.'));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.on('end', () => {
          if (settled) return;
          settled = true;
          const data = Buffer.concat(chunks);
          if (data.length === 0) {
            reject(new ImageMaterializationError('Upstream image download was empty.'));
            return;
          }
          const headerMime = validMime(response.headers['content-type']);
          const mime = headerMime ?? mimeForFormat(fallbackFormat);
          resolve({ mime, data });
        });
        response.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(new ImageMaterializationError('Upstream image download failed.', { cause: err }));
          }
        });
      },
    );
    configureUpstreamRequest(request);
    request.setTimeout(30_000, () => {
      request.destroy(new Error('image download timeout'));
    });
    request.on('error', (err) => reject(new ImageMaterializationError('Upstream image download failed.', { cause: err })));
  });
}

export async function materializeImageResults(
  data: unknown,
  outputFormat: string,
): Promise<ImageHistoryBlob[]> {
  if (!Array.isArray(data) || data.length === 0) {
    throw new ImageMaterializationError('Upstream returned no images.');
  }
  if (data.length > MAX_IMAGE_HISTORY_IMAGES) {
    throw new ImageMaterializationError(
      `Upstream returned ${data.length} images; the history limit is ${MAX_IMAGE_HISTORY_IMAGES}.`,
    );
  }
  const format = normalizeFormat(outputFormat);
  const result: ImageHistoryBlob[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') {
      throw new ImageMaterializationError('Upstream returned an invalid image item.');
    }
    const value = item as Record<string, unknown>;
    if (typeof value.b64_json === 'string') {
      result.push(decodeBase64(value.b64_json, format));
    } else if (typeof value.url === 'string') {
      result.push(await downloadImageUrl(value.url, format));
    } else {
      throw new ImageMaterializationError('Upstream image item has neither b64_json nor url.');
    }
  }
  return result;
}

/** Read text-only multipart fields without buffering file parts as strings. */
export function readMultipartTextFields(body: Buffer, contentType: string): Record<string, string> {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const rawBoundary = (match?.[1] ?? match?.[2] ?? '').trim();
  if (!rawBoundary || rawBoundary.length > 200) return {};
  const boundary = Buffer.from(`--${rawBoundary}`);
  const separator = Buffer.from('\r\n\r\n');
  const fields: Record<string, string> = {};
  let cursor = 0;
  while (cursor < body.length) {
    const start = body.indexOf(boundary, cursor);
    if (start < 0) break;
    let partStart = start + boundary.length;
    if (body.subarray(partStart, partStart + 2).toString('ascii') === '--') break;
    if (body.subarray(partStart, partStart + 2).toString('ascii') === '\r\n') partStart += 2;
    const headerEnd = body.indexOf(separator, partStart);
    if (headerEnd < 0) break;
    const headers = body.subarray(partStart, headerEnd).toString('latin1');
    const disposition = /content-disposition:[^\r\n]*\bname="([^"]+)"[^\r\n]*/i.exec(headers);
    const partEnd = body.indexOf(boundary, headerEnd + separator.length);
    if (!disposition || partEnd < 0 || /\bfilename=/i.test(disposition[0])) {
      cursor = partEnd >= 0 ? partEnd : body.length;
      continue;
    }
    const end = partEnd >= 2 && body.subarray(partEnd - 2, partEnd).toString('ascii') === '\r\n'
      ? partEnd - 2
      : partEnd;
    fields[disposition[1]] = body.subarray(headerEnd + separator.length, end).toString('utf8');
    cursor = partEnd;
  }
  return fields;
}

function field(record: Record<string, unknown>, name: string, fallback = ''): string {
  return typeof record[name] === 'string' ? record[name] as string : fallback;
}

function numberField(record: Record<string, unknown>, name: string, fallback = 0): number {
  const value = record[name];
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function numericTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Copy only the four numeric GPT Images token facts used for Azure billing.
 * Do not retain the rest of usage or any other part of the upstream response.
 */
function imageUsageMetadata(usage: unknown): Record<string, unknown> | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const source = usage as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of ['input_tokens_details', 'output_tokens_details'] as const) {
    const value = source[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const details = value as Record<string, unknown>;
    const tokens: Record<string, number> = {};
    for (const tokenKey of ['text_tokens', 'image_tokens'] as const) {
      const tokenCount = numericTokenCount(details[tokenKey]);
      if (tokenCount !== undefined) tokens[tokenKey] = tokenCount;
    }
    if (Object.keys(tokens).length > 0) result[key] = tokens;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function buildHistoryEntry(
  prompt: string,
  model: string,
  fields: Record<string, unknown>,
  blobs: ImageHistoryBlob[],
): StoredImageEntry {
  const requestedFormat = normalizeFormat(field(fields, 'output_format'), formatForMime(blobs[0].mime, 'png'));
  const params = {
    size: field(fields, 'size', 'auto') || 'auto',
    quality: field(fields, 'quality', 'auto') || 'auto',
    output_format: requestedFormat,
    ...(numberField(fields, 'output_compression') > 0
      ? { output_compression: numberField(fields, 'output_compression') }
      : {}),
    ...(field(fields, 'background') ? { background: field(fields, 'background') } : {}),
    ...(field(fields, 'moderation') ? { moderation: field(fields, 'moderation') } : {}),
    n: Math.max(1, Math.floor(numberField(fields, 'n', blobs.length))),
    ...(model ? { model } : {}),
  };
  return {
    id: crypto.randomUUID(),
    prompt,
    params,
    imageCount: blobs.length,
    format: formatForMime(blobs[0].mime, requestedFormat),
    createdAt: Date.now(),
  };
}

/**
 * Forward an image request to Azure Foundry's OpenAI-compatible endpoint.
 * Successful responses are held until all output images are materialized so
 * the caller can commit history before sending the response to the client.
 */
export async function proxyImageRequest(
  req: Request,
  op: ImageOp,
): Promise<ProxyResult> {
  const requestId = req.requestId ?? crypto.randomUUID();
  const startedAt = Date.now();
  const { endpoint, apiKey, deployment } = getFoundryConfig();

  const url = `${endpoint}/images/${op}`;
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  let payload: Buffer;
  let model = deployment;
  let prompt = '';
  const metadata: Record<string, unknown> = {
    op,
    image_pricing_mode: GPT_IMAGE_PRICING_MODE,
  };
  let fields: Record<string, unknown>;

  if (op === 'generations') {
    const body = { ...((req.body ?? {}) as Record<string, unknown>) };
    if (!body.model) body.model = deployment;
    model = field(body, 'model', deployment);
    prompt = field(body, 'prompt');
    delete body.stream;
    delete body.partial_images;
    payload = Buffer.from(JSON.stringify(body));
    headers['Content-Type'] = 'application/json';
    fields = body;
  } else {
    const contentType = req.headers['content-type'];
    if (!contentType || !contentType.includes('multipart/form-data')) {
      const body = jsonBody({ error: `${op} requires multipart/form-data` });
      return resultBase(requestId, model, 400, 'bad content-type', Date.now() - startedAt, metadata, body);
    }
    headers['Content-Type'] = contentType;
    payload = (req as { rawBody?: Buffer }).rawBody as Buffer;
    if (!payload) {
      const body = jsonBody({ error: 'empty body' });
      return resultBase(requestId, model, 400, 'empty body', Date.now() - startedAt, metadata, body);
    }
    const multipart = readMultipartTextFields(payload, contentType);
    fields = multipart;
    model = field(fields, 'model', deployment);
    prompt = field(fields, 'prompt');
  }

  for (const key of ['size', 'quality', 'n', 'output_format', 'output_compression', 'background', 'moderation'] as const) {
    if (fields[key] !== undefined && fields[key] !== '') metadata[key] = fields[key];
  }
  metadata.model = model;

  let upstream: http.IncomingMessage;
  try {
    upstream = await makeRequest(url, headers, payload);
  } catch (err: any) {
    const code = err?.code ?? '';
    const elapsed = Date.now() - startedAt;
    let message: string;
    if (code === 'ECONNRESET' || /socket hang up/i.test(String(err?.message))) {
      message = `Upstream Foundry closed the connection after ${(elapsed / 1000).toFixed(1)}s without responding (model="${model}"). This usually means the deployment is overloaded or the request was silently dropped.`;
    } else if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
      message = `Upstream Foundry did not respond within ${(elapsed / 1000).toFixed(1)}s (model="${model}"). The deployment may be cold-starting or congested.`;
    } else {
      message = `Network error talking to Foundry (model="${model}"): ${err?.message ?? String(err)}`;
    }
    const body = jsonBody({ error: 'Image proxy error', message, code, model, elapsedMs: elapsed });
    return resultBase(requestId, model, 502, message, elapsed, metadata, body);
  }

  const status = upstream.statusCode ?? 502;
  const upstreamCt = typeof upstream.headers['content-type'] === 'string'
    ? upstream.headers['content-type']
    : 'application/json';
  const body = await readUpstreamBody(upstream, 64 * 1024 * 1024);
  let parsed: any;
  let imageCount = 0;
  let error: string | null = null;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
    if (Array.isArray(parsed.data)) imageCount = parsed.data.length;
    if (parsed.error) error = 'Upstream returned an image API error.';
  } catch {
    if (status >= 400) error = `non-json upstream response (status ${status})`;
  }

  const usageMetadata = imageUsageMetadata(parsed?.usage);
  if (usageMetadata) metadata.usage = usageMetadata;

  const result = resultBase(requestId, model, status, error, Date.now() - startedAt, metadata, body, upstreamCt);
  result.imageCount = imageCount;
  if (status >= 200 && status < 300) {
    if (error) throw new ImageMaterializationError(error);
    const outputFormat = normalizeFormat(field(fields, 'output_format'), 'png');
    const blobs = await materializeImageResults(parsed?.data, outputFormat);
    result.history = {
      entry: buildHistoryEntry(prompt, model, fields, blobs),
      blobs,
    };
    result.imageCount = blobs.length;
  }
  return result;
}
