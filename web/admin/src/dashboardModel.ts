import { formatLocalDateTime24 } from '@hub/shared';
import type { ComfyUIAdminStatus, ModelStat, ProviderInfo, ReasoningStat, StatsResponse } from './api';
import { EXTRA_DISPLAY_ORDER, EXTRA_PROVIDER, EXTRA_PROVIDER_NAMES, LLM_DISPLAY_ORDER, LLM_PROVIDER_NAMES, type ExtraProvider } from '../../../server/src/providerTypes';
import type { ServicesConfig } from './api';

export interface TokenBreakdown {
  total: number;
  lines: Array<[label: string, value: number]>;
}

export function tokenBreakdown(row: Pick<ModelStat, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): TokenBreakdown {
  const input = row.inputTokens || 0;
  const output = row.outputTokens || 0;
  const cacheRead = row.cacheReadTokens || 0;
  const cacheWrite = row.cacheWriteTokens || 0;
  return {
    total: input + output + cacheRead + cacheWrite,
    lines: [
      ['Input', input],
      ['Output', output],
      ['Cache read', cacheRead],
      ['Cache write', cacheWrite],
    ],
  };
}

export type ProviderStatusTone = 'ok' | 'warning' | 'disabled' | 'fail';

export interface ProviderStatusView {
  tone: ProviderStatusTone;
  stateLabel: string;
  configuredLabel: string;
  modelCountLabel: string;
  modelLabels: string[];
  baseUrlLabel: string;
  reasonLabel: string;
  lastCheckedLabel: string;
  lastSuccessLabel: string;
}

export function providerStatusView(provider: ProviderInfo): ProviderStatusView {
  const tone: ProviderStatusTone = provider.statusUnknown ? 'warning' : !provider.configured ? 'disabled' : provider.available ? 'ok' : 'warning';
  const count = provider.catalogModelCount ?? 0;
  return {
    tone,
    stateLabel: provider.statusUnknown ? 'Unknown' : provider.available ? 'Ready' : provider.configured ? 'Offline' : 'Not configured',
    configuredLabel: provider.configured ? 'Configured' : 'Not configured',
    modelCountLabel: `${count} ${count === 1 ? 'model' : 'models'}`,
    modelLabels: (provider.models ?? []).map((model) => model.id),
    baseUrlLabel: provider.baseUrl || '-',
    reasonLabel: provider.unavailableReason || '',
    lastCheckedLabel: formatOptionalTime(provider.lastCheckedAt),
    lastSuccessLabel: formatOptionalTime(provider.lastSuccessfulCatalogAt),
  };
}

export interface ProviderStatusEntry {
  key: string;
  label: string;
  tone: ProviderStatusTone;
  stateLabel: string;
  /**
   * Optional second line for the status-lamp hover (DESIGN §5). Never
   * rendered inline on the status strip itself.
   */
  detail?: string;
}

/** Canonical LLM order; Extra providers have their own independent row. */
export const PROVIDER_STATUS_ORDER = LLM_DISPLAY_ORDER;

/** Stable display order for the Provider details list: the home-row
 *  providers keep the dashboard strip order, every other provider follows
 *  in its original feed order. */
