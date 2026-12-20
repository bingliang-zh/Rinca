import { useEffect, useRef, useState, type ReactNode } from 'react';
import adminUI from '../adminUI.module.css';
import { Button, Modal, PingButton, SecretInput } from '@hub/shared';
import { LLM_PROVIDER, LLM_PROVIDER_NAMES, type Provider } from '../../../../server/src/providerTypes';
import { api, type ServicesConfig, type ServiceSettings, type OpenAiCodexLoginStatus, type GitHubCopilotLoginStatus, type ProviderPingResult } from '../api';
import { useSettingsDraft } from '../useSettingsDraft';
import { confirmDiscardChanges } from '../unsavedChanges';
import { useRefreshTask, useVisiblePolling } from '../useRefreshTask';
import { type DeepPartial } from '../../../../server/src/settingsPatch';
import { SETTINGS_TEMPLATE, SubscriptionTemplate } from './SettingsTemplates';
import { SelfHostSettings } from './SelfHostSettings';
import { readFailed, readSucceeded, type ReadState } from './common/ReadIndicator';

type ConnectionDraft = { endpoint: string; apiKey: string; models: string };
type ConnectionChanges = DeepPartial<Omit<ConnectionDraft, 'apiKey'> & { apiKey: string | null }>;
type SubscriptionStatus = OpenAiCodexLoginStatus & Partial<Pick<GitHubCopilotLoginStatus, 'copilotPlan'>>;
type SettingsDefinition = {
  template: typeof SETTINGS_TEMPLATE.connection;
  description: ReactNode;
  editableEndpoint: boolean;
  modelList?: boolean;
  read: (config: ServicesConfig) => ConnectionDraft;
  serialize: (changed: ConnectionChanges) => Partial<ServiceSettings>;
} | {
  template: typeof SETTINGS_TEMPLATE.subscription;
  description: string;
  status: () => Promise<SubscriptionStatus>;
  connect: () => Promise<SubscriptionStatus>;
  cancel: () => Promise<unknown>;
  disconnect: () => Promise<unknown>;
} | { template: typeof SETTINGS_TEMPLATE.endpoints };

type CommonProps = { provider: Provider; onClose: () => void; onChanged: () => Promise<void> };

export const LLM_SETTINGS = {
  [LLM_PROVIDER.selfHost]: { template: SETTINGS_TEMPLATE.endpoints },
  [LLM_PROVIDER.azure]: {
    template: SETTINGS_TEMPLATE.connection,
    editableEndpoint: true,
    modelList: true,
    description: <>Independent Azure LLM endpoint and key from the <a href="https://portal.azure.com/" target="_blank" rel="noreferrer">Azure portal</a>. These settings do not change Foundry image or speech connections.</>,
    read: (config: ServicesConfig) => ({ endpoint: config.azureLlm?.endpoint ?? '', apiKey: config.azureLlm?.apiKey ?? '', models: (config.azureLlm?.models ?? []).join(', ') }),
    serialize: (changed: ConnectionChanges) => ({
      ...(changed.endpoint !== undefined ? { azureLlmEndpoint: changed.endpoint } : {}),
      ...(changed.apiKey !== undefined ? { azureLlmKey: changed.apiKey } : {}),
      ...(changed.models !== undefined ? { azureLlmModels: [...new Set(changed.models.split(',').map(model => model.trim()).filter(Boolean))] } : {}),
    }),
  },
  [LLM_PROVIDER.copilot]: {
    template: SETTINGS_TEMPLATE.subscription, description: 'GitHub OAuth device login',
    status: () => api.githubCopilotLoginStatus(), connect: () => api.githubCopilotLogin(),
    cancel: () => api.githubCopilotCancelLogin(), disconnect: () => api.githubCopilotLogout(),
  },
  [LLM_PROVIDER.deepseek]: {
    template: SETTINGS_TEMPLATE.connection, description: <>Official DeepSeek API connection; keys live in the <a href="https://platform.deepseek.com/api_keys" target="_blank" rel="noreferrer">DeepSeek console</a>.</>, editableEndpoint: false,
    read: (config: ServicesConfig) => ({ endpoint: 'https://api.deepseek.com', apiKey: config.deepseek?.apiKey ?? '', models: '' }),
    serialize: (changed: DeepPartial<{ endpoint: string; apiKey: string | null }>) => changed.apiKey !== undefined ? { deepseekApiKey: changed.apiKey } : {},
  },
  [LLM_PROVIDER.gemini]: {
    template: SETTINGS_TEMPLATE.connection, description: <>Google AI Studio (Gemini API) OpenAI-compatible connection. <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Open Google AI Studio</a> to create or manage a key; free-tier keys are rate-limited and Google may use free-tier content to improve its products.</>, editableEndpoint: true,
    read: (config: ServicesConfig) => ({ endpoint: config.gemini?.endpoint ?? 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: config.gemini?.apiKey ?? '', models: '' }),
    serialize: (changed: DeepPartial<{ endpoint: string; apiKey: string | null }>) => ({
      ...(changed.endpoint !== undefined ? { geminiBaseUrl: changed.endpoint } : {}),
      ...(changed.apiKey !== undefined ? { geminiApiKey: changed.apiKey } : {}),
    }),
  },
  [LLM_PROVIDER.openaiCodex]: {
    template: SETTINGS_TEMPLATE.subscription, description: 'ChatGPT Plus / Pro OAuth device login',
    status: () => api.openAiCodexLoginStatus(), connect: () => api.openAiCodexLogin(),
    cancel: () => api.openAiCodexCancelLogin(), disconnect: () => api.openAiCodexLogout(),
  },
} satisfies Record<Provider, SettingsDefinition>;

