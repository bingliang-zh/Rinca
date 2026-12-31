/**
 * Thin admin API wrapper. All requests carry the session cookie (path-scoped
 * to /admin server-side) and an X-CSRF-Token header on state-changing calls.
 *
 * On 401 we send the user back to the server-rendered login form; that page
 * has its own UI and lives outside the SPA.
 */

import type {
  ComfyUIModel,
  ComfyUIModelDownload,
  DailyByKeyRow,
  DailyByModelRow,
  DailyRow,
  PerfStatsResponse,
  UsageRecentRow,
  UsageSurface,
  UsageTotals,
} from '@hub/shared';
import type { Provider, ExtraProvider } from '../../../server/src/providerTypes';
import type {
  HardwareAvailability,
  HardwareCollectionState,
  HardwareGroup,
  HardwareMetricCoverage,
  HardwareSeriesMode,
  HardwareSnapshot,
  HardwareTarget as HardwareTargetDefinition,
  HardwareTopologyEndpoint,
} from '../../../server/src/hardwareMonitor';
import type { HardwareControlStatus } from '../../../server/src/hardwareControl';
import type {
  AdminPreflightJobSnapshot,
  PreflightProfiles,
} from '../../../server/src/preflightTypes';
import { usageSearchParams } from './usageQuery';
export type { ComfyUIModel, ComfyUIModelDownload, ComfyUIModelDownloadStatus } from '@hub/shared';

let csrfToken: string | null = null;

export interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  enabled: boolean;
  providers: Record<string, boolean>;
  extraProviders?: Partial<Record<ExtraProvider, boolean>>;
  capabilities: {
    'comfyui.plugins.manage': boolean;
    'comfyui.models.manage': boolean;
  };
}

export interface ProviderInfo {
  id: string;
  name: string;
  configured: boolean;
  available: boolean;
  statusUnknown?: boolean;
  baseUrl?: string;
  unavailableReason?: string;
  lastCheckedAt?: string;
  lastSuccessfulCatalogAt?: string;
  catalogModelCount?: number;
  upstreamResponse?: unknown;
  models?: ProviderModelInfo[];
  endpoints?: SelfHostEndpointInfo[];
}

export type SelfHostDiscoveryState = 'unchecked' | 'ready' | 'empty' | 'offline';

export interface SelfHostEndpointInfo {
  parentEndpointId?: string;
  verification?: SelfHostVerifyResult & { checkedAt: string };
  id: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  enabled: boolean;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
  legacy?: boolean;
  discoveryState?: SelfHostDiscoveryState;
  configured?: boolean;
  available?: boolean;
  modelCount?: number;
  routeAvailableEndpoints?: string[];
  unavailableReason?: string;
  lastCheckedAt?: string;
  lastSuccessfulCatalogAt?: string;
  upstreamResponse?: unknown;
}

export interface SelfHostDetectionResult {
  ok: boolean;
  discoveryState: SelfHostDiscoveryState;
  available: boolean;
  endpoint: { id?: string; name: string; baseUrl: string; hasApiKey: boolean };
  models: Array<{ id: string; supportedEndpoints: string[] }>;
  routeAvailableEndpoints: string[];
  error?: string;
}

export interface SelfHostVerifyResult {
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: string;
  model: string;
  responsePreview?: string;
  error?: string;
}

export interface ProviderVerifyResult {
  provider: string;
  target: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: string;
  model: string;
  responsePreview?: string;
  error?: string;
}

export type { ProviderPingResult } from '../../../server/src/pingTypes';
import type { ProviderPingResult } from '../../../server/src/pingTypes';

export interface EngineServiceRef {
  deviceId: string;
  serviceId: string;
}

export interface AvailableEngineMediaService {
  deviceId: string;
  deviceName: string;
  serviceId: string;
  serviceName: string;
  kind: 'breeze-tts' | 'comfyui';
  ops: boolean;
}

export interface ServiceSettings {
  deepseekApiKey: string | null;
  defaultLlmModel: string;
  geminiApiKey: string | null;
  geminiBaseUrl: string;
  azureLlmEndpoint: string;
  azureLlmKey: string | null;
  azureLlmModels: string[];
  foundryImageEndpoint: string;
  foundryImageKey: string | null;
  imageModels: string[];
  ttsModels: string[];
  ttsModelFamilies: Record<string, string>;
  azureSpeechRegion: string;
  azureSpeechKey: string | null;
  breezeTtsBaseUrl: string;
  breezeTtsEngine: EngineServiceRef | null;
  comfyuiBaseUrl: string;
  comfyuiEngine: EngineServiceRef | null;
}

