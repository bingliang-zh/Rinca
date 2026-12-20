import type { ModelUsageRow, UsageLoaders, UsageSurfaceSpec } from '@hub/shared';
import { api } from './api';

export const LLM_SPEC: UsageSurfaceSpec = {
  id: 'llm',
  cardLayout: 'llm',
  costAvailable: true,
  labels: {
    requests: 'Requests',
    input: 'Input tokens',
    output: 'Output tokens',
    cacheRead: 'Cache read',
    cost: 'Est. Cost',
  },
};

/**
 * Admin backend wiring for the shared template: session-cookie auth and the
 * global key selector. The perf endpoint is shared by both consumers (the
 * user app wires the same section to /api/usage/perf).
 */
export const usageLoaders: UsageLoaders = {
  daily: async (scope) => {
    const data = await api.daily({
      days: scope.days,
      ...(scope.model ? { model: scope.model } : {}),
      provider: scope.provider,
      providerIsNull: scope.providerIsNull,
      ...(scope.keyId ? { keyId: scope.keyId } : {}),
      surface: scope.surface,
    });
    const grouped = new Map<string, ModelUsageRow>();
    for (const row of data.byModel) {
      const identity = JSON.stringify([row.provider ?? null, row.model]);
      const current = grouped.get(identity) ?? {
        model: row.model,
        provider: row.provider,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0,
        requests: 0,
      };
      current.inputTokens += row.inputTokens || 0;
      current.outputTokens += row.outputTokens || 0;
      current.cacheReadTokens += row.cacheReadTokens || 0;
      current.cacheWriteTokens += row.cacheWriteTokens || 0;
      current.costUsd += row.costUsd || 0;
      current.requests += row.requests || 0;
      grouped.set(identity, current);
    }
    return { summary: data.summary, byModel: [...grouped.values()], series: data.series, byModelDaily: data.byModel, byKeyDaily: data.byKey };
  },
  models: async (scope) => (await api.models({ days: scope.days, surface: scope.surface, keyId: scope.keyId })).providerModels,
  recent: (scope) => api.recent({
    provider: scope.provider,
    providerIsNull: scope.providerIsNull,
    days: scope.days,
    ...(scope.model ? { model: scope.model } : {}),
    ...(scope.keyId ? { keyId: scope.keyId } : {}),
    surface: scope.surface,
    limit: scope.limit,
    offset: scope.offset,
  }),
  perf: (scope) => api.perf({
    provider: scope.provider,
    providerIsNull: scope.providerIsNull,
    days: scope.days,
    ...(scope.model ? { model: scope.model } : {}),
    ...(scope.keyId ? { keyId: scope.keyId } : {}),
    surface: scope.surface,
  }),
};
