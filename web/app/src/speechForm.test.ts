import { afterEach, describe, expect, it } from 'vitest';
import {
  SPEECH_DEFAULTS,
  SPEECH_FORM_KEY,
  loadSpeechOptions,
  saveSpeechOptions,
  speechModelSupportsInstructions,
  speechInstructionKey,
  restoreSpeechAdvancedDefaults,
  speechVoicesForModel,
} from './speechForm';

afterEach(() => localStorage.clear());

describe('speech form preferences', () => {
  it('uses explicit deployment capabilities and treats unclassified aliases conservatively', () => {
    const capabilities = {
      'misleading-tts-1': { family: 'gpt-4o-mini-tts' as const, instructions: true, voices: ['coral'] },
      narrator: { family: 'tts-1' as const, instructions: false, voices: ['alloy'] },
    };
    expect(speechModelSupportsInstructions('misleading-tts-1', capabilities)).toBe(true);
    expect(speechModelSupportsInstructions('narrator', capabilities)).toBe(false);
    expect(speechVoicesForModel('narrator', capabilities)).toEqual(['alloy']);
    expect(speechModelSupportsInstructions('gpt-4o-mini-tts-custom')).toBe(false);
    expect(speechVoicesForModel('gpt-4o-mini-tts-custom')).toEqual([]);
  });
  it('resolves instruction binding by native engine capability', () => {
    expect(speechInstructionKey({ ...SPEECH_DEFAULTS, engine: 'breeze' })).toBe('breeze_instruction');
    expect(speechInstructionKey({ ...SPEECH_DEFAULTS, model: 'gpt-4o-mini-tts' })).toBe('instructions');
    expect(speechInstructionKey({ ...SPEECH_DEFAULTS, model: 'tts-1' })).toBeNull();
    expect(speechInstructionKey({ ...SPEECH_DEFAULTS, model: 'tts-1-hd' })).toBeNull();
    expect(speechInstructionKey({ ...SPEECH_DEFAULTS, engine: 'azure-speech', model: 'gpt-4o-mini-tts' })).toBeNull();
  });

  it.each(['foundry', 'azure-speech', 'breeze'] as const)('resets only %s advanced options and preserves main instructions', (engine) => {
    const options = {
      ...SPEECH_DEFAULTS, engine, instructions: 'Foundry draft.', breeze_instruction: 'Breeze draft.',
      breeze_cfg_scale: 3, breeze_seed: 9, speed: 1.5, locale: 'en-US', style: 'cheerful', pitch: 4, volume: 2,
    };
    const expected = engine === 'breeze'
      ? { ...options, breeze_cfg_scale: 4, breeze_seed: 42 }
      : engine === 'foundry'
        ? { ...options, speed: 1 }
        : { ...options, speed: 1, locale: 'zh-CN', style: '', pitch: 0, volume: 0 };
    expect(restoreSpeechAdvancedDefaults(options)).toEqual(expected);
  });

  it('round-trips Breeze settings without inheriting other engine parameters', () => {
    const options = { ...SPEECH_DEFAULTS, engine: 'breeze' as const, breeze_instruction: 'Warm narrator.', breeze_cfg_scale: 3.5, breeze_seed: 99 };
    saveSpeechOptions(options);
    expect(loadSpeechOptions()).toEqual(options);
    localStorage.setItem(SPEECH_FORM_KEY, JSON.stringify({ engine: 'breeze', breeze_cfg_scale: 0, breeze_seed: -1 }));
    expect(loadSpeechOptions()).toMatchObject({ engine: 'breeze', breeze_cfg_scale: 4, breeze_seed: 42 });
  });
  it('uses the option set supported by each Azure OpenAI TTS family', () => {
    expect(speechModelSupportsInstructions('gpt-4o-mini-tts')).toBe(true);
    expect(speechModelSupportsInstructions('tts-1')).toBe(false);
    expect(speechModelSupportsInstructions('speech-tts-1-hd')).toBe(false);
    expect(speechVoicesForModel('tts-1-hd')).toEqual(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
    expect(speechVoicesForModel('gpt-4o-mini-tts')).toContain('coral');
  });

  it('persists only configurable options, never input text or audio', () => {
    const options = {
      ...SPEECH_DEFAULTS,
      model: 'gpt-4o-mini-tts',
      voice: 'coral',
      instructions: 'Warm narration',
      speed: 1.4,
      response_format: 'wav' as const,
      engine: 'foundry' as const,
      locale: 'zh-CN',
      style: '',
      pitch: 0,
      volume: 0,
      azure_output_format: 'mp3' as const,
    };
    saveSpeechOptions(options);

    expect(loadSpeechOptions()).toEqual(options);
    const serialized = localStorage.getItem(SPEECH_FORM_KEY) ?? '';
    expect(serialized).not.toContain('input');
    expect(serialized).not.toContain('audio');
  });

  it('clamps no values and defaults corrupted or unsafe settings', () => {
    localStorage.setItem(SPEECH_FORM_KEY, JSON.stringify({
      model: 'tts-a',
      voice: 'alloy',
      instructions: 'a'.repeat(2000),
      speed: 8,
      response_format: 'exe',
      input: 'private text',
    }));
    expect(loadSpeechOptions()).toEqual({
      ...SPEECH_DEFAULTS,
      model: 'tts-a',
      voice: 'alloy',
      instructions: 'a'.repeat(1500),
    });
  });

  it('persists Azure Speech preferences without credentials or spoken input', () => {
    const options = {
      ...SPEECH_DEFAULTS,
      engine: 'azure-speech' as const,
      voice: 'zh-CN-XiaoxiaoNeural',
      locale: 'zh-CN',
      style: 'cheerful',
      speed: 1.2,
      pitch: 2,
      volume: -1,
      azure_output_format: 'wav' as const,
    };
    saveSpeechOptions(options);

    expect(loadSpeechOptions()).toEqual(options);
    const serialized = localStorage.getItem(SPEECH_FORM_KEY) ?? '';
    expect(serialized).not.toContain('subscription');
    expect(serialized).not.toContain('spoken text');
  });

  it('migrates an old Azure selection of alloy to the multilingual Xiaoxiao default', () => {
    localStorage.setItem(SPEECH_FORM_KEY, JSON.stringify({ engine: 'azure-speech', voice: 'alloy' }));
    expect(loadSpeechOptions().voice).toBe('zh-CN-XiaoxiaoMultilingualNeural');
  });
});