export function orderProviderDiagnostics(providers: ProviderInfo[]): ProviderInfo[] {
  const rank = new Map<string, number>(PROVIDER_STATUS_ORDER.map((id, index) => [id, index]));
  return [...providers]
    .map((provider, index) => ({ provider, index, rank: rank.get(provider.id) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.provider);
}

/** Every canonical provider stays visible, even before diagnostics arrive. */
export function allProviderDiagnostics(providers: ProviderInfo[]): ProviderInfo[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const known = LLM_DISPLAY_ORDER.map((id) => ({
    ...(byId.get(id) ?? { id, configured: false, available: false, statusUnknown: true }),
    name: LLM_PROVIDER_NAMES[id],
  }));
  return [...known, ...providers.filter((provider) => !LLM_DISPLAY_ORDER.includes(provider.id as typeof LLM_DISPLAY_ORDER[number]))];
}

export function providerStatusEntries(providers: ProviderInfo[]): ProviderStatusEntry[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  return PROVIDER_STATUS_ORDER
    .filter((id) => byId.has(id))
    .map((id) => {
      const provider = byId.get(id) as ProviderInfo;
      const view = providerStatusView(provider);
      return { key: provider.id, label: provider.name, tone: view.tone, stateLabel: view.stateLabel, detail: view.reasonLabel };
    });
}

export function extraProviderStatusEntries(config: ServicesConfig | null, comfy: ComfyUIAdminStatus | null): ProviderStatusEntry[] {
  const configured: Record<ExtraProvider, boolean | undefined> = {
    [EXTRA_PROVIDER.azureFoundry]: config?.azure.configured,
    [EXTRA_PROVIDER.azureSpeech]: config?.azureSpeech.configured,
    [EXTRA_PROVIDER.breezeTts]: config?.breezeTts?.configured,
    [EXTRA_PROVIDER.comfyui]: config?.comfyui.configured,
  };
  return EXTRA_DISPLAY_ORDER.map((id) => {
    if (id === EXTRA_PROVIDER.comfyui && configured[id] && comfy?.service) {
      return { ...comfyuiStatusEntry(comfy), label: EXTRA_PROVIDER_NAMES[id] };
    }
    const value = configured[id];
    return { key: id, label: EXTRA_PROVIDER_NAMES[id], tone: value === undefined ? 'warning' : value ? 'ok' : 'disabled', stateLabel: value === undefined ? 'Unknown' : value ? 'Configured' : 'Not configured' };
  });
}

/** Current Ops service health, not retired telemetry, owns the status dot. */
export function comfyuiStatusEntry(status: Pick<ComfyUIAdminStatus, 'telemetry' | 'service'> | null): ProviderStatusEntry {
  const service = status?.service;
  const detail = [
    service?.error,
    service?.sampledAt ? `Last checked ${formatLocalDateTime24(service.sampledAt)}` : 'No current service check',
  ].filter(Boolean).join(' · ');
  const entry = { key: 'comfyui', label: 'ComfyUI', detail };
  if (service && !service.available) {
    return { ...entry, tone: 'fail', stateLabel: 'Unavailable' };
  }
  if (service?.native?.healthy === false) {
    return { ...entry, tone: 'fail', stateLabel: 'Engine unreachable' };
  }
  if (service?.available && service.native?.healthy === true) {
    return { ...entry, tone: 'ok', stateLabel: 'Ready' };
  }
  return { ...entry, tone: 'warning', stateLabel: 'Monitoring unavailable' };
}

function formatOptionalTime(value: string | undefined): string {
  if (!value) return '-';
  return formatLocalDateTime24(value);
}

function hasReasoning(rows: ModelStat[]): boolean {
  return rows.some((row) => Array.isArray(row.reasoning) && row.reasoning.length > 0);
}

export function withDevReasoningMockData(stats: StatsResponse, enabled: boolean): StatsResponse {
  if (!enabled || hasReasoning(stats.models)) return stats;
  return {
    ...stats,
    models: stats.models.map(addMockReasoning),
    keys: stats.keys.map((key) => ({ ...key, models: key.models.map(addMockReasoning) })),
  };
}

export type UsageTotals = Pick<StatsResponse['grandTotal'], 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'costUsd'>;

/**
 * Summarizes the already-filtered daily series used by the usage chart.
 * Keeping the cards on this same response makes their range/model/key scope
 * match the selector state instead of showing the all-time stats response.
 */
export function usageTotalsForDailySeries(
  rows: Array<Pick<UsageTotals, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'costUsd'>>,
): UsageTotals {
  return rows.reduce<UsageTotals>((totals, row) => ({
    inputTokens: totals.inputTokens + (row.inputTokens || 0),
    outputTokens: totals.outputTokens + (row.outputTokens || 0),
    cacheReadTokens: totals.cacheReadTokens + (row.cacheReadTokens || 0),
    costUsd: totals.costUsd + (row.costUsd || 0),
  }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 });
}

/**
 * Projects the stats response into the four headline values shown above the
 * usage chart. Key-scoped totals must come from that key's model rows; model
 * filters without a key use the server's global model rows.
 */
export function usageTotalsForFilters(
  stats: StatsResponse | null,
  model = '',
  keyId = '',
): UsageTotals {
  const empty: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0 };
  if (!stats) return empty;
  if (!model && !keyId) {
    return {
      inputTokens: stats.grandTotal.inputTokens || 0,
      outputTokens: stats.grandTotal.outputTokens || 0,
      cacheReadTokens: stats.grandTotal.cacheReadTokens || 0,
      costUsd: stats.grandTotal.costUsd || 0,
    };
  }
  const rows = keyId
    ? (stats.keys.find((key) => key.id === keyId)?.models ?? [])
    : stats.models;
  const selected = model ? rows.filter((row) => row.model === model) : rows;
  return selected.reduce<UsageTotals>((totals, row) => ({
    inputTokens: totals.inputTokens + (row.inputTokens || 0),
    outputTokens: totals.outputTokens + (row.outputTokens || 0),
    cacheReadTokens: totals.cacheReadTokens + (row.cacheReadTokens || 0),
    costUsd: totals.costUsd + (row.costUsd || 0),
  }), empty);
}

function addMockReasoning(row: ModelStat): ModelStat {
  if (row.requests <= 0) return row;
  return { ...row, reasoning: mockReasoning(row) };
}

function mockReasoning(row: ModelStat): ReasoningStat[] {
  const efforts = [
    { effort: 'low', ratio: 0.25 },
    { effort: 'medium', ratio: 0.35 },
    { effort: 'high', ratio: 0.4 },
  ];
  return efforts.map(({ effort, ratio }, index) => ({
    effort,
    inputTokens: split(row.inputTokens, ratio, index),
    outputTokens: split(row.outputTokens, ratio, index),
    cacheReadTokens: split(row.cacheReadTokens, ratio, index),
    cacheWriteTokens: split(row.cacheWriteTokens, ratio, index),
    costUsd: row.costUsd * ratio,
    requests: Math.max(1, Math.round(row.requests * ratio)),
  }));
}

function split(value: number, ratio: number, index: number): number {
  const next = Math.round((value || 0) * ratio);
  return index === 0 && value > 0 ? Math.max(1, next) : next;
}
