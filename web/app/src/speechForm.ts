export const SPEECH_FORM_KEY = 'ai-proxy-hub.speech.form';
export const SPEECH_RESPONSE_FORMATS = ['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm'] as const;
export type SpeechResponseFormat = typeof SPEECH_RESPONSE_FORMATS[number];
export const AZURE_OPENAI_TTS_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'] as const;
export const OPENAI_TTS_VOICES = [
  ...AZURE_OPENAI_TTS_VOICES,
  'ash', 'ballad', 'coral', 'sage', 'verse', 'marin', 'cedar',
] as const;
export const SPEECH_ENGINES = ['foundry', 'azure-speech', 'breeze'] as const;
export type SpeechEngine = typeof SPEECH_ENGINES[number];
export const AZURE_SPEECH_OUTPUT_FORMATS = ['mp3', 'wav', 'pcm'] as const;
export type AzureSpeechOutputFormat = typeof AZURE_SPEECH_OUTPUT_FORMATS[number];
export const AZURE_SPEECH_DEFAULT_VOICE = 'zh-CN-XiaoxiaoMultilingualNeural';

export interface TtsModelCapabilities {
  family: 'gpt-4o-mini-tts' | 'tts-1' | 'tts-1-hd' | 'unknown';
  instructions: boolean;
  voices: readonly string[];
}
export type TtsCapabilities = Record<string, TtsModelCapabilities>;

export function speechModelCapabilities(model: string, catalog?: TtsCapabilities): TtsModelCapabilities {
  if (catalog && Object.hasOwn(catalog, model)) return catalog[model];
  // Older servers advertise string-only catalogs; recognize exact built-in IDs only.
  if (model === 'gpt-4o-mini-tts') return { family: model, instructions: true, voices: OPENAI_TTS_VOICES };
  if (model === 'tts-1' || model === 'tts-1-hd') return { family: model, instructions: false, voices: AZURE_OPENAI_TTS_VOICES };
  return { family: 'unknown', instructions: false, voices: [] };
}

export function speechModelSupportsInstructions(model: string, catalog?: TtsCapabilities): boolean {
  return speechModelCapabilities(model, catalog).instructions;
}

export function speechVoicesForModel(model: string, catalog?: TtsCapabilities): readonly string[] {
  return speechModelCapabilities(model, catalog).voices;
}

export interface SpeechOptions {
  engine: SpeechEngine;
  breeze_instruction: string;
  breeze_cfg_scale: number;
  breeze_seed: number;
  model: string;
  voice: string;
  instructions: string;
  speed: number;
  response_format: SpeechResponseFormat;
  locale: string;
  style: string;
  pitch: number;
  volume: number;
  azure_output_format: AzureSpeechOutputFormat;
}

export const SPEECH_DEFAULTS: SpeechOptions = {
  engine: 'foundry',
  breeze_instruction: '',
  breeze_cfg_scale: 4,
  breeze_seed: 42,
  model: '',
  voice: 'alloy',
  instructions: '',
  speed: 1,
  response_format: 'mp3',
  locale: 'zh-CN',
  style: '',
  pitch: 0,
  volume: 0,
  azure_output_format: 'mp3',
};

export function speechInstructionKey(options: SpeechOptions, catalog?: TtsCapabilities): 'breeze_instruction' | 'instructions' | null {
  if (options.engine === 'breeze') return 'breeze_instruction';
  return options.engine === 'foundry' && speechModelSupportsInstructions(options.model, catalog) ? 'instructions' : null;
}

export function restoreSpeechAdvancedDefaults(options: SpeechOptions): SpeechOptions {
  if (options.engine === 'breeze') {
    return { ...options, breeze_cfg_scale: SPEECH_DEFAULTS.breeze_cfg_scale, breeze_seed: SPEECH_DEFAULTS.breeze_seed };
  }
  if (options.engine === 'foundry') return { ...options, speed: SPEECH_DEFAULTS.speed };
  return {
    ...options,
    speed: SPEECH_DEFAULTS.speed,
    locale: SPEECH_DEFAULTS.locale,
    style: SPEECH_DEFAULTS.style,
    pitch: SPEECH_DEFAULTS.pitch,
    volume: SPEECH_DEFAULTS.volume,
  };
}

export function loadSpeechOptions(): SpeechOptions {
  const defaults = { ...SPEECH_DEFAULTS };
  try {
    const raw = localStorage.getItem(SPEECH_FORM_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as unknown;
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return defaults;
    const value = saved as Record<string, unknown>;
    if (SPEECH_ENGINES.includes(value.engine as SpeechEngine)) defaults.engine = value.engine as SpeechEngine;
    if (typeof value.breeze_instruction === 'string') defaults.breeze_instruction = value.breeze_instruction.slice(0, 1500);
    if (typeof value.breeze_cfg_scale === 'number' && Number.isFinite(value.breeze_cfg_scale) && value.breeze_cfg_scale > 0 && value.breeze_cfg_scale <= 10) defaults.breeze_cfg_scale = value.breeze_cfg_scale;
    if (typeof value.breeze_seed === 'number' && Number.isInteger(value.breeze_seed) && value.breeze_seed >= 0 && value.breeze_seed <= 2147483647) defaults.breeze_seed = value.breeze_seed;
    if (typeof value.model === 'string') defaults.model = value.model.slice(0, 200);
    if (typeof value.voice === 'string' && value.voice.trim()) defaults.voice = value.voice.trim().slice(0, 120);
    if (typeof value.instructions === 'string') defaults.instructions = value.instructions.slice(0, 1500);
    if (typeof value.speed === 'number' && Number.isFinite(value.speed) && value.speed >= 0.25 && value.speed <= 4) {
      defaults.speed = value.speed;
    }
    if (typeof value.response_format === 'string'
      && SPEECH_RESPONSE_FORMATS.includes(value.response_format as SpeechResponseFormat)) {
      defaults.response_format = value.response_format as SpeechResponseFormat;
    }
    if (typeof value.locale === 'string' && /^[a-z]{2,3}-[A-Z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/.test(value.locale)) {
      defaults.locale = value.locale.slice(0, 40);
    }
    if (typeof value.style === 'string') defaults.style = value.style.slice(0, 40);
    if (typeof value.pitch === 'number' && Number.isInteger(value.pitch) && value.pitch >= -50 && value.pitch <= 50) {
      defaults.pitch = value.pitch;
    }
    if (typeof value.volume === 'number' && Number.isInteger(value.volume) && value.volume >= -50 && value.volume <= 50) {
      defaults.volume = value.volume;
    }
    if (typeof value.azure_output_format === 'string'
      && AZURE_SPEECH_OUTPUT_FORMATS.includes(value.azure_output_format as AzureSpeechOutputFormat)) {
      defaults.azure_output_format = value.azure_output_format as AzureSpeechOutputFormat;
    }
    if (defaults.engine === 'azure-speech' && defaults.voice === 'alloy') {
      defaults.voice = AZURE_SPEECH_DEFAULT_VOICE;
    }
  } catch {
    // Storage can be disabled or contain stale/corrupt data; use safe defaults.
  }
  return defaults;
}

export function saveSpeechOptions(options: SpeechOptions): void {
  try {
    // Input text and audio bytes deliberately are not part of this object.
    localStorage.setItem(SPEECH_FORM_KEY, JSON.stringify(options));
  } catch {
    // The form remains usable if local storage is unavailable or full.
  }
}