function ConnectionSettings({ provider, definition, onClose, onChanged }: CommonProps & { definition: Extract<SettingsDefinition, { template: 'connection' }> }) {
  const draft = useSettingsDraft<ConnectionDraft>({ endpoint: '', apiKey: '', models: '' });
  const [config, setConfig] = useState<ServicesConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const [error, setError] = useState('');
  const [readState, setReadState] = useState<ReadState>({});
  const [results, setResults] = useState<ProviderPingResult[]>([]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    void api.services().then(next => { if (active) { setConfig(next); draft.reset(definition.read(next)); setReadState(readSucceeded()); } })
      .catch(error => { if (active) setReadState(previous => readFailed(previous, error)); });
    return () => { active = false; };
  }, [definition, draft.reset, retry]);
  const close = () => { if (!busy && confirmDiscardChanges(draft.dirty)) onClose(); };
  const action = async (run: () => Promise<void>) => {
    if (flight.current) return;
    flight.current = true; setBusy(true);
    try { await run(); setError(''); }
    catch (error) { setError(error instanceof Error ? error.message : 'Provider action failed.'); }
    finally { flight.current = false; setBusy(false); }
  };
  const save = () => action(async () => {
    const submitted = draft.changedSettings;
    const next = await api.saveServices(definition.serialize(submitted));
    setConfig(next); draft.acknowledge(submitted, definition.read(next)); await onChanged();
  });
  const ping = () => action(async () => setResults((await api.pingProvider(provider, definition.serialize(draft.current))).results));
  const pingTone = results.length === 0 ? undefined : results.every(result => result.ok) ? 'ok' as const : 'fail' as const;
  return <Modal open onClose={close} title={`${LLM_PROVIDER_NAMES[provider]} settings`}
    actions={<><PingButton onPing={() => void ping()} busy={busy || !config || !draft.current.endpoint.trim()} tone={pingTone} detail={results[0]?.detail} />
      <Button variant="outline" onClick={close} disabled={busy}>Close</Button>
      <Button variant="primary" onClick={() => void save()} disabled={busy || !config || !draft.dirty}>{busy ? 'Waiting…' : 'Apply'}</Button></>}>
    <div className={adminUI.extraForm}>
      {readState.error && <div className={adminUI.sectionActions}><Button variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>Retry</Button></div>}
      {error && <div className={`error-box ${adminUI.errorBox}`}>{error}</div>}
      <p className={adminUI.formNote} data-admin-form-note>{definition.description}</p>
      <div className={adminUI.fieldStack}>
        <label>Endpoint<input aria-label={`${LLM_PROVIDER_NAMES[provider]} endpoint`} value={draft.current.endpoint} disabled={busy || !config || !definition.editableEndpoint}
          onChange={event => draft.update(current => ({ ...current, endpoint: event.target.value }))} /></label>
        <label>API key
          <SecretInput label={`${LLM_PROVIDER_NAMES[provider]} API key`} value={draft.current.apiKey} disabled={busy || !config}
            onChange={event => draft.update(current => ({ ...current, apiKey: event.target.value }))} /></label>
        {definition.modelList && <label>Models <span className={adminUI.mutedSmall}>(comma-separated)</span>
          <input aria-label={`${LLM_PROVIDER_NAMES[provider]} models`} value={draft.current.models} disabled={busy || !config}
            onChange={event => draft.update(current => ({ ...current, models: event.target.value }))} /></label>}
      </div>
    </div>
  </Modal>;
}

