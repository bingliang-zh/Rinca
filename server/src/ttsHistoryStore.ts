import * as crypto from 'node:crypto';
import { getDb } from './db';

export const MAX_FOUNDRY_TTS_HISTORY_INPUT_CHARS = 4_096;
export const MAX_AZURE_TTS_HISTORY_INPUT_CHARS = 5_000;
export const MAX_TTS_HISTORY_AUDIO_BYTES = 64 * 1024 * 1024;
export const MAX_TTS_HISTORY_ENTRIES = 500;
export const MAX_TTS_HISTORY_TOTAL_BYTES = 512 * 1024 * 1024;

export type TtsHistoryEngine = 'foundry' | 'azure-speech' | 'breeze';
export type TtsOutputFormat = 'mp3' | 'wav' | 'opus' | 'aac' | 'flac' | 'pcm';

export interface TtsHistoryMetadata {
  id: string;
  createdAt: number;
  engine: TtsHistoryEngine;
  model: string;
  input: string;
  voice: string;
  outputFormat: TtsOutputFormat;
  contentType: string;
  audioBytes: number;
  parameters: Record<string, string | number>;
}

export interface NewTtsHistoryEntry {
  engine: TtsHistoryEngine;
  model: string;
  input: unknown;
  voice: unknown;
  outputFormat: unknown;
  contentType: unknown;
  parameters: unknown;
  audio: Buffer;
}

export class TtsHistoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TtsHistoryValidationError';
  }
}

export class TtsHistoryAudioTooLargeError extends Error {
  constructor() {
    super('TTS history audio exceeds the per-entry limit.');
    this.name = 'TtsHistoryAudioTooLargeError';
  }
}

export class TtsHistoryQuotaError extends Error {
  constructor() {
    super('TTS history quota exceeded.');
    this.name = 'TtsHistoryQuotaError';
  }
}

const ALLOWED_FORMATS: Record<TtsHistoryEngine, ReadonlySet<string>> = {
  breeze: new Set(['pcm']),
  foundry: new Set(['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm']),
  'azure-speech': new Set(['mp3', 'wav', 'pcm']),
};

const CANONICAL_MIME: Record<TtsOutputFormat, string> = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  opus: 'audio/opus',
  aac: 'audio/aac',
  flac: 'audio/flac',
  pcm: 'audio/pcm',
};

