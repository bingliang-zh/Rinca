import { Request } from 'express';
import * as crypto from 'node:crypto';
import { getServiceConfig } from './serviceConfig';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import type { SpeechSynthesisResult } from './ttsTypes';

const MAX_INPUT_CHARS = 5000;
const MAX_VOICE_CHARS = 120;
const MAX_LOCALE_CHARS = 40;
const MAX_STYLE_CHARS = 40;

const OUTPUT_FORMATS = {
  mp3: {
    azure: 'audio-24khz-48kbitrate-mono-mp3',
    contentType: 'audio/mpeg',
    extension: 'mp3',
  },
  wav: {
    azure: 'riff-24khz-16bit-mono-pcm',
    contentType: 'audio/wav',
    extension: 'wav',
  },
  pcm: {
    azure: 'raw-24khz-16bit-mono-pcm',
    contentType: 'audio/pcm',
    extension: 'pcm',
  },
} as const;

export type AzureSpeechOutputFormat = keyof typeof OUTPUT_FORMATS;

export type AzureSpeechResult = SpeechSynthesisResult;

export interface AzureSpeechSdkResult {
  audio: Buffer;
  boundaries: Array<{
    text: string;
    textOffset: number;
    wordLength: number;
    audioOffsetTicks: number;
    durationTicks: number;
  }>;
}

export type AzureSpeechBoundarySynthesizer = (input: {
  region: string;
  key: string;
  voice: string;
  format: AzureSpeechOutputFormat;
  ssml: string;
}) => Promise<AzureSpeechSdkResult>;

