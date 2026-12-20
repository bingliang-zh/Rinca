import { describe, expect, it, vi } from 'vitest';
import * as preflightMedia from '../src/preflightMedia';
import {
  runAzureE2e,
} from '../src/preflightMedia';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pngBase64(): string {
  const bytes = Buffer.alloc(96);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return bytes.toString('base64');
}

describe('Azure preflight E2E', () => {
  it('calls the authenticated Hub image route and validates a decoded artifact', async () => {
    const fetchImpl = vi.fn(async () => json({ data: [{ b64_json: pngBase64() }] })) as unknown as typeof fetch;
    const starts: string[] = [];
    const rows = await runAzureE2e('http://127.0.0.1:4000', 'probe-key', 'gpt-image-1.5', {
      onStart: (stage) => starts.push(stage),
    }, { fetchImpl });

    expect(starts).toEqual(['generate', 'artifact']);
    expect(rows.map((row) => [row.stage, row.status])).toEqual([
      ['generate', 'pass'],
      ['artifact', 'pass'],
    ]);
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:4000/api/image/gen', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: 'Bearer probe-key' }),
    }));
    const request = vi.mocked(fetchImpl).mock.calls[0]?.[1];
    expect(Object.fromEntries((request?.body as FormData).entries())).toEqual(expect.objectContaining({ n: '1', quality: 'low', output_format: 'png' }));
  });

  it('skips artifact validation when generation fails', async () => {
    const fetchImpl = vi.fn(async () => json({ message: 'deployment offline' }, 503)) as unknown as typeof fetch;
    const rows = await runAzureE2e('http://127.0.0.1:4000', 'probe-key', 'image-model', {}, { fetchImpl });

    expect(rows.map((row) => row.status)).toEqual(['fail', 'skipped']);
    expect(rows[1]?.reason).toContain('generation failed');
  });
});

describe('ComfyUI preflight boundary', () => {
  it('does not expose a Hub-owned workflow runner', () => {
    expect((preflightMedia as Record<string, unknown>).runComfyUIE2e).toBeUndefined();
  });
});