const FORMAT_MIMES: Record<TtsOutputFormat, ReadonlySet<string>> = {
  mp3: new Set(['audio/mpeg']),
  wav: new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave']),
  opus: new Set(['audio/opus', 'audio/ogg']),
  aac: new Set(['audio/aac', 'audio/aacp']),
  flac: new Set(['audio/flac', 'audio/x-flac']),
  pcm: new Set(['audio/pcm', 'audio/l16']),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function normalizeParameters(engine: TtsHistoryEngine, format: TtsOutputFormat, raw: unknown): Record<string, string | number> {
  if (!isRecord(raw)) throw new TtsHistoryValidationError('Invalid synthesis parameters.');

  const params: Record<string, string | number> = {};

  if (engine === 'breeze') {
    if (typeof raw.instruction !== 'string' || raw.instruction.length > 1500
      || typeof raw.cfg_scale !== 'number' || !Number.isFinite(raw.cfg_scale) || raw.cfg_scale <= 0 || raw.cfg_scale > 10
      || typeof raw.seed !== 'number' || !Number.isInteger(raw.seed) || raw.seed < 0 || raw.seed > 2147483647) {
      throw new TtsHistoryValidationError('Invalid Breeze synthesis parameters.');
    }
    return { instruction: raw.instruction, cfg_scale: raw.cfg_scale, seed: raw.seed };
  }

  const speed = raw.speed === undefined ? 1 : raw.speed;
  const minSpeed = engine === 'foundry' ? 0.25 : 0.5;
  const maxSpeed = engine === 'foundry' ? 4 : 2;
  if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < minSpeed || speed > maxSpeed) {
    throw new TtsHistoryValidationError('Invalid synthesis speed.');
  }
  params.speed = speed;

  if (engine === 'foundry') {
    if (raw.instructions !== undefined) {
      if (typeof raw.instructions !== 'string' || raw.instructions.length > 1_500) {
        throw new TtsHistoryValidationError('Invalid synthesis instructions.');
      }
      if (raw.instructions.length > 0) params.instructions = raw.instructions;
    }
    return params;
  }

  const locale = boundedString(raw.locale, 40);
  if (!locale || !/^[a-z]{2,3}-[A-Z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(locale)) {
    throw new TtsHistoryValidationError('Invalid Azure AI Speech locale.');
  }
  params.locale = locale;

  if (raw.style !== undefined && raw.style !== '') {
    const style = boundedString(raw.style, 40);
    if (!style || !/^[A-Za-z0-9_-]+$/.test(style)) throw new TtsHistoryValidationError('Invalid Azure AI Speech style.');
    params.style = style;
  }
  for (const field of ['pitch', 'volume'] as const) {
    const value = raw[field] === undefined ? 0 : raw[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < -50 || value > 50) {
      throw new TtsHistoryValidationError(`Invalid Azure AI Speech ${field}.`);
    }
    params[field] = value;
  }
  if (!ALLOWED_FORMATS[engine].has(format)) throw new TtsHistoryValidationError('Invalid Azure AI Speech output format.');
  return params;
}

function normalizeContentType(value: unknown, format: TtsOutputFormat): string {
  if (typeof value !== 'string' || value.length > 128) {
    throw new TtsHistoryValidationError('Invalid TTS audio MIME type.');
  }
  const mime = value.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'application/octet-stream') return CANONICAL_MIME[format];
  if (!FORMAT_MIMES[format].has(mime)) {
    throw new TtsHistoryValidationError('TTS audio MIME type does not match the selected output format.');
  }
  return mime;
}

function normalizeNewEntry(raw: NewTtsHistoryEntry): Omit<TtsHistoryMetadata, 'id' | 'createdAt' | 'audioBytes'> & { audio: Buffer } {
  if (!ALLOWED_FORMATS[raw.engine]) throw new TtsHistoryValidationError('Invalid TTS engine.');
  const inputLimit = raw.engine !== 'azure-speech'
    ? MAX_FOUNDRY_TTS_HISTORY_INPUT_CHARS
    : MAX_AZURE_TTS_HISTORY_INPUT_CHARS;
  const input = boundedString(raw.input, inputLimit);
  if (!input || !input.trim()) throw new TtsHistoryValidationError('Invalid TTS input text.');
  const model = boundedString(raw.model, 200);
  if (!model) throw new TtsHistoryValidationError('Invalid TTS model.');
  const outputFormat = typeof raw.outputFormat === 'string' && ALLOWED_FORMATS[raw.engine].has(raw.outputFormat)
    ? raw.outputFormat as TtsOutputFormat
    : null;
  if (!outputFormat) throw new TtsHistoryValidationError('Invalid TTS output format.');
  const voice = boundedString(raw.voice, raw.engine === 'foundry' ? 100 : 120);
  if (!voice) throw new TtsHistoryValidationError('Invalid synthesis voice.');
  if (!Buffer.isBuffer(raw.audio) || raw.audio.length === 0) {
    throw new TtsHistoryValidationError('TTS audio response is empty or invalid.');
  }
  if (raw.audio.length > MAX_TTS_HISTORY_AUDIO_BYTES) throw new TtsHistoryAudioTooLargeError();

  const parameters = normalizeParameters(raw.engine, outputFormat, raw.parameters);

  return {
    engine: raw.engine,
    model,
    input,
    voice,
    outputFormat,
    contentType: normalizeContentType(raw.contentType, outputFormat),
    audio: raw.audio,
    parameters,
  };
}

