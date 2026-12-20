import { generateAzureSpeech, generateBreezeSpeech, generateSpeech, type AzureSpeechRequest, type BreezeSpeechRequest, type SpeechRequest } from './api';
import type { AppConfig } from './config';
import { AZURE_SPEECH_OUTPUT_FORMATS, SPEECH_DEFAULTS, SPEECH_RESPONSE_FORMATS, speechInstructionKey, type SpeechOptions } from './speechForm';
import { TTS_PCM_24K_MONO, type TtsAudioDescriptor } from './ttsAudio';
import type { TtsHistoryEntry } from './ttsHistory';
import type { TtsPreviewDetails } from './useTtsSession';

type TtsRequest = (
  | { engine: 'foundry'; body: SpeechRequest }
  | { engine: 'azure-speech'; body: AzureSpeechRequest; path?: string }
  | { engine: 'breeze'; body: BreezeSpeechRequest }
) & { audio: TtsAudioDescriptor; details: TtsPreviewDetails };

export function ttsAudioDescriptor(format: string): TtsAudioDescriptor {
  return format === 'pcm' ? { format, pcm: TTS_PCM_24K_MONO } : { format };
}

/** Only native engine fields cross the network; view preferences never do. */
export function buildTtsRequest(options: SpeechOptions, input: string, config: AppConfig | null): TtsRequest {
  switch (options.engine) {
    case 'breeze': {
      // Upstream templates reject cfg_scale != 1 without an instruction
      // (tts_plain has no negative prompt), so plain requests must send 1.
      const instruction = options.breeze_instruction.trim();
      return {
        engine: 'breeze',
        body: { text: input, instruction: options.breeze_instruction, cfg_scale: instruction ? options.breeze_cfg_scale : 1, seed: options.breeze_seed },
        audio: ttsAudioDescriptor('pcm'),
        details: { engine: 'breeze', model: config?.breezeTts?.model ?? 'BreezeBlue/Breeze-TTS-2', voice: 'S0', format: 'pcm', locale: '' },
      };
    }
    case 'azure-speech':
      return {
        engine: 'azure-speech',
        body: {
          input, voice: options.voice, locale: options.locale, speed: options.speed,
          ...(options.style.trim() ? { style: options.style.trim() } : {}),
          pitch: options.pitch, volume: options.volume, output_format: options.azure_output_format,
        },
        path: config?.azureSpeech?.speechPath,
        audio: ttsAudioDescriptor(options.azure_output_format),
        details: { engine: 'azure-speech', model: `azure-speech/${options.voice}`, voice: options.voice, locale: options.locale, format: options.azure_output_format },
      };
    case 'foundry':
      return {
        engine: 'foundry',
        body: {
          model: options.model, input, voice: options.voice, speed: options.speed, response_format: options.response_format,
          ...(speechInstructionKey(options, config?.tts.capabilities) === 'instructions' && options.instructions.trim() ? { instructions: options.instructions } : {}),
        },
        audio: ttsAudioDescriptor(options.response_format),
        details: { engine: 'foundry', model: options.model, voice: options.voice, format: options.response_format, locale: '' },
      };
  }
}

export function requestTtsAudio(token: string, request: TtsRequest, onHistoryId: (id: string | null) => void, signal: AbortSignal): Promise<Blob> {
  switch (request.engine) {
    case 'breeze': return generateBreezeSpeech(token, request.body, onHistoryId, signal);
    case 'azure-speech': return generateAzureSpeech(token, request.body, request.path, onHistoryId, signal);
    case 'foundry': return generateSpeech(token, request.body, onHistoryId, signal);
  }
}

/** Preserve hidden engines' drafts when resuming an entry. */
export function restoreTtsOptions(current: SpeechOptions, entry: TtsHistoryEntry): SpeechOptions {
  const params = entry.parameters;
  const next = { ...current, engine: entry.engine };
  switch (entry.engine) {
    case 'breeze':
      return {
        ...next,
        breeze_instruction: typeof params.instruction === 'string' ? params.instruction : '',
        breeze_cfg_scale: typeof params.cfg_scale === 'number' ? params.cfg_scale : SPEECH_DEFAULTS.breeze_cfg_scale,
        breeze_seed: typeof params.seed === 'number' ? params.seed : SPEECH_DEFAULTS.breeze_seed,
      };
    case 'foundry':
      return {
        ...next, model: entry.model, voice: entry.voice,
        instructions: typeof params.instructions === 'string' ? params.instructions : '',
        speed: typeof params.speed === 'number' ? params.speed : SPEECH_DEFAULTS.speed,
        response_format: SPEECH_RESPONSE_FORMATS.includes(entry.outputFormat as SpeechOptions['response_format'])
          ? entry.outputFormat as SpeechOptions['response_format'] : current.response_format,
      };
    case 'azure-speech':
      return {
        ...next, voice: entry.voice,
        locale: typeof params.locale === 'string' ? params.locale : current.locale,
        style: typeof params.style === 'string' ? params.style : '',
        speed: typeof params.speed === 'number' ? params.speed : SPEECH_DEFAULTS.speed,
        pitch: typeof params.pitch === 'number' ? params.pitch : SPEECH_DEFAULTS.pitch,
        volume: typeof params.volume === 'number' ? params.volume : SPEECH_DEFAULTS.volume,
        azure_output_format: AZURE_SPEECH_OUTPUT_FORMATS.includes(entry.outputFormat as SpeechOptions['azure_output_format'])
          ? entry.outputFormat as SpeechOptions['azure_output_format'] : current.azure_output_format,
      };
  }
}
