import type { UsageSurface } from '@hub/shared';

export interface UsageQueryParams {
  days: number;
  model?: string;
  provider?: string;
  providerIsNull?: boolean;
  keyId?: string;
  surface?: UsageSurface;
  limit?: number;
  offset?: number;
}

export function usageSearchParams(params: UsageQueryParams): URLSearchParams {
  const query = new URLSearchParams({ days: String(params.days) });
  if (params.model) query.set('model', params.model);
  if (params.provider !== undefined) query.set('provider', params.provider);
  if (params.providerIsNull) query.set('providerIsNull', '1');
  if (params.keyId) query.set('keyId', params.keyId);
  if (params.surface) query.set('surface', params.surface);
  if (params.limit != null) query.set('limit', String(params.limit));
  if (params.offset != null) query.set('offset', String(params.offset));
  return query;
}
