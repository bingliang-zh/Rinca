import { useEffect, useRef, useState, type ReactNode } from 'react';
import adminUI from '../adminUI.module.css';
import { Button, notifyCatalogChanged, SecretInput } from '@hub/shared';
import { EXTRA_PROVIDER, EXTRA_PROVIDER_NAMES, EXTRA_DISPLAY_ORDER, type ExtraProvider } from '../../../../server/src/providerTypes';
import { useSettingsDraft } from '../useSettingsDraft';
import { type DeepPartial } from '../../../../server/src/settingsPatch';
import { ConnectionTemplate, SETTINGS_TEMPLATE } from '../components/SettingsTemplates';
import { ProviderPingResults } from '../components/ProviderPingResults';
import { readFailed, readSucceeded, type ReadState } from '../components/common/ReadIndicator';
import { api, type EngineServiceRef, type ProviderPingResult, type ServicesConfig, type ServiceSettings } from '../api';

function splitModels(value: string): string[] {
  return [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))].slice(0, 50);
}
const encodeEngineRef = (ref?: EngineServiceRef | null): string => (ref ? `${ref.deviceId}::${ref.serviceId}` : '');
function decodeEngineRef(raw: string): EngineServiceRef | null {
  const sep = raw.indexOf('::');
  if (sep <= 0) return null;
  const deviceId = raw.slice(0, sep);
  const serviceId = raw.slice(sep + 2);
  return deviceId && serviceId ? { deviceId, serviceId } : null;
}
type ExtraDraft = {
  azureEndpoint: string; azureKey: string; imageModels: string; ttsModels: string;
  ttsModelFamilies: Record<string, string>; azureSpeechRegion: string; azureSpeechKey: string;
  breezeTtsBaseUrl: string; breezeTtsEngine: string; comfyuiBaseUrl: string; comfyuiEngine: string;
};
const emptyDraft = (): ExtraDraft => ({ azureEndpoint: '', azureKey: '', imageModels: '', ttsModels: '', ttsModelFamilies: {},
  azureSpeechRegion: '', azureSpeechKey: '', breezeTtsBaseUrl: '', breezeTtsEngine: '', comfyuiBaseUrl: '', comfyuiEngine: '' });
const fromConfig = (config: ServicesConfig): ExtraDraft => ({ ...emptyDraft(),
  azureEndpoint: config.azure.endpoint, azureKey: config.azure.apiKey ?? '', imageModels: config.azure.imageModels.join(', '), ttsModels: config.azure.ttsModels.join(', '),
  ttsModelFamilies: config.azure.ttsModelFamilies ?? {}, azureSpeechRegion: config.azureSpeech.region, azureSpeechKey: config.azureSpeech.apiKey ?? '',
  breezeTtsBaseUrl: config.breezeTts?.baseUrl ?? '', breezeTtsEngine: encodeEngineRef(config.breezeTts?.engine),
  comfyuiBaseUrl: config.comfyui.baseUrl, comfyuiEngine: encodeEngineRef(config.comfyui.engine),
});
function serialize(changed: DeepPartial<ExtraDraft>): Partial<ServiceSettings> {
  const { azureEndpoint, azureKey, imageModels, ttsModels, ttsModelFamilies, breezeTtsEngine, comfyuiEngine, ...rest } = changed;
  return { ...rest,
    ...(ttsModelFamilies !== undefined ? { ttsModelFamilies: Object.fromEntries(Object.entries(ttsModelFamilies).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) } : {}),
    ...(azureEndpoint !== undefined ? { foundryImageEndpoint: azureEndpoint } : {}),
    ...(azureKey !== undefined ? { foundryImageKey: azureKey } : {}),
    ...(imageModels !== undefined ? { imageModels: splitModels(imageModels) } : {}),
    ...(ttsModels !== undefined ? { ttsModels: splitModels(ttsModels) } : {}),
    ...(breezeTtsEngine !== undefined ? { breezeTtsEngine: decodeEngineRef(breezeTtsEngine) } : {}),
    ...(comfyuiEngine !== undefined ? { comfyuiEngine: decodeEngineRef(comfyuiEngine) } : {}),
  };
}
const EXTRA_SETTINGS = {
  [EXTRA_PROVIDER.azureFoundry]: {
    template: SETTINGS_TEMPLATE.connection, description: 'One endpoint and key are shared by image generation and OpenAI-compatible TTS, independently of Azure LLM.',
    configured: (config: ServicesConfig) => config.azure.configured,
    pingInput: (draft: ExtraDraft) => ({ foundryImageEndpoint: draft.azureEndpoint, foundryImageKey: draft.azureKey }),
  },
  [EXTRA_PROVIDER.azureSpeech]: {
    template: SETTINGS_TEMPLATE.connection, description: 'Native Azure Speech voices and SSML synthesis. This connection is separate from Azure OpenAI / Foundry.',
    configured: (config: ServicesConfig) => config.azureSpeech.configured,
    pingInput: (draft: ExtraDraft) => ({ azureSpeechRegion: draft.azureSpeechRegion, azureSpeechKey: draft.azureSpeechKey }),
  },
  [EXTRA_PROVIDER.breezeTts]: {
    template: SETTINGS_TEMPLATE.connection, description: 'Private native voice-design service. Research / non-commercial use only.',
    configured: (config: ServicesConfig) => config.breezeTts?.configured === true,
    pingInput: (draft: ExtraDraft) => (draft.breezeTtsEngine
      ? { breezeTtsEngine: decodeEngineRef(draft.breezeTtsEngine) }
      : { breezeTtsEngine: null, breezeTtsBaseUrl: draft.breezeTtsBaseUrl }),
  },
  [EXTRA_PROVIDER.comfyui]: {
    template: SETTINGS_TEMPLATE.connection, description: 'Workflow service and Engine-backed model-store and plugin operations.',
    configured: (config: ServicesConfig) => config.comfyui.configured,
    pingInput: (draft: ExtraDraft) => (draft.comfyuiEngine
      ? { comfyuiEngine: decodeEngineRef(draft.comfyuiEngine) }
      : { comfyuiEngine: null, comfyuiBaseUrl: draft.comfyuiBaseUrl }),
  },
} satisfies Record<ExtraProvider, {
  template: typeof SETTINGS_TEMPLATE.connection;
  description: string;
  configured: (config: ServicesConfig) => boolean;
  pingInput: (draft: ExtraDraft) => Partial<ServiceSettings>;
}>;