export interface ServicesConfig {
  azureLlm?: { endpoint: string; apiKey?: string; models?: string[]; configured: boolean; hasKey: boolean };
  deepseek?: { apiKey?: string; configured: boolean; hasKey: boolean };
  gemini?: { endpoint: string; apiKey?: string; configured: boolean; hasKey: boolean };
  azure: { endpoint: string; apiKey?: string; configured: boolean; hasKey: boolean; imageModels: string[]; ttsModels: string[]; ttsModelFamilies?: Record<string, string> };
  azureSpeech: { region: string; apiKey?: string; configured: boolean; hasKey: boolean };
  defaultLlmModel?: string;
  breezeTts?: { baseUrl: string; engine?: EngineServiceRef | null; configured: boolean };
  comfyui: { baseUrl: string; engine?: EngineServiceRef | null; configured: boolean };
  comfyuiOps: { configured: boolean };
  engineMediaServices?: AvailableEngineMediaService[];
}

export interface ServicePingResult {
  service: 'azure' | 'azure-speech' | 'breeze' | 'comfyui' | 'comfyui-ops';
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: string;
  path: string;
  responsePreview?: string;
  error?: string;
}

export interface ComfyUIAdminStatus {
  service?: {
    available: boolean;
    sampledAt: number | null;
    version: string | null;
    maintenance: boolean;
    native?: { healthy: boolean; queue: Record<string, unknown> | null } | null;
    error?: string;
  };
  telemetry: {
    available: boolean;
    stale: boolean;
    sampledAt: number | null;
    data: Record<string, any> | null;
    error?: string;
  };
  jobs: {
    lifetime: ComfyUIJobWindowSummary;
    last24h: ComfyUIJobWindowSummary;
    last7d: ComfyUIJobWindowSummary;
    preflight: ComfyUIJobWindowSummary;
  };
  queue: { running: ComfyUIAdminJob[]; pending: ComfyUIAdminJob[] };
}

export interface ComfyUIJobWindowSummary {
  submitted: number;
  completed: number;
  failed: number;
  cancelled: number;
  timedOut: number;
  successRate: number | null;
  durationP50Ms: number | null;
  durationP95Ms: number | null;
}

export interface ComfyUIAdminJob {
  jobId: string;
  apiKeyId: string;
  apiKeyName: string;
  promptId: string | null;
  status: string;
  source: string;
  error?: string | null;
  createdAt: number;
  updatedAt?: number | null;
  submittedAt?: number | null;
  startedAt?: number | null;
  completedAt?: number | null;
}

export interface ComfyUIAdminJobDetail extends ComfyUIAdminJob {
  lastCheckedAt?: number | null;
  payloadState: 'available' | 'unavailable';
  workflow: Record<string, unknown> | null;
  outputs: unknown[];
  snapshot: Record<string, unknown> | null;
}

