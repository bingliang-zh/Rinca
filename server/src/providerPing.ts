import { LLM_PROVIDER, EXTRA_PROVIDER, LLM_DISPLAY_ORDER, EXTRA_DISPLAY_ORDER, type Provider, type ExtraProvider } from './providerTypes';
import { detectSavedSelfHostEndpoint, detectSelfHostEndpoint, getProviderCatalog } from './providerCatalog';
import { listSelfHostEndpointRecords, getSelfHostEndpointRecord, type SelfHostEndpointRecord } from './selfHostEndpoints';
import { pingService } from './servicePing';
import type { ProviderPingResult } from './pingTypes';

function result(provider: Provider | ExtraProvider, target: string, started: number, ok: boolean, detail: string): ProviderPingResult {
  return { provider, target, ok, checkedAt: new Date().toISOString(), durationMs: Date.now() - started,
    detail, ...(ok ? {} : { error: detail }) };
}

export async function pingSelfHost(endpoint: SelfHostEndpointRecord, draft = false): Promise<ProviderPingResult> {
  const started = Date.now();
  try {
    const detection = draft ? await detectSelfHostEndpoint(endpoint) : await detectSavedSelfHostEndpoint(endpoint.id);
    return { ...result(LLM_PROVIDER.selfHost, endpoint.name, started, detection.available,
      detection.available ? 'Connection succeeded; model catalog refreshed.'
        : detection.ok ? 'Connected, but no callable models were found.' : 'Could not read the authenticated model catalog.'),
      modelCount: detection.models.length };
  } catch {
    return result(LLM_PROVIDER.selfHost, endpoint.name, started, false, 'Could not check this endpoint.');
  }
}

async function pingConnection(provider: typeof LLM_PROVIDER.azure | typeof LLM_PROVIDER.deepseek, input: Parameters<typeof pingService>[1] = {}): Promise<ProviderPingResult[]> {
  const started = Date.now();
  try {
    const checked = await pingService(provider === LLM_PROVIDER.azure ? 'azure-llm' : 'deepseek', input);
    return [{ ...result(provider, provider, started, checked.ok, checked.ok
      ? 'Authenticated model catalog is reachable; inference was not tested.'
      : `Model catalog check failed${checked.status ? ` (HTTP ${checked.status})` : '; check credentials and settings'}.`), status: checked.status }];
  } catch { return [result(provider, provider, started, false, 'Connection settings are incomplete or invalid.')]; }
}

async function pingCatalog(provider: Provider): Promise<ProviderPingResult[]> {
  const started = Date.now();
  const catalog = await getProviderCatalog(provider, { force: true });
  return [{ ...result(provider, provider, started, catalog.configured && catalog.available && catalog.models.length > 0,
    !catalog.configured ? 'Provider is not configured or connected.'
      : !catalog.available ? 'Could not read the authenticated model catalog.'
      : !catalog.models.length ? 'Connected, but no callable models were found.'
      : 'Connection succeeded; model catalog refreshed. Inference was not tested.'),
    modelCount: catalog.models.length }];
}

const llmHandlers = {
  [LLM_PROVIDER.selfHost]: async () => {
    const endpoints = listSelfHostEndpointRecords().filter(endpoint => endpoint.enabled);
    return endpoints.length ? Promise.all(endpoints.map(endpoint => pingSelfHost(endpoint)))
      : [result(LLM_PROVIDER.selfHost, LLM_PROVIDER.selfHost, Date.now(), false, 'No enabled endpoints are configured.')];
  },
  [LLM_PROVIDER.azure]: () => pingConnection(LLM_PROVIDER.azure),
  [LLM_PROVIDER.copilot]: () => pingCatalog(LLM_PROVIDER.copilot),
  [LLM_PROVIDER.deepseek]: () => pingCatalog(LLM_PROVIDER.deepseek),
  [LLM_PROVIDER.gemini]: () => pingCatalog(LLM_PROVIDER.gemini),
  [LLM_PROVIDER.openaiCodex]: () => pingCatalog(LLM_PROVIDER.openaiCodex),
} satisfies Record<Provider, () => Promise<ProviderPingResult[]>>;

const extraHandlers = {
  [EXTRA_PROVIDER.azureFoundry]: 'azure',
  [EXTRA_PROVIDER.azureSpeech]: 'azure-speech',
  [EXTRA_PROVIDER.breezeTts]: 'breeze',
  [EXTRA_PROVIDER.comfyui]: 'comfyui',
} as const satisfies Record<ExtraProvider, Parameters<typeof pingService>[0]>;

export async function pingExtraProvider(provider: ExtraProvider, input: Parameters<typeof pingService>[1] = {}): Promise<ProviderPingResult[]> {
  const services = provider === EXTRA_PROVIDER.comfyui ? [extraHandlers[provider], 'comfyui-ops'] as const : [extraHandlers[provider]];
  return Promise.all(services.map(async service => {
    const started = Date.now();
    try {
      const checked = await pingService(service, input);
      return { ...result(provider, service, started, checked.ok,
        checked.ok ? 'Connection check succeeded; no generation was performed.' : `Connection check failed${checked.status ? ` (HTTP ${checked.status})` : '; check the connection settings'}.`),
        status: checked.status };
    } catch { return result(provider, service, started, false, 'Connection settings are incomplete or invalid.'); }
  }));
}

export async function pingProviders(category: 'llm' | 'all' = 'all'): Promise<ProviderPingResult[]> {
  const rows = await Promise.all(LLM_DISPLAY_ORDER.map(async provider => {
    try { return await llmHandlers[provider](); }
    catch { return [result(provider, provider, Date.now(), false, 'Connection check failed.')]; }
  }));
  if (category === 'all') rows.push(...await Promise.all(EXTRA_DISPLAY_ORDER.map(provider => pingExtraProvider(provider))));
  return rows.flat();
}

export async function pingSavedEndpoint(id: string): Promise<ProviderPingResult> {
  const endpoint = getSelfHostEndpointRecord(id);
  if (!endpoint) throw new Error('endpoint not found');
  return pingSelfHost(endpoint);
}

export function pingProvider(provider: Provider | ExtraProvider, input: Parameters<typeof pingService>[1] = {}): Promise<ProviderPingResult[]> {
  if (provider === LLM_PROVIDER.azure || provider === LLM_PROVIDER.deepseek) return pingConnection(provider, input);
  if (Object.hasOwn(llmHandlers, provider)) return llmHandlers[provider as Provider]();
  return pingExtraProvider(provider as ExtraProvider, input);
}
