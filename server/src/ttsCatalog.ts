export const TTS_MODEL_FAMILIES = ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd', 'unknown'] as const;
export type TtsModelFamily = typeof TTS_MODEL_FAMILIES[number];
export type TtsModelFamilies = Record<string, TtsModelFamily>;
export interface TtsModelCapabilities {
  family: TtsModelFamily;
  instructions: boolean;
  voices: readonly string[];
}

const STANDARD_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];
const EXTENDED_VOICES = [...STANDARD_VOICES, 'ash', 'ballad', 'coral', 'sage', 'verse', 'marin', 'cedar'];

export function ttsModelCapabilities(model: string, families: TtsModelFamilies = {}): TtsModelCapabilities {
  const family = Object.hasOwn(families, model) ? families[model]
    : TTS_MODEL_FAMILIES.find((item) => item === model) ?? 'unknown';
  return {
    family,
    instructions: family === 'gpt-4o-mini-tts',
    voices: family === 'unknown' ? [] : family === 'gpt-4o-mini-tts' ? EXTENDED_VOICES : STANDARD_VOICES,
  };
}

export function parseTtsModelFamilies(value: unknown): TtsModelFamilies {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ttsModelFamilies must be an object.');
  const entries = Object.entries(value);
  if (entries.length > 50 || entries.some(([id, family]) => !id.trim() || id !== id.trim() || id.length > 200
    || !TTS_MODEL_FAMILIES.includes(family as TtsModelFamily))) {
    throw new Error('ttsModelFamilies must map at most 50 bounded deployment IDs to supported model families.');
  }
  return Object.fromEntries(entries) as TtsModelFamilies;
}
