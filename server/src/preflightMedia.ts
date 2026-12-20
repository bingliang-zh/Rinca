export type MediaE2eStatus = 'pass' | 'fail' | 'skipped';
export type AzureE2eStage = 'generate' | 'artifact';

export interface MediaE2eResult<Stage extends string> {
  stage: Stage;
  status: MediaE2eStatus;
  reason: string;
  durationMs: number;
}

export interface MediaE2eCallbacks<Stage extends string> {
  onStart?: (stage: Stage) => void;
  onResult?: (result: MediaE2eResult<Stage>) => void;
}

type FetchLike = typeof fetch;

interface E2eOptions {
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const MAX_JSON_BYTES = 32 * 1024 * 1024;

function cleanBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Hub base URL must use http or https');
  url.username = '';
  url.password = '';
  return url.toString().replace(/\/+$/, '');
}

function bearer(apiKey: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    return await fetchImpl(url, { ...init, signal: combinedSignal });
  } finally {
    clearTimeout(timer);
  }
}

async function limitedBytes(response: Response, limit: number): Promise<Buffer> {
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > limit) throw new Error(`Response exceeds ${limit} bytes`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > limit) throw new Error(`Response exceeds ${limit} bytes`);
  return body;
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
  const bytes = await limitedBytes(response, MAX_JSON_BYTES);
  let parsed: unknown;
  try {
    parsed = bytes.length ? JSON.parse(bytes.toString('utf8')) : {};
  } catch {
    throw new Error(`Hub returned invalid JSON (HTTP ${response.status})`);
  }
  if (!response.ok) {
    const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {};
    const detail = record.message ?? record.error ?? `HTTP ${response.status}`;
    throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Hub returned a non-object JSON response');
  return parsed as Record<string, unknown>;
}

function result<Stage extends string>(
  stage: Stage,
  status: MediaE2eStatus,
  reason: string,
  startedAt: number,
): MediaE2eResult<Stage> {
  return { stage, status, reason, durationMs: Date.now() - startedAt };
}

function emit<Stage extends string>(
  callbacks: MediaE2eCallbacks<Stage>,
  value: MediaE2eResult<Stage>,
): MediaE2eResult<Stage> {
  callbacks.onResult?.(value);
  return value;
}

function imageArtifact(value: unknown): { bytes: number; format: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Image response is not an object');
  const data = (value as Record<string, unknown>).data;
  if (!Array.isArray(data) || data.length === 0) throw new Error('Image response has no data rows');
  const first = data[0];
  if (typeof first !== 'object' || first === null || Array.isArray(first)) throw new Error('Image response has an invalid data row');
  const encoded = (first as Record<string, unknown>).b64_json;
  if (typeof encoded !== 'string' || !encoded) throw new Error('Image response did not include b64_json');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 64) throw new Error('Decoded image artifact is empty or truncated');
  const png = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  const webp = bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!png && !jpeg && !webp) throw new Error('Decoded artifact is not PNG, JPEG, or WebP');
  return { bytes: bytes.length, format: png ? 'PNG' : jpeg ? 'JPEG' : 'WebP' };
}

export async function runAzureE2e(
  hubBaseUrl: string,
  apiKey: string,
  model: string,
  callbacks: MediaE2eCallbacks<AzureE2eStage> = {},
  options: E2eOptions = {},
): Promise<MediaE2eResult<AzureE2eStage>[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const baseUrl = cleanBaseUrl(hubBaseUrl);
  const rows: MediaE2eResult<AzureE2eStage>[] = [];
  options.signal?.throwIfAborted();
  callbacks.onStart?.('generate');
  const startedAt = Date.now();
  let payload: Record<string, unknown>;
  try {
    const form = new FormData();
    for (const [key, value] of Object.entries({ model, prompt: 'A plain black square centered on a white background. No text.', n: 1, size: '1024x1024', quality: 'low', output_format: 'png' })) form.append(key, String(value));
    const response = await fetchWithTimeout(fetchImpl, `${baseUrl}/api/image/gen`, {
      method: 'POST',
      headers: bearer(apiKey),
      body: form,
    }, timeoutMs, options.signal);
    payload = await jsonResponse(response);
    rows.push(emit(callbacks, result('generate', 'pass', `Hub returned HTTP ${response.status} from ${model}.`, startedAt)));
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason ?? error;
    rows.push(emit(callbacks, result('generate', 'fail', error instanceof Error ? error.message : String(error), startedAt)));
    rows.push(emit(callbacks, { stage: 'artifact', status: 'skipped', reason: 'Skipped because minimal image generation failed.', durationMs: 0 }));
    return rows;
  }

  callbacks.onStart?.('artifact');
  const artifactStartedAt = Date.now();
  try {
    options.signal?.throwIfAborted();
    const artifact = imageArtifact(payload);
    rows.push(emit(callbacks, result('artifact', 'pass', `${artifact.format} artifact decoded successfully (${artifact.bytes} bytes).`, artifactStartedAt)));
  } catch (error) {
    rows.push(emit(callbacks, result('artifact', 'fail', error instanceof Error ? error.message : String(error), artifactStartedAt)));
  }
  return rows;
}
