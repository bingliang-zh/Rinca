import { paths } from './paths';
import type { Request } from 'express';
import * as crypto from 'node:crypto';
import Busboy from 'busboy';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import type { SpeechSynthesisResult } from './ttsTypes';
import { isBreezeTtsConfigured, resolveBreezeTtsTarget } from './engineMedia';

export const BREEZE_MODEL = 'BreezeBlue/Breeze-TTS-2';
export const BREEZE_SPEECH_PATH = paths.api.tts.breeze;

export function breezeTtsEnabled(): boolean {
  return isBreezeTtsConfigured();
}

async function parseFields(req: Request, raw: Buffer): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const fields: Record<string, string> = Object.create(null);
    let invalid = false;
    const parser = Busboy({ headers: req.headers, limits: { fields: 4, fieldSize: 16_384, files: 0, parts: 5 } });
    parser.on('field', (name, value, info) => {
      if (info.nameTruncated || info.valueTruncated || Object.hasOwn(fields, name)
        || !['text', 'instruction', 'cfg_scale', 'seed'].includes(name)) invalid = true;
      fields[name] = value;
    });
    for (const event of ['fieldsLimit', 'filesLimit', 'partsLimit']) parser.on(event, () => { invalid = true; });
    parser.on('file', (_name, stream) => { invalid = true; stream.resume(); });
    parser.on('error', reject);
    parser.on('close', () => invalid ? reject(new Error('Invalid multipart fields.')) : resolve(fields));
    parser.end(raw);
  });
}

export async function proxyBreezeTtsRequest(req: Request, fetcher: typeof fetch = fetch): Promise<SpeechSynthesisResult> {
  const startedAt = Date.now();
  const requestId = req.requestId ?? crypto.randomUUID();
  const fail = (status: number, message: string): SpeechSynthesisResult => ({
    requestId, model: BREEZE_MODEL, status, error: message, durationMs: Date.now() - startedAt,
    metadata: {}, body: Buffer.from(JSON.stringify({ error: 'breeze_tts_error', message })),
    contentType: 'application/json; charset=utf-8',
  });
  const target = resolveBreezeTtsTarget();
  if (!target) {
    return fail(503, isBreezeTtsConfigured() ? 'Breeze TTS Engine service is unavailable.' : 'Breeze TTS is not configured.');
  }
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!Buffer.isBuffer(raw) || raw.length > 32_768) return fail(400, 'Expected a bounded native Breeze multipart request.');
  let fields: Record<string, string>;
  try { fields = await parseFields(req, raw); }
  catch { return fail(400, 'Invalid native Breeze multipart fields.'); }
  if (!fields.text?.trim() || fields.text.length > 4096 || (fields.instruction?.length ?? 0) > 1500) {
    return fail(400, 'text must contain 1–4096 characters; instruction must not exceed 1500 characters.');
  }
  const cfg = fields.cfg_scale === undefined ? 1 : Number(fields.cfg_scale);
  const seed = fields.seed === undefined ? 42 : Number(fields.seed);
  if (!Number.isFinite(cfg) || cfg <= 0 || cfg > 10 || !Number.isInteger(seed) || seed < 0 || seed > 2147483647
    || fields.cfg_scale?.trim() === '' || fields.seed?.trim() === '') return fail(400, 'Invalid Breeze CFG scale or seed.');
  // The upstream tts_plain template rejects any cfg_scale != 1 without an
  // instruction, so plain requests normalize to the only supported value.
  const effectiveCfg = fields.instruction?.trim() ? cfg : 1;
  let forwardBody: Buffer = raw;
  let forwardContentType = req.headers['content-type']!;
  if (effectiveCfg !== cfg) {
    // The upstream re-parses the multipart body, so the normalized CFG scale
    // must replace the requested one in the forwarded request too.
    const boundary = `breeze-cfg-${crypto.randomUUID()}`;
    forwardBody = Buffer.from(Object.entries({ text: fields.text, instruction: fields.instruction ?? '', cfg_scale: String(effectiveCfg), seed: String(seed) })
      .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`);
    forwardContentType = `multipart/form-data; boundary=${boundary}`;
  }
  // Keep native request text only for the authorized, atomic history writer.
  req.body = { text: fields.text, instruction: fields.instruction ?? '', cfg_scale: effectiveCfg, seed };
  const metadata = { voice: 'S0', output_format: 'pcm', cfg_scale: effectiveCfg, seed };
  try {
    const init: RequestInit = {
      method: 'POST',
      headers: { ...target.headers, 'Content-Type': forwardContentType },
      body: forwardBody as unknown as BodyInit,
    };
    const url = `${target.baseUrl}/v1/audio/speech`;
    const response = fetcher === fetch
      ? await fetchWithUpstreamTimeout(url, init)
      : await fetcher(url, { ...init, signal: AbortSignal.timeout(120_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return fail(response.status, `Breeze TTS returned HTTP ${response.status}.`);
    }
    if (response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'audio/pcm') {
      await response.body?.cancel();
      return fail(502, 'Breeze TTS returned an invalid audio format.');
    }
    const body = await readUpstreamFetchBody(response, 64 * 1024 * 1024);
    if (!body.length || body.length % 2) return fail(502, 'Breeze TTS returned empty or invalid PCM audio.');
    return { requestId, model: BREEZE_MODEL, status: 200, error: null, durationMs: Date.now() - startedAt, metadata, body, contentType: 'audio/pcm' };
  } catch (error) {
    if (error instanceof Error && /upstream response exceeded \d+ bytes/.test(error.message)) return fail(413, 'TTS history audio exceeds the per-entry limit.');
    return fail(502, 'The configured Breeze TTS service could not complete the request.');
  }
}
