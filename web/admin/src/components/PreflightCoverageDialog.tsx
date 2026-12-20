import { Button, KnobSwitch, Modal } from '@hub/shared';
import type { Provider } from '../../../../server/src/providerTypes';
import type { PreflightProfile, ProviderInfo } from '../api';
import styles from './PreflightCoverageDialog.module.css';

export const DEFAULT_PREFLIGHT_PROFILES: Record<Provider, PreflightProfile> = {
  'self-host': 'full',
  'openai-codex': 'quick',
  azure: 'quick',
  deepseek: 'quick',
  gemini: 'quick',
  copilot: 'quick',
};

export function isPreflightProvider(id: string): id is Provider {
  return Object.hasOwn(DEFAULT_PREFLIGHT_PROFILES, id);
}

export function PreflightCoverageDialog({ open, providers, profiles, loading, onChange, onClose, onStart }: {
  open: boolean;
  providers: ProviderInfo[];
  profiles: Record<Provider, PreflightProfile>;
  loading: boolean;
  onChange: (provider: Provider, profile: PreflightProfile) => void;
  onClose: () => void;
  onStart: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Service preflight coverage"
      actions={
        <>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={loading || providers.length === 0 || providers.some(provider => !isPreflightProvider(provider.id))} onClick={onStart}>Start preflight</Button>
        </>
      }
    >
      <div className={styles.coverageBody} data-preflight-coverage>
        <p className={styles.coverageIntro}>
          Quick checks representative routes. Full checks every model and allowed reasoning effort.
        </p>
        <div className={styles.coverageGrid} role="list">
          {providers.map((provider) => {
            const providerId = provider.id;
            if (!isPreflightProvider(providerId)) return (
              <div className={styles.coverageError} key={providerId} role="alert">
                Unsupported provider: {providerId}. Update the admin client before starting preflight.
              </div>
            );
            const detail = `${provider.catalogModelCount ?? 0} model${provider.catalogModelCount === 1 ? '' : 's'}${providerId === 'self-host' ? ` · ${provider.endpoints?.filter((endpoint) => endpoint.enabled).length ?? 0} endpoint${provider.endpoints?.filter((endpoint) => endpoint.enabled).length === 1 ? '' : 's'}` : ''}`;
            const full = profiles[providerId] === 'full';
            return (
              <div className={styles.coverageRow} key={providerId} role="listitem">
                <div className={styles.coverageIdentity}>
                  <strong>{provider.name}</strong>
                  <small>{detail}</small>
                </div>
                <div className={styles.coverageChoice} role="group" aria-label={`${provider.name} coverage`}>
                  <button type="button" className={styles.choiceLabel} aria-pressed={!full}
                    onClick={() => onChange(providerId, 'quick')}>quick</button>
                  <KnobSwitch label={`${provider.name} full coverage`} title={full ? 'Full coverage' : 'Quick coverage'}
                    size="wide" checked={full} checkedSide="right"
                    icon={<span aria-hidden="true">q</span>} checkedIcon={<span aria-hidden="true">F</span>}
                    onToggle={(nextFull) => onChange(providerId, nextFull ? 'full' : 'quick')} />
                  <button type="button" className={styles.choiceLabel} aria-pressed={full}
                    onClick={() => onChange(providerId, 'full')}>full</button>
                </div>
              </div>
            );
          })}
        </div>
        <p className={styles.coverageNote}>Full can be slow and expensive. Self-host Full runs serial real-model Agent E2E tasks, search, Goal recovery and isolation checks in two disposable owner workspaces. It writes synthetic files and cleans up diagnostic sessions and keys; retained volumes follow normal policy. Quick is unchanged.</p>
      </div>
    </Modal>
  );
}
