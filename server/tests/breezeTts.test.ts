import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { proxyBreezeTtsRequest } from '../src/breezeTts';
function request(fields: Record<string, string> = { text: 'Hello.', instruction: 'Warm narrator.', cfg_scale: '4', seed: '42' }) {
  const boundary = 'breeze-test-boundary';
  const rawBody = Buffer.from(Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`);
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, rawBody, requestId: 'test' } as unknown as Request;
}
let dataDir = '';
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'breeze-native-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dataDir);
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});
describe('Breeze native gateway', () => {
  it('forwards unchanged bytes to the live Admin origin and keeps text out of diagnostics', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://legacy:7860');
    (await import('../src/serviceConfig')).saveServiceConfig({ breezeTtsBaseUrl: 'http://admin-origin:17860' });
    const req = request();
    const fetcher = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 0, 2, 0]), { headers: { 'content-type': 'audio/pcm' } }));
    const result = await proxyBreezeTtsRequest(req, fetcher);
    expect(fetcher.mock.calls[0][0]).toBe('http://admin-origin:17860/v1/audio/speech');
    expect(fetcher.mock.calls[0][1].body).toEqual((req as any).rawBody);
    expect(result.metadata).toEqual({ voice: 'S0', output_format: 'pcm', cfg_scale: 4, seed: 42 });
    expect(JSON.stringify(result.metadata)).not.toContain('Warm narrator');
    expect(req.body).toEqual({ text: 'Hello.', instruction: 'Warm narrator.', cfg_scale: 4, seed: 42 });
  });
  it.each([{ text: '' }, { text: 'Hi', speed: '1' }, { text: 'Hi', cfg_scale: 'NaN' }, { text: 'Hi', seed: '1.5' }])('rejects invalid or foreign fields %j', async (fields) => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://private:7860');
    const fetcher = vi.fn();
    expect((await proxyBreezeTtsRequest(request(fields as Record<string, string>), fetcher)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('fails closed without configuration', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', '');
    expect((await proxyBreezeTtsRequest(request(), vi.fn())).status).toBe(503);
  });
  it('does not fall back to the environment after Admin disables Breeze', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://legacy:7860');
    (await import('../src/serviceConfig')).saveServiceConfig({ breezeTtsBaseUrl: '' });
    const fetcher = vi.fn();
    expect((await proxyBreezeTtsRequest(request(), fetcher)).status).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('preserves the native omitted-field defaults', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://private:7860');
    const req = request({ text: 'Hello.' });
    const fetcher = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 0]), { headers: { 'content-type': 'audio/pcm' } }));
    const result = await proxyBreezeTtsRequest(req, fetcher);
    expect(result.status).toBe(200);
    expect(result.metadata).toEqual({ voice: 'S0', output_format: 'pcm', cfg_scale: 1, seed: 42 });
    expect(req.body).toEqual({ text: 'Hello.', instruction: '', cfg_scale: 1, seed: 42 });
  });
  it('normalizes cfg_scale to 1 for a plain request before forwarding upstream', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://private:7860');
    const req = request({ text: 'Hello.', instruction: '   ', cfg_scale: '4', seed: '7' });
    const fetcher = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 0]), { headers: { 'content-type': 'audio/pcm' } }));
    const result = await proxyBreezeTtsRequest(req, fetcher);
    expect(result.status).toBe(200);
    expect(result.metadata).toEqual({ voice: 'S0', output_format: 'pcm', cfg_scale: 1, seed: 7 });
    const forwarded = Buffer.isBuffer(fetcher.mock.calls[0][1].body) ? fetcher.mock.calls[0][1].body.toString('utf8') : '';
    expect(forwarded).toContain('name="cfg_scale"\r\n\r\n1\r\n');
    expect(forwarded).not.toContain('\r\n4\r\n');
  });
  it.each([
    ['duplicate', '--breeze-test-boundary\r\nContent-Disposition: form-data; name="text"\r\n\r\nHello.\r\n--breeze-test-boundary\r\nContent-Disposition: form-data; name="text"\r\n\r\nAgain.\r\n--breeze-test-boundary--\r\n'],
    ['file', '--breeze-test-boundary\r\nContent-Disposition: form-data; name="text"; filename="text.txt"\r\nContent-Type: text/plain\r\n\r\nHello.\r\n--breeze-test-boundary--\r\n'],
    ['malformed', '--breeze-test-boundary\r\nContent-Disposition: form-data; name="text"\r\n\r\nHello.'],
  ])('rejects %s multipart before contacting the service', async (_name, payload) => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://private:7860');
    const req = request() as Request & { rawBody: Buffer };
    req.rawBody = Buffer.from(payload);
    const fetcher = vi.fn();
    expect((await proxyBreezeTtsRequest(req, fetcher)).status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('sanitizes service failures that may echo prompt data', async () => {
    vi.stubEnv('BREEZE_TTS_BASE_URL', 'http://private:7860');
    const result = await proxyBreezeTtsRequest(request(), vi.fn().mockResolvedValue(new Response('Warm narrator.', { status: 409 })));
    expect(result.status).toBe(409);
    expect(result.body.toString()).not.toContain('Warm narrator.');
  });
});
