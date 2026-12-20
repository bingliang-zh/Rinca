import { Request } from 'express';
import * as crypto from 'node:crypto';
import { getDefaultTTSModel, getTTSModels } from './config';
import { getServiceConfig } from './serviceConfig';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import { ttsModelCapabilities } from './ttsCatalog';
import type { SpeechSynthesisResult } from './ttsTypes';

const RESPONSE_FORMATS = new Set(['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm']);
const MAX_INPUT_CHARS = 4096;
const MAX_INSTRUCTIONS_CHARS = 1500;
const MAX_VOICE_CHARS = 100;

export type SpeechProxyResult = SpeechSynthesisResult;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonError(status: number, code: string, message: string, requestId: string, model: string, startedAt: number): SpeechProxyResult {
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

function upstreamErrorMessage(body: Buffer): string {
  const text = body.toString('utf8').trim();
  if (!text) return 'Azure OpenAI / Foundry returned an empty error response.';
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const error = parsed?.error;
    const message = typeof error === 'string'
      ? error
      : (error && typeof error.message === 'string' ? error.message : parsed?.message);
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 1000);
  } catch {
    // Some gateways return a short plain-text error instead of JSON.
  }
  return text.slice(0, 1000);
}

export async function proxySpeechRequest(req: Request): Promise<SpeechProxyResult> {
  const startedAt = Date.now();
  const requestId = req.requestId ?? crypto.randomUUID();
  const input = isRecord(req.body) ? req.body : {};
  const requestedModel = typeof input.model === 'string' && input.model.trim()
    ? input.model.trim()
    : getDefaultTTSModel();
  const config = getServiceConfig();

  if (!config.foundryImageEndpoint || !config.foundryImageKey) {
    return jsonError(
      503,
      'foundry_not_configured',
      'Azure OpenAI / Foundry is not configured. Ask an administrator to set the shared endpoint and API key in Extra settings.',
      requestId,
      requestedModel,
      startedAt,
    );
  }
  if (!isRecord(req.body)) {
    return jsonError(400, 'tts_invalid_request', 'Request body must be a JSON object.', requestId, requestedModel, startedAt);
  }

  if (!getTTSModels().includes(requestedModel)) {
    return jsonError(
      400,
      'tts_model_not_configured',
      `Model "${requestedModel}" is not in the configured TTS catalog.`,
      requestId,
      requestedModel,
      startedAt,
    );
  }

  const text = input.input;
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_INPUT_CHARS) {
    return jsonError(
      400,
      'tts_invalid_request',
      `input must contain 1–${MAX_INPUT_CHARS} characters.`,
      requestId,
      requestedModel,
      startedAt,
    );
  }

  const voice = input.voice === undefined ? 'alloy' : input.voice;
  if (typeof voice !== 'string' || !voice.trim() || voice.trim().length > MAX_VOICE_CHARS) {
    return jsonError(400, 'tts_invalid_request', `voice must contain 1–${MAX_VOICE_CHARS} characters.`, requestId, requestedModel, startedAt);
  }

  const instructions = input.instructions === undefined ? undefined : input.instructions;
  if (instructions !== undefined
    && (typeof instructions !== 'string' || instructions.length > MAX_INSTRUCTIONS_CHARS)) {
    return jsonError(
      400,
      'tts_invalid_request',
      `instructions must be a string of at most ${MAX_INSTRUCTIONS_CHARS} characters.`,
      requestId,
      requestedModel,
      startedAt,
    );
  }

  const speed = input.speed === undefined ? 1 : input.speed;
  if (typeof instructions === 'string' && instructions.length > 0
    && !ttsModelCapabilities(requestedModel, config.ttsModelFamilies).instructions) {
    return jsonError(400, 'tts_instructions_unsupported', 'This TTS deployment does not declare instruction support.', requestId, requestedModel, startedAt);
  }
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4) {
    return jsonError(400, 'tts_invalid_request', 'speed must be a number between 0.25 and 4.', requestId, requestedModel, startedAt);
  }

  const responseFormat = input.response_format === undefined ? 'mp3' : input.response_format;
  if (typeof responseFormat !== 'string' || !RESPONSE_FORMATS.has(responseFormat)) {
    return jsonError(
      400,
      'tts_invalid_request',
      `response_format must be one of: ${[...RESPONSE_FORMATS].join(', ')}.`,
      requestId,
      requestedModel,
      startedAt,
    );
  }

  // Only safe, bounded options are logged. The speech text is deliberately
  // excluded from both request metadata and error responses.
  const metadata: Record<string, unknown> = {
    voice: voice.trim(),
    speed,
    response_format: responseFormat,
  };
  const payload = {
    model: requestedModel,
    input: text,
    voice: voice.trim(),
    ...(typeof instructions === 'string' && instructions.length > 0 ? { instructions } : {}),
    speed,
    response_format: responseFormat,
  };

  try {
    const endpoint = config.foundryImageEndpoint.replace(/\/+$/, '');
    const response = await fetchWithUpstreamTimeout(`${endpoint}/audio/speech`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.foundryImageKey}`,
        'Content-Type': 'application/json',
        Accept: 'audio/*, application/json',
      },
      body: JSON.stringify(payload),
    });
    const body = await readUpstreamFetchBody(response);
    if (!response.ok) {
      const message = upstreamErrorMessage(body);
      return {
        requestId,
        model: requestedModel,
        status: response.status,
        // Do not persist upstream error text: gateways can echo request
        // details, and speech input is private content.
        error: `Foundry speech request failed (upstream status ${response.status})`,
        durationMs: Date.now() - startedAt,
        metadata,
        body: Buffer.from(JSON.stringify({ error: 'Azure OpenAI / Foundry speech request failed', message })),
        contentType: 'application/json; charset=utf-8',
      };
    }
    return {
      requestId,
      model: requestedModel,
      status: response.status,
      error: null,
      durationMs: Date.now() - startedAt,
      metadata,
      body,
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    };
  } catch (error) {
    const audioTooLarge = error instanceof Error && /upstream response exceeded \d+ bytes/.test(error.message);
    if (audioTooLarge) {
      return {
        requestId,
        model: requestedModel,
        status: 413,
        error: 'TTS history audio exceeds the per-entry limit.',
        durationMs: Date.now() - startedAt,
        metadata,
        body: Buffer.from(JSON.stringify({
          error: 'tts_history_audio_too_large',
          message: 'TTS history audio exceeds the per-entry limit.',
        })),
        contentType: 'application/json; charset=utf-8',
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      requestId,
      model: requestedModel,
      status: 502,
      error: `Azure OpenAI / Foundry speech request failed: ${message}`,
      durationMs: Date.now() - startedAt,
      metadata,
      body: Buffer.from(JSON.stringify({
        error: 'Azure OpenAI / Foundry speech request failed',
        message: 'The configured Azure OpenAI / Foundry endpoint could not complete the speech request.',
      })),
      contentType: 'application/json; charset=utf-8',
    };
  }
}
