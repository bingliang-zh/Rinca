import { useEffect, useState, useRef } from 'react';
import adminUI from '../adminUI.module.css';
import { Button, Modal, notifyCatalogChanged, watchCatalogChanges, formatLocalDateTime24 } from '@hub/shared';
import { api, type ProviderInfo, type ProviderPingResult, type ServicesConfig } from '../api';
import { allProviderDiagnostics } from '../dashboardModel';
import { readProviderDiagnosticsCache, writeProviderDiagnosticsCache } from '../providerCache';
import { LLM_PROVIDERS, type Provider } from '../../../../server/src/providerTypes';
import { ProviderDiagnostics } from '../components/ProviderDiagnostics';
import { ProviderSettings } from '../components/ProviderSettings';
import { ProviderPingResults } from '../components/ProviderPingResults';
import { JsonViewer } from '../components/JsonViewer';
import { useRefreshTask } from '../useRefreshTask';
import { ReadIndicator, readFailed, readSucceeded, type ReadState } from '../components/common/ReadIndicator';

export function LLMCatalog({ active = true }: { active?: boolean }) {
  const [providers, setProviders] = useState<ProviderInfo[]>(readProviderDiagnosticsCache);
  const [loading, setLoading] = useState(() => readProviderDiagnosticsCache().length === 0);
  const [readState, setReadState] = useState<ReadState>({});
  const [settings, setSettings] = useState<ProviderInfo | null>(null);
  const [results, setResults] = useState<ProviderPingResult[]>([]);
  const [pinging, setPinging] = useState(false);
  const [services, setServices] = useState<ServicesConfig | null>(null);
  const [defaultModel, setDefaultModel] = useState('');
  const [defaultModelBusy, setDefaultModelBusy] = useState(false);
  const [defaultModelError, setDefaultModelError] = useState('');
  const pingOwner = useRef(false);
  const [json, setJson] = useState<{ title: string; meta: string; value: unknown } | null>(null);
  const refresh = useRefreshTask('providers', async isCurrent => {
    try {
      const rows = await api.providers();
      if (!isCurrent()) return;
      setProviders(rows); writeProviderDiagnosticsCache(rows); setReadState(readSucceeded());
    } catch (error) { if (isCurrent()) setReadState(previous => readFailed(previous, error)); }
    finally { if (isCurrent()) setLoading(false); }
  });
  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  useEffect(() => active ? watchCatalogChanges(refresh) : undefined, [active, refresh]);
  useEffect(() => {
    if (!active || services) return;
    let disposed = false;
    void api.services().then(next => {
      if (disposed) return;
      setServices(next); setDefaultModel(next.defaultLlmModel ?? '');
    }).catch(() => { /* The selector stays empty until a later visit reloads it. */ });
    return () => { disposed = true; };
  }, [active, services]);
  const catalogModelIds = [...new Set(providers.flatMap(row => (row.available ? row.models ?? [] : []).map(model => model.id)))].sort();
  const savedDefault = services?.defaultLlmModel ?? '';
  const defaultModelSuggestions = savedDefault && !catalogModelIds.includes(savedDefault)
    ? [...catalogModelIds, savedDefault].sort() : catalogModelIds;
  const trimmedDefaultModel = defaultModel.trim();
  async function saveDefaultModel() {
    if (defaultModelBusy) return;
    setDefaultModelBusy(true); setDefaultModelError('');
    try {
      const next = await api.saveServices({ defaultLlmModel: trimmedDefaultModel });
      setServices(next); setDefaultModel(next.defaultLlmModel ?? '');
    } catch (error) {
      setDefaultModelError(error instanceof Error ? error.message : 'Could not save the default model.');
    } finally { setDefaultModelBusy(false); }
  }
  const ping = async () => {
    if (pingOwner.current) return;
    pingOwner.current = true; setPinging(true);
    try { setResults((await api.pingProviders('llm')).results); await refresh(); notifyCatalogChanged({ local: false }); }
    catch (error) { setReadState(previous => readFailed(previous, error)); }
    finally { pingOwner.current = false; setPinging(false); }
  };
  const visible = allProviderDiagnostics(providers);
  const knownSettings = settings && LLM_PROVIDERS.find(id => id === settings.id);
  return <>
    <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader} ${adminUI.providerDetailHeader}`}>
      <div className={adminUI.defaultModelControl} data-default-model-control>
        <input aria-label="Default LLM model" list="default-llm-model-options" autoComplete="off" spellCheck={false}
          disabled={!services || defaultModelBusy} placeholder="No default model"
          value={defaultModel} onChange={(event) => setDefaultModel(event.target.value)} />
        <datalist id="default-llm-model-options">
          {defaultModelSuggestions.map((id) => <option key={id} value={id} />)}
        </datalist>
        <Button variant="outline" size="sm" onClick={() => void saveDefaultModel()}
          disabled={!services || defaultModelBusy || trimmedDefaultModel === savedDefault}>{defaultModelBusy ? 'Saving…' : 'Apply'}</Button>
      </div>
      <div className={adminUI.sectionActions}><ReadIndicator label="Provider diagnostics" state={readState}
        tooltipText={`Updated: ${readState.checkedAt ? formatLocalDateTime24(readState.checkedAt) : '—'}`} />
        <Button variant="outline" size="sm" onClick={() => void ping()} disabled={pinging}>{pinging ? 'Pinging…' : 'Ping'}</Button>
      </div>
    </div>
    {defaultModelError && <div className={`error-box ${adminUI.errorBox}`}>{defaultModelError}</div>}
    <ProviderDiagnostics providers={visible} loading={loading} onOpenSettings={setSettings}
      onOpenJson={(title, meta, value) => setJson({ title, meta, value })} />
    <ProviderPingResults results={results} />
    {knownSettings && <ProviderSettings key={knownSettings} provider={knownSettings as Provider} onClose={() => setSettings(null)} onChanged={refresh} />}
    {settings && !knownSettings && <Modal open onClose={() => setSettings(null)} title="Provider settings"
      actions={<Button variant="outline" onClick={() => setSettings(null)}>Close</Button>}>
      <p>This version does not support settings for this provider.</p></Modal>}
    <Modal open={!!json} onClose={() => setJson(null)} title={json?.title ?? 'Upstream JSON'}
      actions={<><Button variant="outline" onClick={() => setJson(null)}>Close</Button><Button variant="primary" onClick={() => { if (json) void navigator.clipboard.writeText(JSON.stringify(json.value, null, 2)); }}>Copy JSON</Button></>}>
      {json && <div className={adminUI.modelJsonDialog}><div className={adminUI.modelJsonMeta}>{json.meta}</div><JsonViewer value={json.value} /></div>}
    </Modal>
  </>;
}
