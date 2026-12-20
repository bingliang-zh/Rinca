import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureUpstreamRequest,
  readUpstreamBody,
  readUpstreamFetchBody,
  upstreamFirstByteTimeoutMs,
  upstreamMaxResponseBytes,
  upstreamTimeoutMs,
} from '../src/upstream';

afterEach(() => {
  delete process.env.UPSTREAM_TIMEOUT_MS;
  delete process.env.UPSTREAM_MAX_RESPONSE_BYTES;
  delete process.env.UPSTREAM_FIRST_BYTE_TIMEOUT_MS;
});

function incoming(chunks: Buffer[], contentLength?: number): any {
  const stream = Readable.from(chunks) as any;
  stream.headers = contentLength === undefined ? {} : { 'content-length': String(contentLength) };
  return stream;
}

describe('upstream request safety limits', () => {
  it('uses fixed limits even when legacy tuning variables are set', () => {
    process.env.UPSTREAM_TIMEOUT_MS = '999999999';
    process.env.UPSTREAM_MAX_RESPONSE_BYTES = '999999999';
    process.env.UPSTREAM_FIRST_BYTE_TIMEOUT_MS = '1000';
    expect(upstreamTimeoutMs()).toBe(120_000);
    expect(upstreamMaxResponseBytes()).toBe(64 * 1024 * 1024);
    expect(upstreamFirstByteTimeoutMs()).toBe(900_000);
    const request = { setTimeout: vi.fn() } as any;
    configureUpstreamRequest(request);
    expect(request.setTimeout).toHaveBeenCalledWith(120_000, expect.any(Function));
  });

  it('buffers normal responses and rejects oversized responses', async () => {
    await expect(readUpstreamBody(incoming([Buffer.from('ok')]), 16)).resolves.toEqual(Buffer.from('ok'));
    await expect(readUpstreamBody(incoming([Buffer.from('too-large')]), 4)).rejects.toThrow(/exceeded 4 bytes/);
  });

  it('enforces the fetch response limit while reading chunks', async () => {
    await expect(readUpstreamFetchBody(new Response('ok'), 16)).resolves.toEqual(Buffer.from('ok'));
    await expect(readUpstreamFetchBody(new Response('too-large'), 4)).rejects.toThrow(/exceeded 4 bytes/);
  });

  it('defaults the first-byte budget above the legacy single idle wall', () => {
    // 2026-08-27 incident: 120s single wall vs 15min prefill on dsv4f.
    expect(upstreamFirstByteTimeoutMs()).toBe(15 * 60 * 1000);
  });

});