export function ServiceCatalog({ active = true }: { active?: boolean }) {
  const [config, setConfig] = useState<ServicesConfig | null>(null);
  const draft = useSettingsDraft(emptyDraft());
  const { azureEndpoint, azureKey, azureSpeechRegion, azureSpeechKey, breezeTtsBaseUrl, breezeTtsEngine, imageModels, ttsModels, ttsModelFamilies,
    comfyuiBaseUrl, comfyuiEngine } = draft.current;
  const [readState, setReadState] = useState<ReadState>({});
  const [retry, setRetry] = useState(0);
  const setField = <K extends keyof ExtraDraft>(key: K) => (value: ExtraDraft[K] | ((previous: ExtraDraft[K]) => ExtraDraft[K])) => {
    draft.update(current => ({ ...current, [key]: typeof value === 'function' ? value(current[key]) : value }));
  };
  const setAzureEndpoint = setField('azureEndpoint'), setAzureKey = setField('azureKey'), setAzureSpeechRegion = setField('azureSpeechRegion');
  const setAzureSpeechKey = setField('azureSpeechKey'), setBreezeTtsBaseUrl = setField('breezeTtsBaseUrl'), setBreezeTtsEngine = setField('breezeTtsEngine');
  const setImageModels = setField('imageModels'), setTtsModels = setField('ttsModels'), setTtsModelFamilies = setField('ttsModelFamilies');
  const setComfyUIBaseUrl = setField('comfyuiBaseUrl'), setComfyUIEngine = setField('comfyuiEngine');
  const [busy, setBusy] = useState(false);
  const [pinging, setPinging] = useState<ExtraProvider | null>(null);
  const [pingResults, setPingResults] = useState<ProviderPingResult[]>([]);
  const applying = useRef(false);
  const pingOwner = useRef(false);
  const pingRevision = useRef(0);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function ttsFamily(model: string): string {
    return Object.hasOwn(ttsModelFamilies, model) ? ttsModelFamilies[model]
      : ['gpt-4o-mini-tts', 'tts-1', 'tts-1-hd'].includes(model) ? model : 'unknown';
  }

  useEffect(() => {
    if (!active || config) return;
    let disposed = false;
    void api.services().then(next => {
      if (!disposed) { setConfig(next); draft.reset(fromConfig(next)); setReadState(readSucceeded()); }
    }).catch(error => { if (!disposed) setReadState(previous => readFailed(previous, error)); });
    return () => { disposed = true; pingRevision.current++; };
  }, [active, config, draft.reset, retry]);

  async function apply() {
    if (applying.current || !draft.dirty) return;
    applying.current = true; setBusy(true); setMessage('');
    const submitted = draft.changedSettings;
    try {
      const next = await api.saveServices(serialize(submitted));
      setConfig(next); draft.acknowledge(submitted, fromConfig(next));
      setMessage('Applied'); setError(''); notifyCatalogChanged();
    } catch (error) { setError(error instanceof Error ? error.message : 'Could not save settings.'); }
    finally { applying.current = false; setBusy(false); }
  }
  async function ping(provider: ExtraProvider) {
    if (pingOwner.current) return;
    pingOwner.current = true; setPinging(provider); setPingResults([]); setMessage('');
    const request = ++pingRevision.current;
    try {
      const checked = await api.pingProvider(provider, EXTRA_SETTINGS[provider].pingInput(draft.current));
      if (request === pingRevision.current) { setPingResults(checked.results); setError(''); }
    } catch { if (request === pingRevision.current) setError('Could not complete the connection check.'); }
    finally { pingOwner.current = false; setPinging(null); }
  }
  function clearPing() { pingRevision.current++; setPingResults([]); setMessage(''); }
  const engineMedia = config?.engineMediaServices ?? [];
  const breezeOptions = engineMedia.filter((service) => service.kind === 'breeze-tts');
  const comfyOptions = engineMedia.filter((service) => service.kind === 'comfyui');
  const selectedComfyEngine = comfyOptions.find((service) => encodeEngineRef(service) === comfyuiEngine);
  const comfyuiOpsAvailable = comfyuiEngine ? (selectedComfyEngine ? selectedComfyEngine.ops : config?.comfyuiOps.configured === true) : false;
  const sections: Record<ExtraProvider, ReactNode> = {
    [EXTRA_PROVIDER.azureFoundry]: <>
      <label>Foundry endpoint <span className={adminUI.mutedSmall}>shared by image and OpenAI-compatible TTS</span>
        <input disabled={!config} aria-label="Foundry endpoint (shared by image and OpenAI-compatible TTS)" value={azureEndpoint} onChange={(event) => { setAzureEndpoint(event.target.value); clearPing(); }} placeholder="https://…/openai/v1" /></label>
      <label>Foundry API key
        <SecretInput label="Foundry API key" value={azureKey} disabled={!config}
          onChange={(event) => { setAzureKey(event.target.value); clearPing(); }} /></label>
      <label>Image model deployments <span className={adminUI.mutedSmall}>comma separated · first model is the default</span>
        <input disabled={!config} aria-label="Image model deployments" value={imageModels} onChange={(event) => setImageModels(event.target.value)} placeholder="gpt-image-2.5-flare, gpt-image-2" /></label>
      <label>TTS model deployments <span className={adminUI.mutedSmall}>comma separated · first model is the default</span>
        <input disabled={!config} aria-label="TTS model deployments" value={ttsModels} onChange={(event) => setTtsModels(event.target.value)} placeholder="gpt-4o-mini-tts, tts-1, tts-1-hd" /></label>
      <p className={adminUI.mutedSmall}>Declare the underlying model family for each deployment. Unknown families use manual voices without instructions.</p>
      {splitModels(ttsModels).map((model) => <label key={model}>{model} model family
        <select disabled={!config} aria-label={`Model family for ${model}`} value={ttsFamily(model)} onChange={(event) => setTtsModelFamilies((current) => ({ ...current, [model]: event.target.value }))}>
          <option value="unknown">Unknown / manual voice</option><option value="gpt-4o-mini-tts">gpt-4o-mini-tts · instructions</option><option value="tts-1">tts-1</option><option value="tts-1-hd">tts-1-hd</option>
        </select></label>)}
    </>,
    [EXTRA_PROVIDER.azureSpeech]: <>
      <label>Azure Speech region <span className={adminUI.mutedSmall}>for example eastus or chinaeast2</span><input disabled={!config} aria-label="Azure AI Speech region" value={azureSpeechRegion} onChange={(event) => { setAzureSpeechRegion(event.target.value); clearPing(); }} placeholder="eastus" /></label>
      <label>Azure Speech subscription key
        <SecretInput label="Azure AI Speech key" value={azureSpeechKey} disabled={!config}
          onChange={(event) => { setAzureSpeechKey(event.target.value); clearPing(); }} /></label>
    </>,
    [EXTRA_PROVIDER.breezeTts]: <>
      <label>Breeze TTS connection
        <select disabled={!config} aria-label="Breeze TTS connection" value={breezeTtsEngine} onChange={(event) => { setBreezeTtsEngine(event.target.value); clearPing(); }}>
          <option value="">Direct URL</option>
          {breezeOptions.map((service) => <option key={encodeEngineRef(service)} value={encodeEngineRef(service)}>{service.deviceName} · {service.serviceName}</option>)}
          {breezeTtsEngine && !breezeOptions.some((service) => encodeEngineRef(service) === breezeTtsEngine) && (
            <option value={breezeTtsEngine}>Offline Engine ({decodeEngineRef(breezeTtsEngine)?.serviceId ?? breezeTtsEngine})</option>
          )}
        </select>
      </label>
      {breezeTtsEngine ? (
        <p className={adminUI.mutedSmall}>Routed over the paired Engine data plane. If the Engine is offline, requests fail closed without falling back to a direct URL.</p>
      ) : (
        <>
          <label>Breeze TTS base URL<input disabled={!config} aria-label="Breeze TTS base URL" value={breezeTtsBaseUrl} onChange={(event) => { setBreezeTtsBaseUrl(event.target.value); clearPing(); }} placeholder="http://private-host:7860" /></label>
          <p className={adminUI.mutedSmall}>Use an origin reachable from the Hub, not the browser. Apply takes effect without restarting. Clear the URL to disable.</p>
        </>
      )}
    </>,
    [EXTRA_PROVIDER.comfyui]: <>
      <label>ComfyUI connection
        <select disabled={!config} aria-label="ComfyUI connection" value={comfyuiEngine} onChange={(event) => { setComfyUIEngine(event.target.value); clearPing(); }}>
          <option value="">Direct URL</option>
          {comfyOptions.map((service) => <option key={encodeEngineRef(service)} value={encodeEngineRef(service)}>{service.deviceName} · {service.serviceName}{service.ops ? ' (Ops)' : ''}</option>)}
          {comfyuiEngine && !comfyOptions.some((service) => encodeEngineRef(service) === comfyuiEngine) && (
            <option value={comfyuiEngine}>Offline Engine ({decodeEngineRef(comfyuiEngine)?.serviceId ?? comfyuiEngine})</option>
          )}
        </select>
      </label>
      {comfyuiEngine ? (
        <div className={adminUI.extraSectionHead}><div><h4>Built-in ComfyUI Ops</h4><p>Model store and plugin operations run inside the paired Engine daemon.</p></div>
          <div className={adminUI.extraSectionTools}><span className={`${adminUI.extraState} ${adminUI.statusBadge} ${!config ? adminUI.statusBadgeWarning : comfyuiOpsAvailable ? adminUI.statusBadgeOk : adminUI.statusBadgeDisabled}`}>{!config ? 'Unknown' : comfyuiOpsAvailable ? 'Available' : 'Unavailable'}</span></div></div>
      ) : (
        <>
          <label>ComfyUI base URL<input disabled={!config} aria-label="ComfyUI base URL" value={comfyuiBaseUrl} onChange={(event) => { setComfyUIBaseUrl(event.target.value); clearPing(); }} placeholder="http://127.0.0.1:8188" /></label>
          <p className={adminUI.mutedSmall}>Direct URL provides workflow execution only. Model-store and plugin Ops require a paired Engine service.</p>
        </>
      )}
    </>,
  };

  return <>
    {error && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}
    {message && <div className={adminUI.successBox}>{message}</div>}
    <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}><div><h2>Extra providers</h2><p className={adminUI.sectionCaption}>Manage connections and model catalogs for Extra providers.</p></div>
      <div className={adminUI.sectionActions}>
        {readState.error && <Button variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>Retry</Button>}
        <Button variant="primary" onClick={apply} disabled={busy || !config || !draft.dirty}>{busy ? 'Waiting…' : 'Apply'}</Button></div></div>
    <div className={`${adminUI.extraForm} ${adminUI.extraFormWide}`}>{EXTRA_DISPLAY_ORDER.map((provider) => <section className={`${adminUI.extraSection} ${adminUI.providerConfigBlock}`} data-extra-provider={provider} key={provider}><ConnectionTemplate title={EXTRA_PROVIDER_NAMES[provider]} description={EXTRA_SETTINGS[provider].description}
        tools={<><span className={`${adminUI.extraState} ${adminUI.statusBadge} ${!config ? adminUI.statusBadgeWarning : EXTRA_SETTINGS[provider].configured(config) ? adminUI.statusBadgeOk : adminUI.statusBadgeDisabled}`}>{!config ? 'Unknown' : EXTRA_SETTINGS[provider].configured(config) ? 'Configured' : 'Not configured'}</span>
          <Button variant="outline" size="sm" onClick={() => void ping(provider)} disabled={!config || pinging !== null}>{pinging === provider ? 'Pinging…' : 'Ping'}</Button></>}>
        {sections[provider]}<ProviderPingResults results={pingResults.filter(row => row.provider === provider)} />
      </ConnectionTemplate></section>)}</div>
  </>;
}
