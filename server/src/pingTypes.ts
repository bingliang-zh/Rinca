import type { Provider, ExtraProvider } from './providerTypes';

export interface ProviderPingResult {
  provider: Provider | ExtraProvider;
  target: string;
  ok: boolean;
  checkedAt: string;
  durationMs: number;
  detail: string;
  error?: string;
  status?: number;
  modelCount?: number;
}
