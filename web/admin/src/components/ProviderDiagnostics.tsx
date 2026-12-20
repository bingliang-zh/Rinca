import { Button } from '@hub/shared';
import adminUI from '../adminUI.module.css';
import styles from './ProviderDiagnostics.module.css';
import type { ProviderInfo } from '../api';
import { orderProviderDiagnostics, providerStatusView } from '../dashboardModel';

export function ProviderDiagnostics({ providers, loading, onOpenSettings, onOpenJson }: { providers: ProviderInfo[]; loading: boolean; onOpenSettings: (provider: ProviderInfo) => void; onOpenJson: (title: string, meta: string, value: unknown) => void }) {
  // Use the canonical provider display order regardless of feed order.
  const visible = orderProviderDiagnostics(providers);
  if (visible.length === 0) return <div className={adminUI.emptyCell}>{loading ? 'Loading provider diagnostics…' : 'No provider diagnostics yet.'}</div>;

  return (
    <div className={styles.root}>
    <div className="provider-detail-grid">
      {visible.map((provider) => {
        const view = providerStatusView(provider);
        return (
          <div className={`provider-detail-row ${adminUI.providerConfigBlock}`} data-provider-config-block data-provider-id={provider.id} key={provider.id}>
            <div className="provider-detail-main">
              <div className="provider-detail-primary">
                <strong>{provider.name}</strong>
                <button className="provider-settings-trigger" onClick={() => onOpenSettings(provider)} aria-label={`Open ${provider.name} settings`} data-tooltip={`Open ${provider.name} settings`}><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37c1 .608 2.296.07 2.572-1.065z" /><circle cx="12" cy="12" r="3" /></svg></button>
                <span data-provider-status-badge className={`${adminUI.statusBadge} ${view.tone === "ok" ? adminUI.statusBadgeOk : view.tone === "warning" ? adminUI.statusBadgeWarning : adminUI.statusBadgeDisabled}`}>{view.stateLabel}</span>
              </div>
            </div>
            {view.modelLabels.length > 0 ? (
              <details className="provider-models-disclosure">
                <summary>
                  <span>Models · {view.modelLabels.length}</span>
                  {provider.upstreamResponse !== undefined && <Button variant="outline" size="sm" className="provider-response-json" onClick={(event) => { event.preventDefault(); event.stopPropagation(); onOpenJson(`${provider.name} · raw /models response`, `${provider.name} · upstream response`, provider.upstreamResponse); }}>Response JSON</Button>}
                </summary>
                <div className="provider-detail-models">
                  {(provider.models ?? []).map((model) => (
                    <div className="provider-model-item" key={model.id}>
                      <span className="provider-model-name" data-tooltip={model.id}>{model.id}</span>
                      <Button variant="outline" size="sm" className="provider-model-json" onClick={() => onOpenJson(`${provider.name} · ${model.id}`, `${provider.name} · raw model from /models`, model.upstreamModel ?? model.details ?? model)}>JSON</Button>
                    </div>
                  ))}
                </div>
              </details>
            ) : <div className="provider-models-empty">{provider.statusUnknown ? 'Diagnostics unavailable' : 'No models detected'}</div>}
            {view.reasonLabel && <div className="provider-detail-reason">{view.reasonLabel}</div>}
          </div>
        );
      })}
    </div>
    </div>
  );
}
