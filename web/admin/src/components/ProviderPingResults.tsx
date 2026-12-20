import { LedIndicator } from '@hub/shared';
import { EXTRA_PROVIDER_NAMES, llmProviderName, type ExtraProvider } from '../../../../server/src/providerTypes';
import type { ProviderPingResult } from '../api';
import styles from './ProviderPingResults.module.css';

export function ProviderPingResults({ results }: { results: ProviderPingResult[] }) {
  // An empty result set must not paint its bordered container (a lone rule line).
  if (results.length === 0) return null;
  return <div className={styles.results} data-provider-ping-results aria-live="polite">
    {results.map(result => <div className={styles.row} key={`${result.provider}:${result.target}`}>
      <LedIndicator tone={result.ok ? 'ok' : 'fail'} label={result.ok ? 'Ping succeeded' : 'Ping failed'} detail={result.detail} />
      <div className={styles.copy}>
        <strong>{Object.hasOwn(EXTRA_PROVIDER_NAMES, result.provider) ? EXTRA_PROVIDER_NAMES[result.provider as ExtraProvider] : llmProviderName(result.provider)}</strong>
        <span>{result.target}</span>
      </div>
      <span className={styles.time}>{result.durationMs} ms</span>
    </div>)}
  </div>;
}
