import type { IncomingMessage, ClientRequest } from 'node:http';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export function upstreamTimeoutMs(): number {
  return DEFAULT_TIMEOUT_MS;
}

const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 900_000;

/** Budget until response headers or the first SSE frame arrive. */
export function upstreamFirstByteTimeoutMs(): number {
  return DEFAULT_FIRST_BYTE_TIMEOUT_MS;
}

export function upstreamMaxResponseBytes(): number {
  return DEFAULT_MAX_RESPONSE_BYTES;
}

/**
 * Stop waiting for a shared in-flight operation when the caller is aborted
 * without aborting the underlying operation for its other callers.
 */
export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('The operation was aborted.'));

  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error('The operation was aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

export function configureUpstreamRequest(request: ClientRequest, timeoutMs = upstreamTimeoutMs()): void {
  request.setTimeout(timeoutMs, () => {
    request.destroy(new Error(`upstream request timed out after ${timeoutMs}ms`));
  });
}

export async function fetchWithUpstreamTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = upstreamTimeoutMs(),
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return fetch(url, { ...init, signal });
}

export async function readUpstreamFetchBody(
  response: Response,
  maxBytes = upstreamMaxResponseBytes(),
): Promise<Buffer> {
  const declaredLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error(`upstream response exceeded ${maxBytes} bytes`);
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = Buffer.from(next.value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`upstream response exceeded ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export function readUpstreamBody(
  stream: IncomingMessage,
  maxBytes = upstreamMaxResponseBytes(),
): Promise<Buffer> {
  const declaredLength = Number.parseInt(String(stream.headers['content-length'] ?? ''), 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    stream.destroy();
    return Promise.reject(new Error(`upstream response exceeded ${maxBytes} bytes`));
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(error);
    };

    stream.on('data', (chunk: Buffer | string) => {
      // First body byte: shorten the post-headers gap budget to the idle
      // timeout (vLLM may send headers before prefill finishes).
      if (chunks.length === 0) (stream as { aihubArmIdleBudget?: () => void }).aihubArmIdleBudget?.();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        fail(new Error(`upstream response exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(buffer);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    stream.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
  });
}
