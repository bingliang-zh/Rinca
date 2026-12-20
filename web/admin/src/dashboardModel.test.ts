import { describe, expect, it } from 'vitest';
import {
  allProviderDiagnostics,
  comfyuiStatusEntry,
  extraProviderStatusEntries,
  orderProviderDiagnostics,
  providerStatusEntries,
  providerStatusView,
  tokenBreakdown,
  usageTotalsForDailySeries,
  usageTotalsForFilters,
  withDevReasoningMockData,
} from './dashboardModel';
import { formatLocalDateTime24 } from '@hub/shared';
import type { ComfyUIAdminStatus, ProviderInfo, StatsResponse } from './api';

describe('admin dashboard view helpers', () => {
  it('formats provider status without exposing unavailable providers as healthy', () => {
    const provider: ProviderInfo = {
      id: 'self-host',
      name: 'Self-host',
      configured: true,
      available: false,
      baseUrl: 'http://127.0.0.1:8000/v1',
      unavailableReason: 'catalog unavailable',
      catalogModelCount: 0,
      models: [{ id: 'gemma-dev', supportedEndpoints: ['/chat/completions'] }],
      lastCheckedAt: '2026-07-02T07:00:00.000Z',
      lastSuccessfulCatalogAt: '2026-07-02T06:00:00.000Z',
    };

    expect(providerStatusView(provider)).toMatchObject({
      tone: 'warning',
      stateLabel: 'Offline',
      configuredLabel: 'Configured',
      modelCountLabel: '0 models',
      baseUrlLabel: 'http://127.0.0.1:8000/v1',
      reasonLabel: 'catalog unavailable',
      modelLabels: ['gemma-dev'],
    });
    expect(providerStatusView({ id: 'copilot', name: 'GitHub Copilot', configured: false, available: false }).stateLabel).toBe('Not configured');
  });

  it('builds a single token total with hover detail lines', () => {
    expect(tokenBreakdown({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
    })).toEqual({
      total: 35,
      lines: [['Input', 10], ['Output', 20], ['Cache read', 3], ['Cache write', 2]],
    });
  });

  it('adds dev reasoning mock data only when real detail is absent', () => {
    const stats: StatsResponse = {
      models: [statsModel('gpt-5.5', 100, 50, 10, 0.01, 4)],
      grandTotal: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 0.01, requests: 4 },
      keys: [],
      pricingTable: {},
    };
    const withMock = withDevReasoningMockData(stats, true);
    expect(withMock.models[0].reasoning?.map((row) => row.effort)).toEqual(['low', 'medium', 'high']);
    expect(withDevReasoningMockData(withMock, true)).toBe(withMock);
    expect(withDevReasoningMockData(stats, false)).toBe(stats);
  });

  it('projects model and key selectors into the four usage headline totals', () => {
    const stats: StatsResponse = {
      models: [
        statsModel('alpha', 100, 40, 10, 1.2),
        statsModel('beta', 300, 90, 20, 3.4, 3),
      ],
      grandTotal: { inputTokens: 400, outputTokens: 130, cacheReadTokens: 30, cacheWriteTokens: 0, costUsd: 4.6, requests: 5 },
      keys: [{
        id: 'key-a',
        name: 'A',
        keyPrefix: 'a',
        createdAt: 0,
        enabled: true,
        providers: {},
        capabilities: { 'comfyui.plugins.manage': false, 'comfyui.models.manage': true },
        lastUsedAt: null,
        costUsd: 1.2,
        models: [statsModel('alpha', 100, 40, 10, 1.2)],
      }],
      pricingTable: {},
    };
    expect(usageTotalsForFilters(stats)).toEqual({ inputTokens: 400, outputTokens: 130, cacheReadTokens: 30, costUsd: 4.6 });
    expect(usageTotalsForFilters(stats, 'beta')).toEqual({ inputTokens: 300, outputTokens: 90, cacheReadTokens: 20, costUsd: 3.4 });
    expect(usageTotalsForFilters(stats, '', 'key-a')).toEqual({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, costUsd: 1.2 });
    expect(usageTotalsForDailySeries([
      { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, costUsd: 1.25 },
      { inputTokens: 250, outputTokens: 80, cacheReadTokens: 15, costUsd: 3.75 },
    ])).toEqual({ inputTokens: 350, outputTokens: 100, cacheReadTokens: 20, costUsd: 5 });
  });
});