function SubscriptionSettings({ provider, definition, onClose, onChanged }: CommonProps & { definition: Extract<SettingsDefinition, { template: 'subscription' }> }) {
  const [status, setStatus] = useState<SubscriptionStatus | null>(null);
  const [readState, setReadState] = useState<ReadState>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const actionOwner = useRef(false);
  const revision = useRef(0);
  const refresh = useRefreshTask(provider, async isCurrent => {
    const version = revision.current;
    try {
      const next = await definition.status();
      if (!isCurrent() || version !== revision.current) return;
      setStatus(next); setReadState(readSucceeded());
    } catch (error) { if (isCurrent() && version === revision.current) setReadState(previous => readFailed(previous, error)); }
  });
  useEffect(() => { void refresh(); }, [refresh]);
  useVisiblePolling(refresh, 2000, status?.status === 'pending');
  const act = async (kind: 'connect' | 'cancel' | 'disconnect') => {
    if (actionOwner.current) return;
    actionOwner.current = true; revision.current++; setBusy(true);
    try {
      if (kind === 'connect') {
        const next = await definition.connect(); setStatus(next); setReadState(readSucceeded());
        if (next.verificationUrl) window.open(next.verificationUrl, '_blank', 'noopener,noreferrer');
      } else { await definition[kind](); await refresh(); await onChanged(); }
      setError('');
    } catch { setError('Could not update the subscription connection.'); }
    finally { actionOwner.current = false; setBusy(false); }
  };
  const previousStatus = useRef(status?.status);
  useEffect(() => {
    if (previousStatus.current === 'pending' && status?.status === 'connected') void onChanged();
    previousStatus.current = status?.status;
  }, [status?.status, onChanged]);
  const connected = status?.status === 'connected';
  const [pingResults, setPingResults] = useState<ProviderPingResult[]>([]);
  const ping = () => {
    if (actionOwner.current) return;
    actionOwner.current = true; setBusy(true);
    void api.pingProvider(provider, {}).then(checked => { setPingResults(checked.results); setError(''); })
      .catch(() => setError('Could not complete the connection check.'))
      .finally(() => { actionOwner.current = false; setBusy(false); });
  };
  const pingTone = pingResults.length === 0 ? undefined : pingResults.every(result => result.ok) ? 'ok' as const : 'fail' as const;
  return <Modal open onClose={() => { if (!busy) onClose(); }} title={`${LLM_PROVIDER_NAMES[provider]} settings`}
    actions={<><PingButton onPing={ping} busy={busy} tone={pingTone} detail={pingResults[0]?.detail} />
      <Button variant="outline" onClick={onClose} disabled={busy}>Close</Button></>}>
    <div className={adminUI.extraForm}>
      <SubscriptionTemplate title={`${LLM_PROVIDER_NAMES[provider]} subscription`} description={`${definition.description}${status?.copilotPlan ? ` · ${status.copilotPlan}` : ''}`}
        stateLabel={!status ? 'Unknown' : status.status === 'pending' ? 'Waiting' : connected ? 'Connected' : 'Disconnected'}
        tone={!status || status.status === 'pending' ? 'warning' : connected ? 'ok' : 'disabled'}
        pending={status?.status === 'pending' ? { url: status.verificationUrl, code: status.userCode } : undefined}
        error={error || status?.error} connected={connected} busy={busy || (!status && !readState.error)}
        onConnect={() => void act('connect')} onCancel={() => void act('cancel')} onDisconnect={() => void act('disconnect')}>
        {readState.error && <Button variant="outline" size="sm" onClick={() => void refresh()}>Retry</Button>}
      </SubscriptionTemplate>
    </div>
  </Modal>;
}

/** Branch on template kinds, never on an unbounded list of provider names. */
export function ProviderSettings(props: CommonProps) {
  const definition: SettingsDefinition = LLM_SETTINGS[props.provider];
  switch (definition.template) {
    case SETTINGS_TEMPLATE.connection: return <ConnectionSettings {...props} definition={definition} />;
    case SETTINGS_TEMPLATE.subscription: return <SubscriptionSettings {...props} definition={definition} />;
    case SETTINGS_TEMPLATE.endpoints: return <SelfHostSettings onClose={props.onClose} onChanged={props.onChanged} />;
    default: { const exhaustive: never = definition; return exhaustive; }
  }
}
