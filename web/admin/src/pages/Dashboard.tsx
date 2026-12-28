import { useEffect, useMemo, useRef, useState, Fragment } from 'react';
import adminUI from '../adminUI.module.css';
import {
  PageBody,
  Button,
  Modal,
  DetailToggle,
  SortableTh,
  compare,
  nextSort,
  notifyCatalogChanged,
  watchCatalogChanges,
  fmtNum,
  fmtCost,
  formatLocalDateTime24,
  type SortState,
} from '@hub/shared';
import {
  api,
  type ApiKey,
  type ProviderInfo,
  type ProviderPingResult,
  type ComfyUIAdminStatus,
  type AdminPreflightJobSnapshot,
  type PreflightProfiles,
  type ServicesConfig,
  type StatsResponse,
} from '../api';
import { providerStatusEntries, providerStatusView, orderProviderDiagnostics, allProviderDiagnostics, extraProviderStatusEntries, tokenBreakdown, withDevReasoningMockData } from '../dashboardModel';
import { readProviderDiagnosticsCache, writeProviderDiagnosticsCache } from '../providerCache';
import { ProviderStatusSummary } from '../components/common/ProviderStatusSummary';
import { PreflightCoverageDialog, DEFAULT_PREFLIGHT_PROFILES, isPreflightProvider } from '../components/PreflightCoverageDialog';
import { PreflightSuite } from '../components/PreflightSuite';
import { preflightViewFromSnapshot } from '../preflightView';
import { useApiKeyNameVisibility } from '../apiKeyNameVisibility';
import { EXTRA_PROVIDER, EXTRA_DISPLAY_ORDER, type Provider, type ExtraProvider } from '../../../../server/src/providerTypes';
import type { PreflightProfile } from '../api';
import { useRefreshTask } from '../useRefreshTask';
import { useRuntime } from '../runtime';
import { confirmDiscardChanges, useUnsavedChanges } from '../unsavedChanges';
import { diffSettings, isSettingsPatchEmpty } from '../../../../server/src/settingsPatch';
import { ProviderPingResults } from '../components/ProviderPingResults';
import { ReadIndicator, readSucceeded, readFailed, type ReadState } from '../components/common/ReadIndicator';
import styles from './Dashboard.module.css';

function fmtDate(ts: number | null): string {
  return ts ? new Date(ts).toLocaleDateString() : '-';
}

function fmtProviderCheck(value: string | undefined): string {
  if (!value) return '-';
  return formatLocalDateTime24(value);
}