function toMetadata(row: Record<string, unknown>): TtsHistoryMetadata {
  return {
    id: String(row.entry_id),
    createdAt: Number(row.created_at),
    engine: row.engine as TtsHistoryEngine,
    model: String(row.model),
    input: String(row.input_text),
    voice: String(row.voice),
    outputFormat: row.output_format as TtsOutputFormat,
    contentType: String(row.content_type),
    audioBytes: Number(row.audio_bytes),
    parameters: JSON.parse(String(row.parameters)) as Record<string, string | number>,
  };
}

const METADATA_COLUMNS = `
  entry_id, created_at, engine, model, input_text, voice,
  output_format, content_type, parameters, length(audio) AS audio_bytes
`;

/** Insert metadata and audio together, under a serialized per-key quota check. */
export function persistTtsHistoryEntry(apiKeyId: string, raw: NewTtsHistoryEntry): TtsHistoryMetadata {
  const entry = normalizeNewEntry(raw);
  const db = getDb();
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const usage = db.prepare(`
      SELECT COUNT(*) AS entries, COALESCE(SUM(length(audio)), 0) AS audio_bytes
      FROM tts_history WHERE api_key_id = ?
    `).get(apiKeyId) as { entries: number; audio_bytes: number };
    if (usage.entries >= MAX_TTS_HISTORY_ENTRIES
      || usage.audio_bytes + entry.audio.length > MAX_TTS_HISTORY_TOTAL_BYTES) {
      throw new TtsHistoryQuotaError();
    }
    db.prepare(`
      INSERT INTO tts_history (
        api_key_id, entry_id, created_at, engine, model, input_text, voice,
        output_format, content_type, parameters, audio
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      apiKeyId, id, createdAt, entry.engine, entry.model, entry.input, entry.voice,
      entry.outputFormat, entry.contentType, JSON.stringify(entry.parameters), entry.audio,
    );
    db.exec('COMMIT');
    return {
      id,
      createdAt,
      engine: entry.engine,
      model: entry.model,
      input: entry.input,
      voice: entry.voice,
      outputFormat: entry.outputFormat,
      contentType: entry.contentType,
      audioBytes: entry.audio.length,
      parameters: entry.parameters,
    };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Metadata-only list. The SELECT deliberately never reads the audio BLOB. */
export function listTtsHistory(apiKeyId: string): TtsHistoryMetadata[] {
  const rows = getDb().prepare(`
    SELECT ${METADATA_COLUMNS}
    FROM tts_history
    WHERE api_key_id = ?
    ORDER BY created_at DESC, entry_id DESC
  `).all(apiKeyId) as Record<string, unknown>[];
  return rows.map(toMetadata);
}

export function getTtsHistoryEntry(apiKeyId: string, entryId: string): TtsHistoryMetadata | null {
  const row = getDb().prepare(`
    SELECT ${METADATA_COLUMNS}
    FROM tts_history
    WHERE api_key_id = ? AND entry_id = ?
  `).get(apiKeyId, entryId) as Record<string, unknown> | undefined;
  return row ? toMetadata(row) : null;
}

export function getTtsHistoryAudio(apiKeyId: string, entryId: string): { contentType: string; audio: Buffer } | null {
  const row = getDb().prepare(`
    SELECT content_type, audio
    FROM tts_history
    WHERE api_key_id = ? AND entry_id = ?
  `).get(apiKeyId, entryId) as { content_type: string; audio: Uint8Array } | undefined;
  return row ? { contentType: row.content_type, audio: Buffer.from(row.audio) } : null;
}

export function deleteTtsHistoryEntry(apiKeyId: string, entryId: string): boolean {
  const result = getDb().prepare(`
    DELETE FROM tts_history WHERE api_key_id = ? AND entry_id = ?
  `).run(apiKeyId, entryId);
  return Number(result.changes) > 0;
}

export function clearTtsHistory(apiKeyId: string): number {
  return Number(getDb().prepare(`DELETE FROM tts_history WHERE api_key_id = ?`).run(apiKeyId).changes);
}