const synthesizeAzureSpeechWithBoundaries: AzureSpeechBoundarySynthesizer = async (input) => {
  const sdk = await import('./azureSpeechSdk');
  return sdk.synthesizeAzureSpeechWithBoundaries(input);
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonError(status: number, code: string, message: string, requestId: string, model: string, startedAt: number): AzureSpeechResult {
  return {
    requestId,
    model,
    status,
    error: message,
    durationMs: Date.now() - startedAt,
    metadata: { code },
    body: Buffer.from(JSON.stringify({ error: code, message })),
    contentType: 'application/json; charset=utf-8',
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function localeIsValid(value: string): boolean {
  return /^[a-z]{2,3}-[A-Z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(value);
}

function configuredCredentials(): { region: string; key: string } {
  const config = getServiceConfig();
  if (!config.azureSpeechRegion || !config.azureSpeechKey) {
    throw new Error('Azure AI Speech is not configured. Ask an administrator to set its region and key in Extra settings.');
  }
  return { region: config.azureSpeechRegion, key: config.azureSpeechKey };
}

async function fetcherWithTimeout(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  if (fetcher === fetch) return fetchWithUpstreamTimeout(url, init);
  return fetcher(url, { ...init, signal: init.signal ?? AbortSignal.timeout(120_000) });
}

export function buildAzureSpeechSsml(input: {
  text: string;
  voice: string;
  locale: string;
  style?: string;
  speed: number;
  pitch: number;
  volume: number;
}): string {
  const prosodyAttributes: string[] = [];
  if (input.speed !== 1) prosodyAttributes.push(`rate="${Math.round((input.speed - 1) * 100)}%"`);
  if (input.pitch !== 0) prosodyAttributes.push(`pitch="${input.pitch > 0 ? '+' : ''}${input.pitch}%"`);
  if (input.volume !== 0) prosodyAttributes.push(`volume="${input.volume > 0 ? '+' : ''}${input.volume}%"`);
  const escapedText = escapeXml(input.text);
  let content = prosodyAttributes.length > 0
    ? `<prosody ${prosodyAttributes.join(' ')}>${escapedText}</prosody>`
    : escapedText;
  if (input.style) content = `<mstts:express-as style="${escapeXml(input.style)}">${content}</mstts:express-as>`;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${escapeXml(input.locale)}"><voice name="${escapeXml(input.voice)}">${content}</voice></speak>`;
}

export async function proxyAzureSpeechRequest(
  req: Request,
  fetcher: typeof fetch = fetch,
  boundarySynthesizer: AzureSpeechBoundarySynthesizer = synthesizeAzureSpeechWithBoundaries,
): Promise<AzureSpeechResult> {
  const startedAt = Date.now();
  const requestId = req.requestId ?? crypto.randomUUID();
  const body = isRecord(req.body) ? req.body : {};
  const voiceValue = typeof body.voice === 'string' ? body.voice.trim() : '';
  const model = voiceValue ? `azure-speech/${voiceValue.slice(0, MAX_VOICE_CHARS)}` : 'azure-speech';

  if (!isRecord(req.body)) return jsonError(400, 'azure_speech_invalid_request', 'Request body must be a JSON object.', requestId, model, startedAt);
  if (body.include_word_boundaries !== undefined && typeof body.include_word_boundaries !== 'boolean') {
    return jsonError(400, 'azure_speech_invalid_request', 'include_word_boundaries must be a boolean.', requestId, model, startedAt);
  }
  const { region, key } = (() => {
    try { return configuredCredentials(); }
    catch { return null; }
  })() ?? { region: '', key: '' };
  if (!region || !key) {
    return jsonError(
      503,
      'azure_speech_not_configured',
      'Azure AI Speech is not configured. Ask an administrator to set its region and key in Extra settings.',
      requestId,
      model,
      startedAt,
    );
  }

  const text = body.input;
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_INPUT_CHARS) {
    return jsonError(400, 'azure_speech_invalid_request', `input must contain 1–${MAX_INPUT_CHARS} characters.`, requestId, model, startedAt);
  }
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) {
    return jsonError(400, 'azure_speech_invalid_request', 'input contains characters that are not valid in SSML.', requestId, model, startedAt);
  }
  if (!voiceValue || voiceValue.length > MAX_VOICE_CHARS || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(voiceValue)) {
    return jsonError(400, 'azure_speech_invalid_request', 'voice must be a valid Azure AI Speech short name.', requestId, model, startedAt);
  }
  const locale = typeof body.locale === 'string' ? body.locale.trim() : '';
  if (!localeIsValid(locale) || locale.length > MAX_LOCALE_CHARS) {
    return jsonError(400, 'azure_speech_invalid_request', 'locale must be a valid BCP-47 locale such as zh-CN.', requestId, model, startedAt);
  }
  const style = body.style === undefined ? '' : body.style;
  if (typeof style !== 'string' || style.length > MAX_STYLE_CHARS || (style && !/^[A-Za-z0-9_-]+$/.test(style))) {
    return jsonError(400, 'azure_speech_invalid_request', `style must be at most ${MAX_STYLE_CHARS} letters, numbers, underscores, or hyphens.`, requestId, model, startedAt);
  }
  const speed = body.speed === undefined ? 1 : body.speed;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.5 || speed > 2) {
    return jsonError(400, 'azure_speech_invalid_request', 'speed must be a number between 0.5 and 2.', requestId, model, startedAt);
  }
  const pitch = body.pitch === undefined ? 0 : body.pitch;
  if (typeof pitch !== 'number' || !Number.isInteger(pitch) || pitch < -50 || pitch > 50) {
    return jsonError(400, 'azure_speech_invalid_request', 'pitch must be an integer between -50 and 50.', requestId, model, startedAt);
  }
  const volume = body.volume === undefined ? 0 : body.volume;
  if (typeof volume !== 'number' || !Number.isInteger(volume) || volume < -50 || volume > 50) {
    return jsonError(400, 'azure_speech_invalid_request', 'volume must be an integer between -50 and 50.', requestId, model, startedAt);
  }
  const formatName = body.output_format === undefined ? 'mp3' : body.output_format;
  if (typeof formatName !== 'string' || !Object.hasOwn(OUTPUT_FORMATS, formatName)) {
    return jsonError(400, 'azure_speech_invalid_request', `output_format must be one of: ${Object.keys(OUTPUT_FORMATS).join(', ')}.`, requestId, model, startedAt);
  }
  const format = OUTPUT_FORMATS[formatName as AzureSpeechOutputFormat];
  const metadata = {
    voice: voiceValue,
    locale,
    ...(style ? { style } : {}),
    speed,
    pitch,
    volume,
    output_format: formatName,
  };

  try {
    if (body.include_word_boundaries === true) {
      const synthesized = await boundarySynthesizer({
        region,
        key,
        voice: voiceValue,
        format: formatName as AzureSpeechOutputFormat,
        ssml: buildAzureSpeechSsml({
          text,
          voice: voiceValue,
          locale,
          style,
          speed,
          pitch,
          volume,
        }),
      });
      return {
        requestId,
        model,
        status: 200,
        error: null,
        durationMs: Date.now() - startedAt,
        metadata,
        body: synthesized.audio,
        contentType: format.contentType,
        wordBoundaries: synthesized.boundaries.map((boundary) => ({
          text: boundary.text,
          text_offset: boundary.textOffset,
          word_length: boundary.wordLength,
          audio_offset_ms: boundary.audioOffsetTicks / 10_000,
          duration_ms: boundary.durationTicks / 10_000,
        })),
      };
    }

    const response = await fetcherWithTimeout(fetcher, `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': format.azure,
        'User-Agent': 'ai-proxy-hub',
        Accept: 'audio/*, application/json',
      },
      body: buildAzureSpeechSsml({
        text,
        voice: voiceValue,
        locale,
        style,
        speed,
        pitch,
        volume,
      }),
    });
    const responseBody = await readUpstreamFetchBody(response, 64 * 1024 * 1024);
    if (!response.ok) {
      return {
        requestId,
        model,
        status: response.status,
        // Store only the status. Azure can echo request data in error content.
        error: `Azure AI Speech request failed (upstream status ${response.status})`,
        durationMs: Date.now() - startedAt,
        metadata,
        body: Buffer.from(JSON.stringify({
          error: 'Azure AI Speech request failed',
          message: `Azure AI Speech returned HTTP ${response.status}.`,
        })),
        contentType: 'application/json; charset=utf-8',
      };
    }
    return {
      requestId,
      model,
      status: response.status,
      error: null,
      durationMs: Date.now() - startedAt,
      metadata,
      body: responseBody,
      contentType: response.headers.get('content-type') ?? format.contentType,
    };
  } catch (error) {
    const audioTooLarge = error instanceof Error && /upstream response exceeded \d+ bytes/.test(error.message);
    if (audioTooLarge) {
      return jsonError(
        413,
        'tts_history_audio_too_large',
        'TTS history audio exceeds the per-entry limit.',
        requestId,
        model,
        startedAt,
      );
    }
    return {
      requestId,
      model,
      status: 502,
      error: 'Azure AI Speech request failed (network or upstream error)',
      durationMs: Date.now() - startedAt,
      metadata,
      body: Buffer.from(JSON.stringify({
        error: 'Azure AI Speech request failed',
        message: 'The configured Azure AI Speech service could not complete the request.',
      })),
      contentType: 'application/json; charset=utf-8',
    };
  }
}
