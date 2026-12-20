/** Reserved public model selector: requests naming 'default' (or omitting
 * model entirely) resolve to the admin-configured default LLM model. */
export const DEFAULT_LLM_MODEL_ALIAS = 'default';

export function isDefaultLlmModelAlias(value: string): boolean {
  return value.trim().toLowerCase() === DEFAULT_LLM_MODEL_ALIAS;
}

/** Canonical provider identifiers, shared by server and admin clients. */
export const LLM_PROVIDER = {
  selfHost: 'self-host',
  azure: 'azure',
  copilot: 'copilot',
  deepseek: 'deepseek',
  openaiCodex: 'openai-codex',
  gemini: 'gemini',
} as const;

export type Provider = (typeof LLM_PROVIDER)[keyof typeof LLM_PROVIDER];

export const EXTRA_PROVIDER = {
  azureFoundry: 'azure-foundry',
  azureSpeech: 'azure-speech',
  breezeTts: 'breeze-tts',
  comfyui: 'comfyui',
} as const;

export type ExtraProvider = (typeof EXTRA_PROVIDER)[keyof typeof EXTRA_PROVIDER];
export const LLM_PROVIDERS: readonly Provider[] = Object.values(LLM_PROVIDER);
export const EXTRA_PROVIDERS: readonly ExtraProvider[] = Object.values(EXTRA_PROVIDER);

/** Routing order is independent of presentation order. */
const ROUTING_PRIORITY: Record<Provider, number> = {
  [LLM_PROVIDER.copilot]: 0,
  [LLM_PROVIDER.selfHost]: 1,
  [LLM_PROVIDER.openaiCodex]: 2,
  [LLM_PROVIDER.azure]: 3,
  [LLM_PROVIDER.deepseek]: 4,
  [LLM_PROVIDER.gemini]: 5,
};
export const PROVIDER_PRIORITY: readonly Provider[] = [...LLM_PROVIDERS].sort((a, b) => ROUTING_PRIORITY[a] - ROUTING_PRIORITY[b]);

export const LLM_PROVIDER_NAMES: Record<Provider, string> = {
  [LLM_PROVIDER.selfHost]: 'Self-Host',
  [LLM_PROVIDER.azure]: 'Azure',
  [LLM_PROVIDER.copilot]: 'Copilot',
  [LLM_PROVIDER.deepseek]: 'DeepSeek',
  [LLM_PROVIDER.openaiCodex]: 'OpenAI Codex',
  [LLM_PROVIDER.gemini]: 'Gemini',
};
export const EXTRA_PROVIDER_NAMES: Record<ExtraProvider, string> = {
  [EXTRA_PROVIDER.azureFoundry]: 'Azure / Foundry',
  [EXTRA_PROVIDER.azureSpeech]: 'Azure AI Speech',
  [EXTRA_PROVIDER.breezeTts]: 'Breeze TTS',
  [EXTRA_PROVIDER.comfyui]: 'ComfyUI',
};
export const LLM_DISPLAY_ORDER: readonly Provider[] = [...LLM_PROVIDERS].sort((a, b) =>
  a === LLM_PROVIDER.selfHost ? -1 : b === LLM_PROVIDER.selfHost ? 1 : LLM_PROVIDER_NAMES[a].localeCompare(LLM_PROVIDER_NAMES[b], 'en'));
export const EXTRA_DISPLAY_ORDER: readonly ExtraProvider[] = [...EXTRA_PROVIDERS].sort((a, b) => EXTRA_PROVIDER_NAMES[a].localeCompare(EXTRA_PROVIDER_NAMES[b], 'en'));

export function llmProviderName(id: string): string {
  return Object.hasOwn(LLM_PROVIDER_NAMES, id) ? LLM_PROVIDER_NAMES[id as Provider] : id;
}
