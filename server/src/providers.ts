import { hasOpenAiCodexCredentials } from './openaiCodexAuth';
import { listSelfHostEndpointRecords } from './selfHostEndpoints';
import { getAzureOpenAiConfig, getDeepSeekConfig, getGeminiConfig } from './serviceConfig';
import { hasCopilotCredentials } from './token';
import { PROVIDER_PRIORITY, type Provider } from './providerTypes';

export { PROVIDER_PRIORITY, type Provider } from './providerTypes';

export const PROVIDERS: readonly Provider[] = PROVIDER_PRIORITY;

export function getActiveProviders(): Provider[] {
  return [...PROVIDER_PRIORITY];
}

export function isProvider(value: string): value is Provider {
  return getActiveProviders().includes(value as Provider);
}

export function configuredProviderSwitches(): Provider[] {
  const configured: Record<Provider, () => boolean> = {
    copilot: hasCopilotCredentials,
    'self-host': () => listSelfHostEndpointRecords().some((endpoint) => endpoint.enabled),
    'openai-codex': hasOpenAiCodexCredentials,
    azure: () => Boolean(getAzureOpenAiConfig()),
    deepseek: () => Boolean(getDeepSeekConfig()),
    gemini: () => Boolean(getGeminiConfig()),
  };
  return PROVIDER_PRIORITY.filter((provider) => configured[provider]());
}