export function Dashboard() {
  const creating = useRef(false);
  const [createBusy, setCreateBusy] = useState(false);
  const settingsBaseline = useRef<object>({});
  const { displayName } = useApiKeyNameVisibility();
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [providers, setProviders] = useState<ProviderInfo[]>(() => readProviderDiagnosticsCache());
  const [providersLoading, setProvidersLoading] = useState(() => readProviderDiagnosticsCache().length === 0);
  const [error, setError] = useState<string | null>(null);
  const [providerActionAt, setProviderActionAt] = useState<string | undefined>();
  const [verifyResults, setVerifyResults] = useState<ProviderPingResult[] | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [preflightSnapshot, setPreflightSnapshot] = useState<AdminPreflightJobSnapshot | null>(null);
  const [preflightStartError, setPreflightStartError] = useState<string | null>(null);
  const [preflightCancelRequested, setPreflightCancelRequested] = useState(false);
  const [preflightRetryNodeId, setPreflightRetryNodeId] = useState<string | null>(null);
  const [preflightConfigOpen, setPreflightConfigOpen] = useState(false);
  const [preflightProfiles, setPreflightProfiles] = useState<Record<Provider, PreflightProfile>>(DEFAULT_PREFLIGHT_PROFILES);
  const [comfyuiStatus, setComfyUIStatus] = useState<ComfyUIAdminStatus | null>(null);
  const [servicesConfig, setServicesConfig] = useState<ServicesConfig | null>(null);

  // Modals
  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [expandedKeyId, setExpandedKeyId] = useState<string | null>(null);
  const [settingsKey, setSettingsKey] = useState<ApiKey | null>(null);
  const [settingsDraft, setSettingsDraft] = useState<{
    enabled: boolean;
    providers: Record<string, boolean>;
    extraProviders: Record<ExtraProvider, boolean>;
    capabilities: {
      'comfyui.plugins.manage': boolean;
      'comfyui.models.manage': boolean;
    };
  } | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const settingsFlight = useRef(false);
  const [pluginPermissionAcknowledged, setPluginPermissionAcknowledged] = useState(false);
  const { trustedLanMode: runtimeMode } = useRuntime();
  const trustedLanMode = runtimeMode === true;
  const [readStates, setReadStates] = useState<Record<string, ReadState>>({});
  const settingsDirty = !!settingsDraft && !isSettingsPatchEmpty(diffSettings(settingsBaseline.current, settingsDraft));
  useUnsavedChanges(settingsDirty || (createOpen && !createdKey && !!createName.trim()));
  const closeCreate = () => { if (!createBusy && confirmDiscardChanges(!!createName.trim())) { setCreateOpen(false); setCreateName(''); } };
  const closeSettings = () => { if (!settingsBusy && confirmDiscardChanges(settingsDirty)) { setSettingsKey(null); setSettingsDraft(null); setPluginPermissionAcknowledged(false); } };

  const visibleProviders = useMemo(() => allProviderDiagnostics(providers), [providers]);
  const visibleVerifyResults = verifyResults;
  const extraEntries = extraProviderStatusEntries(servicesConfig, comfyuiStatus);
  const preflightProviders = orderProviderDiagnostics(visibleProviders);
  const unsupportedPreflightProviders = preflightProviders.filter((provider) => !isPreflightProvider(provider.id));

  // Independent sort state for API keys. Usage-by-model owns its sort state in
  // the shared table component used by both admin and app.
  const [keySort, setKeySort] = useState<SortState>({ column: null, direction: null });

  const refresh = useRefreshTask('dashboard', async isCurrent => {
    const load = async <T,>(name: string, read: () => Promise<T>, accept: (data: T) => void, done?: () => void) => {
      try {
        const value = await read();
        if (isCurrent()) { accept(value); setReadStates(previous => ({ ...previous, [name]: readSucceeded() })); }
      } catch (error) { if (isCurrent()) setReadStates(previous => ({ ...previous, [name]: readFailed(previous[name] ?? {}, error) })); }
      finally { if (isCurrent()) done?.(); }
    };
    await Promise.all([
      load('providers', api.providers, rows => { setProviders(rows); writeProviderDiagnosticsCache(rows); }, () => setProvidersLoading(false)),
      load('stats', api.stats, data => setStats(withDevReasoningMockData(data, import.meta.env.DEV)), () => setStatsLoading(false)),
      load('keys', api.listKeys, setKeys, () => setKeysLoading(false)),
      load('comfyui', api.comfyuiStatus, setComfyUIStatus),
      load('services', api.services, setServicesConfig),
    ]);
  });
  const pollLive = useRefreshTask('dashboard-live', async isCurrent => {
    const load = async <T,>(name: string, read: () => Promise<T>, accept: (data: T) => void) => {
      try {
        const value = await read();
        if (isCurrent()) { accept(value); setReadStates(previous => ({ ...previous, [name]: readSucceeded() })); }
      } catch (error) { if (isCurrent()) setReadStates(previous => ({ ...previous, [name]: readFailed(previous[name] ?? {}, error) })); }
    };
    await Promise.all([
      load('providers', api.providers, rows => { setProviders(rows); writeProviderDiagnosticsCache(rows); }),
      load('stats', api.stats, data => setStats(withDevReasoningMockData(data, import.meta.env.DEV))),
      load('comfyui', api.comfyuiStatus, setComfyUIStatus),
    ]);
  });
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const run = () => { if (document.visibilityState !== 'hidden') void pollLive().catch(() => {}); };
    const timer = window.setInterval(run, 30_000);
    document.addEventListener('visibilitychange', run);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', run); };
  }, [pollLive]);
  useEffect(() => watchCatalogChanges(refresh, { periodic: false }), [refresh]);
  useEffect(() => {
    let disposed = false;
    let stopWatching: (() => void) | null = null;
    let reconnectTimer: number | null = null;
    let reconnectAttempt = 0;

    const applySnapshot = (next: AdminPreflightJobSnapshot) => {
      if (disposed) return;
      reconnectAttempt = 0;
      setPreflightSnapshot((current) => !current || next.revision >= current.revision ? next : current);
      // Snapshot profiles describe the persisted run; keep the dialog draft local
      // so a late GET/WebSocket update cannot reset the Admin's selection.
      setPreflightStartError(null);
    };
    const readSnapshot = async () => {
      try {
        applySnapshot(await api.preflight());
      } catch {
        // The ordinary Admin API auth boundary handles redirects. A reconnect
        // keeps retrying without ever creating a replacement job.
      }
    };
    const connect = () => {
      if (disposed) return;
      stopWatching = api.watchPreflight(applySnapshot, () => {
        stopWatching = null;
        if (disposed) return;
        void readSnapshot().finally(() => {
          if (disposed) return;
          const delay = Math.min(1_000 * (2 ** reconnectAttempt), 10_000);
          reconnectAttempt += 1;
          reconnectTimer = window.setTimeout(connect, delay);
        });
      });
    };

    void readSnapshot();
    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      stopWatching?.();
    };
  }, []);
  async function handleCreate() {
    const name = createName.trim();
    if (!name || creating.current) return;
    creating.current = true; setCreateBusy(true);
    try {
      const r = await api.createKey(name);
      setCreatedKey(r.key);
      setCreateName('');
      refresh();
    } catch (e: any) { setError(e?.message ?? String(e)); }
    finally { creating.current = false; setCreateBusy(false); }
  }

  function openSettings(k: ApiKey) {
    setSettingsKey(k);
    const initial = {
      enabled: k.enabled,
      providers: { ...k.providers, ...Object.fromEntries(visibleProviders.map((provider) => [provider.id, k.providers?.[provider.id] !== false])) },
      extraProviders: Object.fromEntries(EXTRA_DISPLAY_ORDER.map((id) => [id, k.extraProviders?.[id] !== false])) as Record<ExtraProvider, boolean>,
      capabilities: {
        'comfyui.plugins.manage': k.capabilities?.['comfyui.plugins.manage'] === true,
        'comfyui.models.manage': k.capabilities?.['comfyui.models.manage'] !== false,
      },
    };
    settingsBaseline.current = initial; setSettingsDraft(initial);
    setPluginPermissionAcknowledged(false);
  }

  async function applySettings() {
    if (!settingsKey || !settingsDraft || settingsFlight.current || runtimeMode === null) return;
    settingsFlight.current = true;
    setSettingsBusy(true);
    try {
      await api.patchKey(settingsKey.id, diffSettings(settingsBaseline.current, settingsDraft));
      setSettingsKey(null);
      setSettingsDraft(null);
      setPluginPermissionAcknowledged(false);
      await refresh();
    } catch (e: any) { setError(e?.message ?? String(e)); }
    finally { settingsFlight.current = false; setSettingsBusy(false); }
  }

  const pingOwner = useRef(false);
  async function pingProviders() {
    if (pingOwner.current) return;
    pingOwner.current = true; setVerifying(true);
    try {
      setVerifyResults((await api.pingProviders()).results);
      await refresh(); notifyCatalogChanged({ local: false });
      setProviderActionAt(new Date().toISOString()); setError(null);
    } catch (error) { setReadStates(previous => ({ ...previous, providers: readFailed(previous.providers ?? {}, error) })); }
    finally { pingOwner.current = false; setVerifying(false); }
  }

  async function runPreflight(preflightProfiles: Record<Provider, PreflightProfile>) {
    if (preflightSnapshot?.phase === 'running' || providersLoading || preflightProviders.length === 0 || unsupportedPreflightProviders.length > 0) return;
    setPreflightConfigOpen(false);
    setPreflightStartError(null);
    setPreflightCancelRequested(false);
    try {
      const profiles: PreflightProfiles = {};
      for (const provider of preflightProviders) {
        if (isPreflightProvider(provider.id)) profiles[provider.id] = preflightProfiles[provider.id];
      }
      const next = await api.startPreflight(profiles);
      setPreflightSnapshot((current) => !current || next.revision >= current.revision ? next : current);
    } catch (preflightFailure) {
      setPreflightStartError(preflightFailure instanceof Error ? preflightFailure.message : String(preflightFailure));
    }
  }

  async function cancelPreflight() {
    if (preflightSnapshot?.phase !== 'running' || preflightCancelRequested) return;
    setPreflightCancelRequested(true);
    setPreflightStartError(null);
    try {
      const next = await api.cancelPreflight();
      setPreflightSnapshot((current) => !current || next.revision >= current.revision ? next : current);
    } catch (cancelFailure) {
      setPreflightStartError(cancelFailure instanceof Error ? cancelFailure.message : String(cancelFailure));
    } finally {
      setPreflightCancelRequested(false);
    }
  }

  async function retryPreflight(nodeId: string) {
    if (preflightSnapshot?.phase === 'running' || preflightRetryNodeId !== null) return;
    setPreflightRetryNodeId(nodeId);
    setPreflightStartError(null);
    try {
      const next = await api.retryPreflight(nodeId);
      setPreflightSnapshot((current) => !current || next.revision >= current.revision ? next : current);
    } catch (retryFailure) {
      setPreflightStartError(retryFailure instanceof Error ? retryFailure.message : String(retryFailure));
    } finally {
      setPreflightRetryNodeId(null);
    }
  }

  async function handleDelete(k: ApiKey) {
    if (!confirm(`Delete API key "${displayName(k.name)}"? This is irreversible.`)) return;
    try { await api.deleteKey(k.id); refresh(); }
    catch (e: any) { setError(e?.message ?? String(e)); }
  }

  // Sorted API-keys rows. Natural order = backend order from listKeys().
  // We project each key into a flat row so headers (incl. aggregates from stats)
  // can sort cleanly.
  type KeyRow = {
    key: ApiKey;
    totalIn: number;
    totalOut: number;
    totalCacheR: number;
    totalCacheW: number;
    totalTokens: number;
    cost: number;
    models: StatsResponse['keys'][number]['models'];
  };
  const keyRows: KeyRow[] = useMemo(() => keys.map((k) => {
    const ks = stats?.keys?.find((s) => s.id === k.id);
    const models = ks?.models ?? [];
    return {
      key: k,
      totalIn: models.reduce((s, m) => s + (m.inputTokens || 0), 0),
      totalOut: models.reduce((s, m) => s + (m.outputTokens || 0), 0),
      totalCacheR: models.reduce((s, m) => s + (m.cacheReadTokens || 0), 0),
      totalCacheW: models.reduce((s, m) => s + (m.cacheWriteTokens || 0), 0),
      totalTokens: models.reduce((s, m) => s + tokenBreakdown(m).total, 0),
      cost: ks?.costUsd ?? 0,
      models,
    };
  }), [keys, stats?.keys]);

  const sortedKeyRows = useMemo(() => {
    if (!keySort.column || !keySort.direction) return keyRows;
    const dir = keySort.direction;
    const col = keySort.column;
    return [...keyRows].sort((a, b) => {
      let av: unknown, bv: unknown;
      switch (col) {
        case 'name':       av = a.key.name; bv = b.key.name; break;
        case 'keyPrefix':  av = a.key.keyPrefix; bv = b.key.keyPrefix; break;
        case 'lastUsedAt': av = a.key.lastUsedAt; bv = b.key.lastUsedAt; break;
        case 'totalTokens':av = a.totalTokens; bv = b.totalTokens; break;
        case 'cost':       av = a.cost; bv = b.cost; break;
        default:           av = 0; bv = 0;
      }
      return compare(av, bv, dir);
    });
  }, [keyRows, keySort]);
  const preflight = useMemo(
    () => preflightViewFromSnapshot(preflightSnapshot),
    [preflightSnapshot],
  );

  return (
    <PageBody isDocument={false}>
      {error && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}

      <PreflightSuite
        running={preflight.running}
        cancelled={preflight.cancelled}
        hasRun={preflight.hasRun}
        nodes={preflight.nodes}
        report={preflight.report}
        error={preflightStartError ?? preflight.error}
        startedAt={preflight.startedAt}
        onRun={() => setPreflightConfigOpen(true)}
        retryingNodeId={preflightRetryNodeId}
        onRetry={(nodeId) => void retryPreflight(nodeId)}
        cancelRequested={preflightCancelRequested}
        onCancel={() => void cancelPreflight()}
      />

      <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}>
        <div><h2>Provider Status</h2><p className={adminUI.sectionCaption}>Manage provider connections in Providers and review usage in Usage.</p><div className={adminUI.providerCheckTime}>Last checked {providersLoading ? <span className={adminUI.adminLoading}>Loading…</span> : fmtProviderCheck(providerActionAt ?? visibleProviders.map((provider) => provider.lastCheckedAt).filter(Boolean).sort().at(-1))}</div></div>
        <div className={adminUI.sectionActions}>
          <ReadIndicator state={readStates.providers ?? {}} label="Provider diagnostics" />
          <Button variant="outline" size="sm" onClick={pingProviders} disabled={verifying} title="Ping all providers">{verifying ? 'Pinging…' : 'Ping'}</Button>
        </div>
      </div>
      <div className={styles.providerGroup} data-provider-group role="group" aria-label="LLM provider status"><div className={adminUI.settingsGroupLabel}>LLM</div>
        <ProviderStatusSummary entries={providerStatusEntries(visibleProviders)} loading={providersLoading} />
      </div>
      <div className={styles.providerGroup} data-provider-group role="group" aria-label="Extra provider status"><div className={adminUI.settingsGroupLabel}>Extra</div>
        <ProviderStatusSummary entries={extraEntries} />
      </div>
      {visibleVerifyResults && <ProviderPingResults results={visibleVerifyResults} />}

      <div className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader}`}>
        <h2>API Keys</h2>
        <Button variant="primary" onClick={() => setCreateOpen(true)}>New Key</Button>
      </div>
      <table>
        <thead>
          <tr>
            <SortableTh column="name"        label="Name"       sort={keySort} onSort={(c) => setKeySort((p) => nextSort(p, c))} />
            <SortableTh column="keyPrefix"   label="Prefix"     sort={keySort} onSort={(c) => setKeySort((p) => nextSort(p, c))} />
            <SortableTh column="lastUsedAt"  label="Last Used"  sort={keySort} onSort={(c) => setKeySort((p) => nextSort(p, c))} />
            <SortableTh column="totalTokens" label="Tokens"     sort={keySort} onSort={(c) => setKeySort((p) => nextSort(p, c))} />
            <SortableTh column="cost"        label="Cost"       sort={keySort} onSort={(c) => setKeySort((p) => nextSort(p, c))} />
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {keysLoading ? (
            <tr><td colSpan={6} className={`${adminUI.emptyCell} ${adminUI.adminLoadingCell}`}><span className={adminUI.adminLoading}>Loading API keys…</span></td></tr>
          ) : sortedKeyRows.map(({ key: k, totalIn, totalOut, totalCacheR, totalCacheW, cost, models }) => {
            const expanded = expandedKeyId === k.id;
            return (
              <Fragment key={k.id}>
                <tr>
                  <td>
                    {displayName(k.name)}
                    {models.length > 0 && (
                      <DetailToggle expanded={expanded} onClick={() => setExpandedKeyId(expanded ? null : k.id)} />
                    )}
                  </td>
                  <td><code>{k.keyPrefix}…</code></td>
                  <td>{fmtDate(k.lastUsedAt)}</td>
                  <td>
                      <TokenMetric loading={statsLoading} row={{
                      inputTokens: totalIn,
                      outputTokens: totalOut,
                      cacheReadTokens: totalCacheR,
                      cacheWriteTokens: totalCacheW,
                    }} />
                  </td>
                  <td className={styles.costCell}>{statsLoading ? <span className={adminUI.adminLoading}>Loading…</span> : fmtCost(cost)}</td>
                  <td>
                    <Button variant="outline" size="sm" onClick={() => openSettings(k)}>Settings · {k.enabled ? 'On' : 'Off'}</Button>
                    <Button variant="danger" size="sm" onClick={() => handleDelete(k)}>Delete</Button>
                  </td>
                </tr>
                {expanded && models.map((m) => (
                  <tr key={`${k.id}-${m.model}`} className={styles.subRow}>
                    <td colSpan={2}><span className={styles.modelTag}>{m.model}</span></td>
                    <td>{fmtNum(m.requests)} req</td>
                    <td><TokenMetric loading={statsLoading} row={m} /></td>
                    <td className={styles.costCell}>{statsLoading ? <span className={adminUI.adminLoading}>Loading…</span> : fmtCost(m.costUsd)}</td>
                    <td />
                  </tr>
                ))}
              </Fragment>
            );
          })}
          {!keysLoading && sortedKeyRows.length === 0 && <tr><td colSpan={6} className={adminUI.emptyCell}>No API keys configured.</td></tr>}
        </tbody>
      </table>

      <PreflightCoverageDialog
        open={preflightConfigOpen}
        providers={preflightProviders}
        profiles={preflightProfiles}
        loading={providersLoading}
        onChange={(provider, profile) => setPreflightProfiles(current => ({ ...current, [provider]: profile }))}
        onClose={() => setPreflightConfigOpen(false)}
        onStart={() => void runPreflight(preflightProfiles)}
      />

      <Modal
        open={createOpen && !createdKey}
        onClose={closeCreate}
        title="Create API Key"
        actions={
          <>
            <Button variant="outline" onClick={closeCreate} disabled={createBusy}>Cancel</Button>
            <Button variant="primary" onClick={handleCreate} disabled={createBusy || !createName.trim()}>{createBusy ? 'Creating…' : 'Create'}</Button>
          </>
        }
      >
        <input
          autoFocus
          placeholder="Key name"
          disabled={createBusy}
          value={createName}
          onChange={(e) => setCreateName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') handleCreate(); }}
        />
      </Modal>

      <Modal
        open={!!createdKey}
        onClose={() => { setCreatedKey(null); setCreateOpen(false); }}
        title="API Key Created"
        actions={<Button variant="primary" className={styles.keyCreatedAction} onClick={() => { setCreatedKey(null); setCreateOpen(false); }}>I have copied the key</Button>}
      >
        <p className={styles.keyCreatedNotice}>
          Copy this key now. You won't be able to see it again.
        </p>
        <div className={styles.keyDisplay}>
          {createdKey}
          <div className={styles.copyRow}>
            <Button variant="outline" size="sm" onClick={() => navigator.clipboard.writeText(createdKey ?? '')}>Copy</Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!settingsKey && !!settingsDraft}
        onClose={closeSettings}
        title={`API key settings${settingsKey ? ` · ${displayName(settingsKey.name)}` : ''}`}
        actions={<><Button variant="outline" onClick={closeSettings} disabled={settingsBusy}>Cancel</Button><Button variant="primary" onClick={applySettings} disabled={settingsBusy || (!!settingsKey && !settingsKey.capabilities?.['comfyui.plugins.manage'] && settingsDraft?.capabilities['comfyui.plugins.manage'] === true && !pluginPermissionAcknowledged)}>{settingsBusy ? 'Waiting…' : 'Apply'}</Button></>}
      >
        {settingsDraft && <div className={adminUI.settingsList} data-admin-settings-list>
          <label className={styles.keyEnabledRow}><input type="checkbox" role="switch" aria-label="Key enabled" checked={settingsDraft.enabled} disabled={runtimeMode !== false} onChange={(e) => setSettingsDraft({ ...settingsDraft, enabled: e.target.checked })} /><span><strong>{settingsDraft.enabled ? 'enabled' : 'disabled'}</strong></span></label>
          {trustedLanMode && <p className={adminUI.formNote}>Authentication is disabled; all provider access and capabilities are granted.</p>}
          <div role="group" aria-label="LLM providers"><div className={adminUI.settingsGroupLabel}>LLM</div>
            <ProviderStatusSummary mode="access"
              entries={orderProviderDiagnostics(visibleProviders).map((provider) => {
                const status = providerStatusView(provider);
                return { key: provider.id, label: provider.name, tone: status.tone, stateLabel: status.stateLabel, detail: status.reasonLabel };
              })}
              loading={providersLoading} enabled={settingsDraft.enabled && runtimeMode === false}
              access={trustedLanMode ? {} : settingsDraft.providers}
              onAccessChange={(id, enabled) => setSettingsDraft({ ...settingsDraft, providers: { ...settingsDraft.providers, [id]: enabled } })}
            />
          </div>
          <div role="group" aria-label="Extra providers"><div className={adminUI.settingsGroupLabel}>Extra</div>
            <ProviderStatusSummary mode="access" entries={extraEntries} enabled={settingsDraft.enabled && runtimeMode === false}
              access={trustedLanMode ? {} : settingsDraft.extraProviders}
              onAccessChange={(id, enabled) => setSettingsDraft({ ...settingsDraft, extraProviders: { ...settingsDraft.extraProviders, [id]: enabled } })}
              childrenByProvider={{ [EXTRA_PROVIDER.comfyui]: <div className={styles.comfyPermissionCard}>
                <label className={styles.comfyPermissionRow}><span>Models</span><input type="checkbox" role="switch" aria-label="Manage shared ComfyUI models"
                  checked={trustedLanMode || settingsDraft.capabilities['comfyui.models.manage']}
                  disabled={runtimeMode !== false || !settingsDraft.enabled || !settingsDraft.extraProviders[EXTRA_PROVIDER.comfyui]}
                  onChange={(event) => setSettingsDraft({ ...settingsDraft, capabilities: { ...settingsDraft.capabilities, 'comfyui.models.manage': event.target.checked } })} /></label>
                <label className={styles.comfyPermissionRow}><span>Plugins</span><input type="checkbox" role="switch" aria-label="Manage shared ComfyUI plugins"
                  checked={trustedLanMode || settingsDraft.capabilities['comfyui.plugins.manage']}
                  disabled={runtimeMode !== false || !settingsDraft.enabled || !settingsDraft.extraProviders[EXTRA_PROVIDER.comfyui]}
                  onChange={(event) => { setSettingsDraft({ ...settingsDraft, capabilities: { ...settingsDraft.capabilities, 'comfyui.plugins.manage': event.target.checked } }); if (!event.target.checked) setPluginPermissionAcknowledged(false); }} /></label>
              </div> }}
            />
          </div>
          {!trustedLanMode && !settingsKey?.capabilities?.['comfyui.plugins.manage'] && settingsDraft.capabilities['comfyui.plugins.manage'] && (
            <label className={`toggle-row ${styles.capabilityWarning}`}>
              <input type="checkbox" checked={pluginPermissionAcknowledged} onChange={(event) => setPluginPermissionAcknowledged(event.target.checked)} />
              <span><strong>I understand this changes the shared ComfyUI runtime</strong><small>Plugin changes affect every ComfyUI user and may temporarily pause submissions.</small></span>
            </label>
          )}
        </div>}
      </Modal>
    </PageBody>
  );
}

function TokenMetric({ row, loading = false }: { row: Parameters<typeof tokenBreakdown>[0]; loading?: boolean }) {
  if (loading) return <span className={adminUI.adminLoading}>Loading…</span>;
  const breakdown = tokenBreakdown(row);
  return (
    <span className={styles.metricTrigger} tabIndex={0}>
      {fmtNum(breakdown.total)}
      <span className={styles.metricTooltip}>
        {breakdown.lines.map(([label, value]) => (
          <span key={label} className={styles.metricTooltipRow}>
            <span>{label}</span>
            <strong>{fmtNum(value)}</strong>
          </span>
        ))}
      </span>
    </span>
  );
}