export interface ComfyUIAdminJobsResponse {
  jobs: ComfyUIAdminJob[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export type {
  HardwareControlStatus,
} from '../../../server/src/hardwareControl';
export type {
  HardwareAvailability,
  HardwareCollectionState,
  HardwareGroup,
  HardwareSeriesMode,
  HardwareSnapshot,
  HardwareTarget as HardwareTargetDefinition,
  HardwareTopologyEndpoint,
} from '../../../server/src/hardwareMonitor';
export type {
  AdminPreflightJobNode,
  AdminPreflightJobPhase,
  AdminPreflightJobSnapshot,
  PreflightCheck,
  PreflightCheckStatus,
  PreflightNode,
  PreflightProfile,
  PreflightProfiles,
  PreflightReport,
  PreflightStatus,
} from '../../../server/src/preflightTypes';

export interface HardwareTopologyResponse {
  enabled: boolean;
  groups: HardwareGroup[];
  targets: HardwareTargetDefinition[];
  endpoints: HardwareTopologyEndpoint[];
}

export interface HardwareMemoryPool {
  usedBytes: number | null;
  totalBytes: number | null;
  utilizationPercent: number | null;
}

export interface HardwareSummary {
  availability: {
    freshTargets: number;
    selectedTargets: number;
  };
  load: {
    load1: number | null;
    load5: number | null;
    load15: number | null;
    logicalCores: number | null;
    normalized1: number | null;
    coverage: HardwareMetricCoverage;
  };
  cpu: {
    utilizationPercent: number | null;
    coverage: HardwareMetricCoverage;
  };
  memory: {
    usedBytes: number | null;
    totalBytes: number | null;
    utilizationPercent: number | null;
    architecture: 'host-only' | 'unified' | 'mixed';
    /** host-only (system) sub-pool; null when no target in scope uses it. */
    hostOnly: HardwareMemoryPool | null;
    /** unified sub-pool; null when no target in scope uses it. */
    unified: HardwareMemoryPool | null;
    coverage: HardwareMetricCoverage;
  };
  storage: {
    usedBytes: number | null;
    totalBytes: number | null;
    utilizationPercent: number | null;
    coverage: HardwareMetricCoverage;
  };
  acceleratorMemory: {
    usedBytes: number | null;
    totalBytes: number | null;
    utilizationPercent: number | null;
    coverage: HardwareMetricCoverage;
  };
  power: {
    drawWatts: number | null;
    limitWatts: number | null;
    coverage: HardwareMetricCoverage;
  };
  gpu: {
    utilizationPercent: number | null;
    deviceCount: number;
    coverage: HardwareMetricCoverage;
  };
  temperature: {
    temperatureC: number | null;
    source: {
      targetId: string;
      targetLabel: string;
      deviceId: string;
      deviceLabel: string;
    } | null;
    warningC: number | null;
    criticalC: number | null;
    coverage: HardwareMetricCoverage;
  };
  /** Per-domain sensor split for the device cards; both domains are null on hosts lacking them. */
  sensors: {
    cpu: {
      temperatureC: number | null;
      warningC: number | null;
      criticalC: number | null;
      powerDrawWatts: number | null;
      temperatureCoverage: HardwareMetricCoverage;
      powerCoverage: HardwareMetricCoverage;
    };
    gpu: {
      temperatureC: number | null;
      powerDrawWatts: number | null;
      temperatureCoverage: HardwareMetricCoverage;
      powerCoverage: HardwareMetricCoverage;
    };
  };
}

export interface InferenceRate {
  value: number;
  basis: 'sliding-window' | 'active-slot-mean' | 'engine-prefill-mean'
    | 'health-counter-window' | 'completed-window-uncached' | 'completed-request';
  measuredAt: number;
}

export interface InferenceSlot {
  endpointId: string;
  endpointName: string;
  targetIds: string[];
  backend: string | null;
  backendLabel?: string;
  models: string[];
  contextLength: number | null;
  state: 'pending' | 'disabled' | 'fresh' | 'stale' | 'unavailable' | 'unsupported';
  errorCode: string | null;
  sampledAt: number | null;
  lastAttemptAt: number | null;
  phase: 'idle' | 'unloaded' | 'prefilling' | 'decoding' | 'mixed' | 'unknown';
  running: number | null;
  runningBasis: 'engine' | 'occupied-slots' | 'solo-state' | 'scheduler' | 'health-inflight' | null;
  queued: number | null;
  capacity: number | null;
  decode: InferenceRate | null;
  prefill: InferenceRate | null;
  decodePeak?: number | null;
  prefillPeak?: number | null;
}

export interface HardwareCurrentTarget extends HardwareTargetDefinition {
  inferenceSlots: InferenceSlot[];
  availability: HardwareAvailability;
  collectedAt: number | null;
  sourceSampledAt: number | null;
  collectionState: HardwareCollectionState | null;
  safeErrorCode: string | null;
  latestAttempt: {
    collectedAt: number;
    state: HardwareCollectionState;
    errorCode: string | null;
  } | null;
  rebootedAt: number | null;
  snapshot: HardwareSnapshot | null;
  summary: HardwareSummary;
}

export interface HardwareStatusResponse {
  enabled: boolean;
  generatedAt: number;
  scope: {
    id: string;
    label: string;
    kind: 'fleet' | 'group' | 'target';
  };
  coverage: {
    reportingTargets: number;
    selectedTargets: number;
    state: 'complete' | 'partial';
  };
  summary: HardwareSummary;
  targets: HardwareCurrentTarget[];
}

export interface HardwareHistoryPoint {
  at: number;
  collection: {
    attempts: number;
    validSamples: number;
    availabilityPercent: number | null;
    reportingTargets?: number;
    selectedTargets?: number;
  };
  metrics: {
    load: HardwareHistoryMetricWithCores;
    normalizedLoad: HardwareHistoryMetric;
    cpu: HardwareHistoryMetricWithCores;
    memory: HardwareHistoryCapacityMetric;
    storage: HardwareHistoryCapacityMetric;
    acceleratorMemory: HardwareHistoryCapacityMetric;
    temperature: {
      max: number | null;
      source: {
        targetId: string;
        targetLabel: string;
        deviceId: string;
        deviceLabel: string;
      } | null;
    };
    power: HardwareHistoryDeviceMetric;
    gpu: HardwareHistoryDeviceMetric;
  };
}

interface HardwareHistoryMetric {
  mean: number | null;
  peak: number | null;
}

interface HardwareHistoryMetricWithCores extends HardwareHistoryMetric {
  logicalCores: number | null;
}

interface HardwareHistoryCapacityMetric {
  usedBytes: number | null;
  totalBytes: number | null;
  percent: number | null;
  maxUsedBytes: number | null;
}

interface HardwareHistoryDeviceMetric extends HardwareHistoryMetric {
  deviceCount: number;
}

export interface HardwareHistorySeries {
  id: string;
  kind: 'summary' | 'target';
  targetId?: string;
  label: string;
  points: HardwareHistoryPoint[];
  rebootMarkers: Array<{ at: number; targetId: string; cause: 'unknown' }>;
}

export interface HardwareMetricsResponse {
  scope: {
    id: string;
    label: string;
    kind: 'fleet' | 'group' | 'target';
  };
  from: number;
  to: number;
  bucketMs: number;
  seriesMode: HardwareSeriesMode;
  rangeSummary: {
    energy: {
      estimatedBoardEnergyWh: number;
      reportingTargets: number;
      selectedTargets: number;
      state: 'complete' | 'partial';
    };
  };
  series: HardwareHistorySeries[];
}

export interface OpenAiCodexLoginStatus {
  configured: boolean;
  status: 'disconnected' | 'pending' | 'connected' | 'error';
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  accountId?: string;
  error?: string;
}

export interface GitHubCopilotLoginStatus {
  configured: boolean;
  status: 'disconnected' | 'pending' | 'connected' | 'error';
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  copilotPlan?: string;
  error?: string;
}

export interface ProviderModelInfo {
  id: string;
  supportedEndpoints: string[];
  details?: Record<string, unknown>;
  upstreamModel?: Record<string, unknown>;
}

export interface ModelStat {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
  pricing: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning?: ReasoningStat[];
}

export interface ReasoningStat {
  effort: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  requests: number;
}

export interface KeyStat extends ApiKey {
  costUsd: number;
  models: ModelStat[];
}

export interface StatsResponse {
  models: ModelStat[];
  grandTotal: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    requests: number;
  };
  keys: KeyStat[];
  pricingTable: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;
}

/** Public pricing catalog served by GET /admin/api/pricing (same body the
 * App pricing page renders from GET /api/pricing). */
export interface PricingCatalog {
  currency: 'USD';
  tokenUnit: '1M tokens';
  llm: Array<{
    model: string;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    openrouter?: string;
    references?: Array<{ source: string; input: number; output: number; cacheRead: number; cacheWrite: number }>;
  }>;
  image: {
    models: string[];
    prices: Record<string, {
      inputText: number | null;
      cachedInputText: number | null;
      inputImage: number | null;
      cachedInputImage: number | null;
      outputText: number | null;
      outputImage: number | null;
    } | null>;
  };
  comfyui: { available: false; model: 'comfyui' };
}

export interface EngineEnrollmentsSnapshot {
  enabled: boolean;
  enrollments: Array<{ id: string; nameHint: string; deviceName: string | null; profile: string | null; createdAt: number; expiresAt: number; usedAt: number | null; controlEnabled?: boolean }>;
}

export function watchEngineEnrollments(onSnapshot: (snapshot: EngineEnrollmentsSnapshot) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const stream = new EventSource('/admin/api/engine/enrollment-events');
  stream.onmessage = ({ data }) => {
    let snapshot: EngineEnrollmentsSnapshot;
    try { snapshot = JSON.parse(data); } catch { return; }
    onSnapshot(snapshot);
  };
  return () => stream.close();
}

function bounceToLogin(): never {
  window.location.href = '/admin/login';
  // Caller never sees the rejection because the page is navigating.
  throw new Error('not authenticated');
}

async function ensureCsrf(): Promise<string> {
  if (csrfToken) return csrfToken;
  const r = await fetch('/admin/api/csrf', { credentials: 'include', redirect: 'manual' });
  if (r.status === 401 || r.type === 'opaqueredirect') bounceToLogin();
  const data = await r.json();
  csrfToken = data.csrfToken;
  return csrfToken!;
}

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  const r = await fetch(url, { credentials: 'include', redirect: 'manual', signal });
  if (r.status === 401 || r.type === 'opaqueredirect') bounceToLogin();
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

async function send<T>(method: 'POST' | 'PUT' | 'DELETE' | 'PATCH', url: string, body?: unknown): Promise<T> {
  const token = await ensureCsrf();
  const r = await fetch(url, {
    method,
    credentials: 'include',
    headers: {
      'X-CSRF-Token': token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  if (r.status === 401 || r.type === 'opaqueredirect') bounceToLogin();
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

async function startPreflight(profiles: PreflightProfiles): Promise<AdminPreflightJobSnapshot> {
  const token = await ensureCsrf();
  const r = await fetch('/admin/api/preflight', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'X-CSRF-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ profiles }),
    redirect: 'manual',
  });
  if (r.status === 401 || r.type === 'opaqueredirect') bounceToLogin();
  if (r.status === 409) {
    const conflict = await r.json() as { snapshot?: AdminPreflightJobSnapshot };
    if (conflict.snapshot) return conflict.snapshot;
    throw new Error('A preflight job is already running.');
  }
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}

async function cancelPreflight(): Promise<AdminPreflightJobSnapshot> {
  return send<AdminPreflightJobSnapshot>('POST', '/admin/api/preflight/cancel', {});
}

async function retryPreflight(nodeId: string): Promise<AdminPreflightJobSnapshot> {
  return send<AdminPreflightJobSnapshot>('POST', '/admin/api/preflight/retry', { nodeId });
}

export function preflightWebSocketUrl(location: Pick<Location, 'protocol' | 'host'>): string {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/admin/api/preflight/ws`;
}

function watchPreflight(
  onSnapshot: (snapshot: AdminPreflightJobSnapshot) => void,
  onDisconnect: () => void,
): () => void {
  const socket = new WebSocket(preflightWebSocketUrl(window.location));
  let stopped = false;
  socket.addEventListener('message', (event) => {
    try {
      onSnapshot(JSON.parse(String(event.data)) as AdminPreflightJobSnapshot);
    } catch {
      // Ignore a malformed transport message and wait for the next SQL snapshot.
    }
  });
  socket.addEventListener('close', () => {
    if (!stopped) onDisconnect();
  });
  socket.addEventListener('error', () => socket.close());
  return () => {
    stopped = true;
    socket.close();
  };
}

export const api = {
  csrf: ensureCsrf,
  preflight: () => get<AdminPreflightJobSnapshot>('/admin/api/preflight'),
  startPreflight,
  cancelPreflight,
  retryPreflight,
  watchPreflight,
  listKeys: () => get<ApiKey[]>('/admin/api/keys'),
  pricing: () => get<PricingCatalog>('/admin/api/pricing'),
  providers: () => get<ProviderInfo[]>('/admin/api/providers'),
  pingProviders: (category: 'llm' | 'all' = 'all') => send<{ results: ProviderPingResult[] }>('POST', '/admin/api/providers/ping', { category }),
  pingProvider: (provider: Provider | ExtraProvider, body: Partial<ServiceSettings> = {}) => send<{ results: ProviderPingResult[] }>('POST', `/admin/api/providers/${encodeURIComponent(provider)}/ping`, body),
  pingSelfHostEndpoint: (body: { id?: string; name?: string; baseUrl: string; apiKey?: string }) => send<ProviderPingResult>('POST', '/admin/api/providers/self-host/endpoints/ping', body),
  pingSavedSelfHostEndpoint: (id: string) => send<ProviderPingResult>('POST', `/admin/api/providers/self-host/endpoints/${encodeURIComponent(id)}/ping`, {}),
  detectProviders: () => send<ProviderInfo[]>('POST', '/admin/api/providers/detect', {}),
  selfHostEndpoints: () => get<SelfHostEndpointInfo[]>('/admin/api/providers/self-host/endpoints'),
  detectSelfHostEndpoint: (body: { id?: string; name?: string; baseUrl: string; apiKey?: string }) => send<SelfHostDetectionResult>('POST', '/admin/api/providers/self-host/endpoints/detect', body),
  detectSavedSelfHostEndpoint: (id: string) => send<SelfHostDetectionResult>('POST', `/admin/api/providers/self-host/endpoints/${encodeURIComponent(id)}/detect`, {}),
  createSelfHostEndpoint: (body: { name: string; baseUrl: string; apiKey?: string; enabled?: boolean }) => send<SelfHostEndpointInfo>('POST', '/admin/api/providers/self-host/endpoints', body),
  updateSelfHostEndpoint: (id: string, body: { name?: string; baseUrl?: string; apiKey?: string | null; enabled?: boolean }) => send<SelfHostEndpointInfo>('PATCH', `/admin/api/providers/self-host/endpoints/${encodeURIComponent(id)}`, body),
  deleteSelfHostEndpoint: (id: string) => send<{ ok: true }>('DELETE', `/admin/api/providers/self-host/endpoints/${encodeURIComponent(id)}`),
  services: () => get<ServicesConfig>('/admin/api/services'),
  saveServices: (body: Partial<ServiceSettings>) => send<ServicesConfig>('PATCH', '/admin/api/services', body),
  pingService: (service: 'azure' | 'azure-speech' | 'breeze' | 'comfyui' | 'comfyui-ops', body: { foundryImageEndpoint?: string; foundryImageKey?: string; azureSpeechRegion?: string; azureSpeechKey?: string; breezeTtsBaseUrl?: string; breezeTtsEngine?: EngineServiceRef | null; comfyuiBaseUrl?: string; comfyuiEngine?: EngineServiceRef | null }) => send<ServicePingResult>('POST', '/admin/api/services/ping', { service, ...body }),
  hardwareTopology: (signal?: AbortSignal) => get<HardwareTopologyResponse>('/admin/api/hardware/topology', signal),
  hardwareControl: (signal?: AbortSignal) => get<{ enabled: boolean; targets: HardwareControlStatus[] }>('/admin/api/hardware/control', signal),
  setHardwareService: (targetId: string, id: string, action: 'start' | 'stop') => send<{ operation: { state: string } }>(
    'POST', `/admin/api/hardware/control/${encodeURIComponent(targetId)}`, { service: { id, action } },
  ),
  createEngineEnrollment: () => send<{ id: string; command: string; windowsCommand: string }>(
    'POST', '/admin/api/engine/enrollments',
  ),
  engineEnrollments: () => get<EngineEnrollmentsSnapshot>(
    '/admin/api/engine/enrollments',
  ),
  revokeEngineEnrollment: (id: string) => send<void>('DELETE', `/admin/api/engine/enrollments/${encodeURIComponent(id)}`),
  hardwareStatus: (scope: string, signal?: AbortSignal) => {
    const query = new URLSearchParams({ scope });
    return get<HardwareStatusResponse>(`/admin/api/hardware/status?${query}`, signal);
  },
  hardwareMetrics: (
    input: { scope: string; from: number; to: number; series: HardwareSeriesMode },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams({
      scope: input.scope,
      from: String(input.from),
      to: String(input.to),
      series: input.series,
    });
    return get<HardwareMetricsResponse>(`/admin/api/hardware/metrics?${query}`, signal);
  },
  comfyuiStatus: () => get<ComfyUIAdminStatus>('/admin/api/comfyui/status'),
  comfyuiJobs: (limit = 25, offset = 0) => get<ComfyUIAdminJobsResponse>(`/admin/api/comfyui/jobs?limit=${limit}&offset=${offset}`),
  comfyuiJobDetail: (jobId: string) => get<ComfyUIAdminJobDetail>(`/admin/api/comfyui/jobs/${encodeURIComponent(jobId)}`),
  comfyuiMetrics: (from: number, to: number) => get<{ samples: Array<{ sampledAt: number; data: Record<string, any> }> }>(`/admin/api/comfyui/metrics?from=${from}&to=${to}`),
  comfyuiQueueAction: (body: { action: 'cancel'; jobId: string }) => send<{ ok: true }>('POST', '/admin/api/comfyui/queue/actions', body),
  comfyuiModels: () => get<{ models?: ComfyUIModel[] }>('/admin/api/comfyui/models'),
  comfyuiModelDownloads: () => get<{ downloads?: ComfyUIModelDownload[] }>('/admin/api/comfyui/models/downloads'),
  comfyuiModelDownload: (body: { category: string; filename: string; url: string }) => send<ComfyUIModelDownload>('POST', '/admin/api/comfyui/models/download', body),
  comfyuiModelDownloadCancel: (jobId: string) => send<ComfyUIModelDownload>('POST', `/admin/api/comfyui/models/download/${encodeURIComponent(jobId)}/cancel`, {}),
  comfyuiModelDelete: (body: { category: string; filename: string }) => send<{ ok: true }>('POST', '/admin/api/comfyui/models/delete', body),
  openAiCodexLogin: () => send<OpenAiCodexLoginStatus>('POST', '/admin/api/providers/openai-codex/login'),
  openAiCodexLoginStatus: () => get<OpenAiCodexLoginStatus>('/admin/api/providers/openai-codex/login'),
  openAiCodexLogout: () => send<{ ok: true }>('DELETE', '/admin/api/providers/openai-codex/login'),
  openAiCodexCancelLogin: () => send<{ ok: true }>('POST', '/admin/api/providers/openai-codex/login/cancel'),
  githubCopilotLogin: () => send<GitHubCopilotLoginStatus>('POST', '/admin/api/providers/copilot/login'),
  githubCopilotLoginStatus: () => get<GitHubCopilotLoginStatus>('/admin/api/providers/copilot/login'),
  githubCopilotLogout: () => send<{ ok: true }>('DELETE', '/admin/api/providers/copilot/login'),
  githubCopilotCancelLogin: () => send<{ ok: true }>('POST', '/admin/api/providers/copilot/login/cancel'),
  stats:    () => get<StatsResponse>('/admin/api/stats'),
  models: (params: { days: number; surface?: UsageSurface; keyId?: string }) =>
    get<{ models: string[]; providerModels: Array<{ provider: string | null; model: string }> }>(`/admin/api/stats/models?${usageSearchParams(params)}`),
  daily: (params: { days: number; metric?: string; model?: string; provider?: string; providerIsNull?: boolean; keyId?: string; surface?: UsageSurface }) =>
    get<{
      days: number;
      summary: UsageTotals;
      series: DailyRow[];
      byKey: DailyByKeyRow[] | null;
      byModel: DailyByModelRow[];
      model: string | null;
      keyId: string | null;
    }>(`/admin/api/stats/daily?${usageSearchParams(params)}`),
  perf: (params: { days: number; model?: string; provider?: string; providerIsNull?: boolean; keyId?: string; surface?: UsageSurface }) =>
    get<Omit<PerfStatsResponse, 'dates' | 'rows'>>(`/admin/api/stats/perf?view=points&${usageSearchParams(params)}`),
  recent: (params: { days: number; model?: string; provider?: string; providerIsNull?: boolean; keyId?: string; surface?: UsageSurface; limit?: number; offset?: number }) =>
    get<{ rows: UsageRecentRow[]; total: number }>(`/admin/api/stats/recent?${usageSearchParams(params)}`),
  createKey: (name: string) => send<{ key: string; id: string; name: string; keyPrefix: string; createdAt: number }>('POST', '/admin/api/keys', { name }),
  patchKey:  (id: string, body: import('../../../server/src/settingsPatch').DeepPartial<Partial<ApiKey>>) => send<{ ok: true }>('PATCH', `/admin/api/keys/${id}`, body),
  deleteKey: (id: string) => send<{ ok: true }>('DELETE', `/admin/api/keys/${id}`),
  logout: async () => {
    const token = await ensureCsrf();
    await fetch('/admin/logout', { method: 'POST', credentials: 'include', headers: { 'X-CSRF-Token': token }, redirect: 'manual' });
    window.location.href = '/admin/login';
  },
  revokeAllSessions: async () => {
    const token = await ensureCsrf();
    await fetch('/admin/api/sessions/revoke-all', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': token },
      redirect: 'manual',
    });
    window.location.href = '/admin/login';
  },
};
