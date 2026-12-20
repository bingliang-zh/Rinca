import { describe, expect, it } from 'vitest';
import { buildTtsRequest, restoreTtsOptions } from './ttsRequest';
import { SPEECH_DEFAULTS } from './speechForm';
import type { AppConfig } from './config';
import type { TtsHistoryEntry } from './ttsHistory';

const config: AppConfig = {
  chat: { models: [], defaultModel: '', modelEndpoints: {}, modelDispatch: {}, modelLabels: {} },
  image: { models: [], defaultModel: '' },
  tts: {
    models: ['custom-tts-1'], defaultModel: 'custom-tts-1',
    capabilities: { 'custom-tts-1': { family: 'gpt-4o-mini-tts', instructions: true, voices: ['coral'] } },
  },
};

describe('native TTS request builders', () => {
  const options = {
    ...SPEECH_DEFAULTS, model: 'custom-tts-1', instructions: 'Foundry draft.', breeze_instruction: 'Breeze draft.',
    locale: 'en-US', style: ' cheerful ', pitch: 4, volume: 2, response_format: 'pcm' as const,
  };

  it('uses catalog capabilities rather than alias spelling for Foundry instructions', () => {
    const request = buildTtsRequest(options, 'Hello.', config);
    expect(request.body).toEqual({ model: 'custom-tts-1', input: 'Hello.', voice: 'alloy', instructions: 'Foundry draft.', speed: 1, response_format: 'pcm' });
    expect(request.audio).toMatchObject({ format: 'pcm', pcm: { sampleRate: 24000, channels: 1, encoding: 's16le' } });
    expect(buildTtsRequest(options, 'Hello.', null).body).not.toHaveProperty('instructions');
  });

  it('includes only native Breeze multipart fields', () => {
    expect(buildTtsRequest({ ...options, engine: 'breeze' }, 'Hello.', config).body).toEqual({
      text: 'Hello.', instruction: 'Breeze draft.', cfg_scale: 4, seed: 42,
    });
  });

  it('forces cfg_scale 1 for plain Breeze requests, which tts_plain rejects otherwise', () => {
    expect(buildTtsRequest({ ...options, engine: 'breeze', breeze_instruction: '   ' }, 'Hello.', config).body).toEqual({
      text: 'Hello.', instruction: '   ', cfg_scale: 1, seed: 42,
    });
  });

  it('includes only native Azure Speech request fields', () => {
    expect(buildTtsRequest({ ...options, engine: 'azure-speech' }, 'Hello.', config).body).toEqual({
      input: 'Hello.', voice: 'alloy', locale: 'en-US', style: 'cheerful', speed: 1, pitch: 4, volume: 2, output_format: 'mp3',
    });
  });

  it.each(['breeze', 'foundry', 'azure-speech'] as const)('preserves unrelated preferences when resuming %s', (engine) => {
    const entry = {
      id: 'saved-id', createdAt: 1, input: 'Saved speech.', contentType: 'audio/pcm', audioBytes: 4,
      engine, model: 'saved-model', voice: 'saved-voice', outputFormat: engine === 'breeze' ? 'pcm' : 'mp3',
      parameters: { instruction: 'Saved Breeze.', instructions: 'Saved Foundry.', cfg_scale: 2, seed: 9, locale: 'zh-CN', style: '', pitch: 0, volume: 0 },
    } satisfies TtsHistoryEntry;
    const restored = restoreTtsOptions(options, entry);
    if (engine !== 'breeze') expect(restored.breeze_instruction).toBe('Breeze draft.');
    if (engine !== 'foundry') expect(restored.instructions).toBe('Foundry draft.');
    if (engine !== 'azure-speech') expect(restored.locale).toBe('en-US');
    expect(restored.engine).toBe(engine);
  });
});
