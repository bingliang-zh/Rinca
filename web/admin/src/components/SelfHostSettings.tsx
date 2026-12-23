import { useEffect, useRef, useState } from 'react';
import adminUI from '../adminUI.module.css';
import { Button, Modal, notifyCatalogChanged, PingButton, SecretInput } from '@hub/shared';
import { api, type ProviderPingResult, type SelfHostEndpointInfo } from '../api';
import { readProviderDiagnosticsCache } from '../providerCache';
import { useSettingsDraft } from '../useSettingsDraft';
import { confirmDiscardChanges } from '../unsavedChanges';
import { ProviderPingResults } from './ProviderPingResults';
import styles from './SelfHostSettings.module.css';
import { ReadIndicator, readFailed, readSucceeded, type ReadState } from './common/ReadIndicator';

interface EndpointDraft { name: string; baseUrl: string; apiKey: string; }
const empty = (): EndpointDraft => ({ name: '', baseUrl: '', apiKey: '' });

export function SelfHostSettings({ onClose, onChanged }: { onClose: () => void; onChanged: () => Promise<void> }) {
  const [endpoints, setEndpoints] = useState<SelfHostEndpointInfo[]>(() =>
    readProviderDiagnosticsCache().find(row => row.id === 'self-host')?.endpoints ?? []);
  const [editing, setEditing] = useState<SelfHostEndpointInfo | 'new' | null>(null);
  const draft = useSettingsDraft(empty());
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  const [readState, setReadState] = useState<ReadState>({});
  const [retry, setRetry] = useState(0);
  const [results, setResults] = useState<ProviderPingResult[]>([]);
  const generation = useRef(0);
  useEffect(() => {
    const request = ++generation.current;
    void api.selfHostEndpoints().then(rows => { if (request === generation.current) { setEndpoints(rows); setReadState(readSucceeded()); } })
      .catch(error => { if (request === generation.current) setReadState(previous => readFailed(previous, error)); });
    return () => { generation.current++; };
  }, [retry]);
  const refresh = async () => {
    setEndpoints(await api.selfHostEndpoints());
    setReadState(readSucceeded());
    notifyCatalogChanged({ local: false });
    await onChanged();
  };
  const closeEditor = () => {
    if (!busy && confirmDiscardChanges(draft.dirty)) { setEditing(null); draft.reset(empty()); setResults([]); }
  };
  const openEditor = (endpoint: SelfHostEndpointInfo | 'new') => {
    setResults([]); setError('');
    draft.reset(endpoint === 'new' ? empty() : { name: endpoint.name, baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey ?? '' });
    setEditing(endpoint);
  };
  const action = async (run: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true);
    const request = generation.current;
    try { await run(); if (request === generation.current) setError(''); }
    catch (error) { if (request === generation.current) setError(error instanceof Error ? error.message : 'Endpoint action failed.'); }
    finally { inFlight.current = false; if (request === generation.current) setBusy(false); }
  };
  const save = () => action(async () => {
    if (!editing || (editing !== 'new' && editing.legacy)) return;
    const submitted = draft.current;
    const body = { name: submitted.name, baseUrl: submitted.baseUrl, enabled: true, apiKey: submitted.apiKey };
    try {
      if (editing === 'new') await api.createSelfHostEndpoint(body);
      else await api.updateSelfHostEndpoint(editing.id, body);
    } catch (failure) {
      // Keep the editor open with the draft intact so the Admin can correct or
      // retry a rejected endpoint without retyping connection settings.
      throw failure;
    }
    setEditing(null); draft.reset(empty()); await refresh();
  });
  const ping = (endpoint?: SelfHostEndpointInfo) => action(async () => {
    const checked = endpoint ? await api.pingSavedSelfHostEndpoint(endpoint.id)
      : await api.pingSelfHostEndpoint({ ...draft.current, ...(editing && editing !== 'new' ? { id: editing.id } : {}) });
    setResults([checked]);
    if (endpoint) await refresh();
  });
  const remove = (endpoint: SelfHostEndpointInfo) => {
    if (!window.confirm(`Delete endpoint "${endpoint.name}"?`)) return;
    void action(async () => { await api.deleteSelfHostEndpoint(endpoint.id); await refresh(); });
  };
  const selected = editing && editing !== 'new' ? editing : null;
  return <>
    <Modal open onClose={() => { if (!busy && !editing) onClose(); }} title="Self-host"
      actions={<Button variant="outline" onClick={onClose} disabled={busy || !!editing}>Close</Button>}>
      <div className={styles.manager}>
        {error && !editing && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}
        <div className={styles.head}><p className={adminUI.formNote} data-admin-form-note>Manage local endpoints. Ping refreshes models and capabilities without generating a response.</p>
          <ReadIndicator label="Self-host endpoints" state={readState} />
          {readState.error && <Button variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>Retry</Button>}
          <Button variant="primary" size="sm" disabled={busy} onClick={() => openEditor('new')}>Add endpoint</Button></div>
        <div className={styles.list}>{endpoints.map(endpoint => <div className={styles.row} key={endpoint.id}>
          <div className={styles.copy}><strong>{endpoint.name}</strong><code>{endpoint.baseUrl}</code>
            <span className={adminUI.mutedSmall}>{endpoint.hasApiKey ? 'Key set' : 'No key'}{endpoint.legacy ? ' · environment fallback' : ''}</span></div>
          <span data-admin-extra-state className={`${adminUI.extraState} ${endpoint.enabled && endpoint.discoveryState === 'ready' ? adminUI.extraStateOk : adminUI.extraStateWarn}`}>
            {!endpoint.enabled ? 'Disabled' : endpoint.discoveryState === 'ready' ? 'Ready' : endpoint.discoveryState === 'empty' ? 'Empty' : endpoint.discoveryState === 'offline' ? 'Offline' : 'Needs ping'}</span>
          <div className={styles.actions}>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void ping(endpoint)}>{busy ? 'Pinging…' : 'Ping'}</Button>
            {!endpoint.parentEndpointId && <Button variant="outline" size="sm" disabled={busy} onClick={() => openEditor(endpoint)}>Settings</Button>}
            {!endpoint.parentEndpointId && !endpoint.legacy && <Button variant="danger" size="sm" disabled={busy} onClick={() => remove(endpoint)}>Delete</Button>}
          </div>
        </div>)}</div>
        {!endpoints.length && readState.checkedAt && <p className={adminUI.emptyCell}>No self-host endpoints configured.</p>}
        {!editing && <ProviderPingResults results={results} />}
      </div>
    </Modal>
    <Modal open={!!editing} onClose={closeEditor} title={selected ? 'Self-host endpoint settings' : 'Add self-host endpoint'}
      actions={<><PingButton onPing={() => void ping()} busy={busy || !draft.current.baseUrl.trim()}
          tone={results.length === 0 ? undefined : results.every(result => result.ok) ? 'ok' : 'fail'} detail={results[0]?.detail} />
        <Button variant="outline" onClick={closeEditor} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={() => void save()} disabled={busy || !draft.dirty || !draft.current.name.trim() || !draft.current.baseUrl.trim() || !!selected?.legacy}>{busy ? 'Waiting…' : 'Apply'}</Button></>}>
      <div className={`${adminUI.extraForm} ${styles.editor}`}>
        {error && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}
        <p className={adminUI.formNote} data-admin-form-note>Prefer onboarding a device at <a href="/admin/hardware" target="_blank" rel="noreferrer">/admin/hardware</a>; this is the custom fallback. Ping checks this draft without saving. Apply saves it and updates available models.</p>
        <div className={adminUI.fieldStack}>
          <label><span className={adminUI.fieldLabel}>Name</span><input aria-label="Name" value={draft.current.name} disabled={busy || selected?.legacy}
            onChange={event => draft.update(current => ({ ...current, name: event.target.value }))} /></label>
          <label><span className={adminUI.fieldLabel}>Base URL</span><input aria-label="Base URL" value={draft.current.baseUrl} disabled={busy || selected?.legacy}
            onChange={event => draft.update(current => ({ ...current, baseUrl: event.target.value }))} /></label>
          <label><span className={adminUI.fieldLabel}>API key {selected?.hasApiKey ? '' : '(optional)'}</span>
            <SecretInput label="API key" value={draft.current.apiKey} disabled={busy || selected?.legacy}
              onChange={event => draft.update(current => ({ ...current, apiKey: event.target.value }))} /></label>
        </div>
        {selected?.legacy && <p className={adminUI.formNote} data-admin-form-note>This endpoint comes from environment variables. Add a new endpoint to manage it here.</p>}
      </div>
    </Modal>
  </>;
}