describe('provider status entries', () => {
  const feed: ProviderInfo[] = [
    { id: 'copilot', name: 'GitHub Copilot', configured: true, available: true },
    { id: 'self-host', name: 'Self-host', configured: true, available: false, unavailableReason: 'no reachable endpoint' },
    { id: 'openai-codex', name: 'OpenAI subscription', configured: false, available: false },
  ];

  it('derives canonical strip entries and ignores providers outside the home row', () => {
    expect(providerStatusEntries(feed).map((entry) => entry.key)).toEqual(['self-host', 'copilot', 'openai-codex']);
    expect(providerStatusEntries(feed)).toEqual([
      { key: 'self-host', label: 'Self-host', tone: 'warning', stateLabel: 'Offline', detail: 'no reachable endpoint' },
      { key: 'copilot', label: 'GitHub Copilot', tone: 'ok', stateLabel: 'Ready', detail: '' },
      { key: 'openai-codex', label: 'OpenAI subscription', tone: 'disabled', stateLabel: 'Not configured', detail: '' },
    ]);
    expect(providerStatusEntries([{ id: 'mystery', name: 'Mystery', configured: true, available: true }])).toEqual([]);
  });

  it('fills absent registered providers and lists extra providers without inventing configuration', () => {
    expect(providerStatusEntries(allProviderDiagnostics([])).map((entry) => entry.key))
      .toEqual(['self-host', 'azure', 'copilot', 'deepseek', 'gemini', 'openai-codex']);
    expect(providerStatusEntries(allProviderDiagnostics([])).every((entry) => entry.stateLabel === 'Unknown')).toBe(true);
    const extras = extraProviderStatusEntries(null, null);
    expect(extras.map((entry) => entry.label)).toEqual(['Azure / Foundry', 'Azure AI Speech', 'Breeze TTS', 'ComfyUI']);
    expect(extras.every((entry) => entry.stateLabel === 'Unknown')).toBe(true);
  });

  const disabledTelemetry: ComfyUIAdminStatus['telemetry'] = {
    available: false, stale: false, sampledAt: null, data: null, error: 'telemetry_disabled',
  };
  const healthyService: NonNullable<ComfyUIAdminStatus['service']> = {
    available: true, sampledAt: 1_788_176_800_000, version: 'v1', maintenance: false,
    native: { healthy: true, queue: {} },
  };

  it('uses current Ops service health rather than legacy telemetry', () => {
    const ready = comfyuiStatusEntry({ telemetry: disabledTelemetry, service: healthyService });
    expect(ready).toMatchObject({ key: 'comfyui', label: 'ComfyUI', tone: 'ok', stateLabel: 'Ready' });
    expect(ready.detail).toBe('Last checked ' + formatLocalDateTime24(healthyService.sampledAt!));
    expect(comfyuiStatusEntry({
      telemetry: { ...disabledTelemetry, available: true },
      service: { ...healthyService, available: false, sampledAt: null, native: null, error: 'comfyui_operations_unavailable' },
    })).toMatchObject({ tone: 'fail', stateLabel: 'Unavailable' });
    expect(comfyuiStatusEntry({
      telemetry: disabledTelemetry,
      service: { ...healthyService, native: { healthy: false, queue: null } },
    })).toMatchObject({ tone: 'fail', stateLabel: 'Engine unreachable' });
  });

  it('warns when no current native health check is available', () => {
    expect(comfyuiStatusEntry({ telemetry: { ...disabledTelemetry, available: true } })).toMatchObject({
      tone: 'warning', stateLabel: 'Monitoring unavailable',
    });
    expect(comfyuiStatusEntry(null)).toMatchObject({
      tone: 'warning', stateLabel: 'Monitoring unavailable', detail: 'No current service check',
    });
  });
});

describe('provider details order', () => {
  const feed: ProviderInfo[] = [
    { id: 'copilot', name: 'Copilot', configured: true, available: true },
    { id: 'openai-codex', name: 'OpenAI subscription', configured: false, available: false },
    { id: 'self-host', name: 'Self-host', configured: true, available: false },
    { id: 'azure', name: 'Azure', configured: true, available: true },
  ];

  it('orders known providers canonically and preserves an unknown feed tail', () => {
    expect(orderProviderDiagnostics(feed).map((provider) => provider.id)).toEqual(['self-host', 'azure', 'copilot', 'openai-codex']);
    expect(orderProviderDiagnostics([feed[1], feed[3], feed[2]]).map((provider) => provider.id)).toEqual(['self-host', 'azure', 'openai-codex']);
  });
});

function statsModel(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  costUsd: number,
  requests = 1,
) {
  return {
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    costUsd,
    requests,
    pricing: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 },
  };
}
