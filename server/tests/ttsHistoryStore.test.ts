import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-tts-history-store-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(async () => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  const { closeDbForTests } = await import('../src/db');
  closeDbForTests();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('TTS history storage validation', () => {
  it('enforces the Foundry and Azure AI Speech input limits independently', async () => {
    const {
      listTtsHistory,
      persistTtsHistoryEntry,
      MAX_TTS_HISTORY_AUDIO_BYTES,
      TtsHistoryAudioTooLargeError,
      TtsHistoryValidationError,
    } = await import('../src/ttsHistoryStore');
    const common = {
      model: 'tts-model',
      voice: 'alloy',
      outputFormat: 'mp3',
      contentType: 'audio/mpeg',
      audio: Buffer.from([1, 2, 3]),
    };

    const foundryInput = 'f'.repeat(4_096);
    persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'foundry',
      input: foundryInput,
      parameters: { voice: 'alloy', speed: 1 },
    });
    expect(() => persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'foundry',
      input: 'f'.repeat(4_097),
      parameters: { voice: 'alloy', speed: 1 },
    })).toThrow(TtsHistoryValidationError);

    const azureInput = 'a'.repeat(5_000);
    persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'azure-speech',
      model: 'azure-speech/en-US-JennyNeural',
      voice: 'en-US-JennyNeural',
      input: azureInput,
      parameters: { voice: 'en-US-JennyNeural', locale: 'en-US', speed: 1 },
    });
    expect(() => persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'azure-speech',
      model: 'azure-speech/en-US-JennyNeural',
      voice: 'en-US-JennyNeural',
      input: 'a'.repeat(5_001),
      parameters: { voice: 'en-US-JennyNeural', locale: 'en-US', speed: 1 },
    })).toThrow(TtsHistoryValidationError);

    expect(listTtsHistory('key-a').map((entry) => entry.input.length).sort((a, b) => a - b))
      .toEqual([4_096, 5_000]);

    expect(() => persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'foundry',
      input: 'audio too large',
      parameters: { voice: 'alloy', speed: 1 },
      audio: Buffer.alloc(MAX_TTS_HISTORY_AUDIO_BYTES + 1),
    })).toThrow(TtsHistoryAudioTooLargeError);
    expect(listTtsHistory('key-a')).toHaveLength(2);

    expect(() => persistTtsHistoryEntry('key-a', {
      ...common,
      engine: 'foundry',
      input: 'wrong mime',
      outputFormat: 'wav',
      parameters: { voice: 'alloy', speed: 1 },
    })).toThrow(TtsHistoryValidationError);
    expect(listTtsHistory('key-a')).toHaveLength(2);
  });

  it('removes TTS rows when their API key is deleted without affecting other keys', async () => {
    const { createKey, deleteKey } = await import('../src/auth');
    const { listTtsHistory, persistTtsHistoryEntry } = await import('../src/ttsHistoryStore');
    const keyA = createKey('tts-history-a');
    const keyB = createKey('tts-history-b');
    const entry = (input: string) => ({
      engine: 'foundry' as const,
      model: 'tts-model',
      input,
      voice: 'alloy',
      outputFormat: 'mp3',
      contentType: 'audio/mpeg',
      parameters: { speed: 1 },
      audio: Buffer.from([1]),
    });
    persistTtsHistoryEntry(keyA.id, entry('owned by A'));
    persistTtsHistoryEntry(keyB.id, entry('owned by B'));

    deleteKey(keyA.id);

    expect(listTtsHistory(keyA.id)).toEqual([]);
    expect(listTtsHistory(keyB.id)).toHaveLength(1);
  });
});


it('migrates a legacy history CHECK losslessly and accepts Breeze with native parameters', async () => {
  const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
  legacy.exec(`CREATE TABLE tts_history (
    api_key_id TEXT NOT NULL, entry_id TEXT NOT NULL, created_at INTEGER NOT NULL,
    engine TEXT NOT NULL CHECK(engine IN ('foundry', 'azure-speech')), model TEXT NOT NULL,
    input_text TEXT NOT NULL, voice TEXT NOT NULL, output_format TEXT NOT NULL,
    content_type TEXT NOT NULL, parameters TEXT NOT NULL, audio BLOB NOT NULL,
    PRIMARY KEY(api_key_id,entry_id));
    CREATE INDEX idx_tts_history_owner_created ON tts_history(api_key_id,created_at DESC,entry_id DESC);
    INSERT INTO tts_history VALUES ('old-key','old-entry',1,'foundry','tts-1','Saved text','alloy','mp3','audio/mpeg','{"speed":1}',X'0102');`);
  legacy.close();
  const { listTtsHistory, persistTtsHistoryEntry, getTtsHistoryAudio } = await import('../src/ttsHistoryStore');
  expect(listTtsHistory('old-key')[0]).toMatchObject({ id: 'old-entry', input: 'Saved text' });
  expect(getTtsHistoryAudio('old-key', 'old-entry')?.audio).toEqual(Buffer.from([1, 2]));
  const entry = persistTtsHistoryEntry('new-key', { engine: 'breeze', model: 'BreezeBlue/Breeze-TTS-2', input: 'Hello.', voice: 'S0', outputFormat: 'pcm', contentType: 'audio/pcm', parameters: { instruction: 'Clear narrator.', cfg_scale: 4, seed: 42 }, audio: Buffer.from([1, 0]) });
  expect(listTtsHistory('new-key')).toEqual([entry]);
  expect(listTtsHistory('old-key')).toHaveLength(1);
  const { getDb } = await import('../src/db');
  expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tts_history_owner_created'").get()).toBeTruthy();
});
