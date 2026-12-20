import { runCodexSearchChecks } from './preflightCodexSearch';
import * as fs from 'fs';
import * as path from 'path';
import { hasCopilotCredentials } from './token';
import {
  MODEL_PRICING,
  createKey,
  deleteKey,
  listKeys,
  updateKey,
  verifyKey,
  verifyKeyDetailed,
} from './auth';
import type {
  PreflightCheck,
  PreflightCheckStatus,
  PreflightGroup,
  PreflightNode,
  PreflightProfiles,
  PreflightReport,
  PreflightStatus,
} from './preflightTypes';
import { getDb } from './db';
import { getGitHubCopilotLoginStatus } from './githubCopilotAuth';
import { getOpenAiCodexLoginStatus } from './openaiCodexAuth';
import {
  getProviderDiagnosticStates,
  type ProviderCatalogState,
} from './providerCatalog';
import { getActiveProviders, type Provider } from './providers';
import { LLM_PROVIDER_NAMES as providerNames, EXTRA_PROVIDER, EXTRA_DISPLAY_ORDER, type ExtraProvider } from './providerTypes';
import { listSelfHostEndpointRecords, listSelfHostEndpoints } from './selfHostEndpoints';
import { pingService, type ServicePingResult } from './servicePing';
import { publicServiceConfig } from './serviceConfig';
import { byModel, daily, dailyByKey, summary } from './stats';
import { getImageModels } from './config';
import { agentConfigValid, loadAgentConfig } from './agent';
import {
  runAzureE2e,
  type AzureE2eStage,
  type MediaE2eResult,
} from './preflightMedia';
import {
  buildProviderPreflightCases,
  defaultPublicHubBaseUrl,
  normalizePreflightProfiles,
  runLlmPreflightCases,
} from './preflightLlm';
import {
  piWebAgentNeedsHubProbeKey,
  resolvePiPreflightHubBaseUrl,
  runPiWebAgentChecks,
} from './preflightPiWeb';
import { fetchAndValidateCodexModelsApi } from './preflightModels';

export {
  type PreflightCheck,
  type PreflightCheckStatus,
  type PreflightGroup,
  type PreflightNode,
  type PreflightReport,
  type PreflightStatus,
} from './preflightTypes';

export type PreflightProgressEvent =
  | { type: 'check-start'; node: PreflightNode }
  | { type: 'check'; check: PreflightCheck };

type PreflightListener = (event: PreflightProgressEvent) => void;
function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function check(
  id: string,
  group: PreflightGroup,
  label: string,
  status: PreflightCheckStatus,
  reason: string,
  startedAt: number,
  parentId?: string,
): PreflightCheck {
  return { id, group, label, status, reason, durationMs: Date.now() - startedAt, ...(parentId ? { parentId } : {}) };
}

export function failedCheck(id: string, group: PreflightGroup, label: string, error: unknown, startedAt: number, parentId?: string): PreflightCheck {
  return check(id, group, label, 'fail', message(error), startedAt, parentId);
}

export function skippedCheck(id: string, group: PreflightGroup, label: string, reason: string, parentId?: string): PreflightCheck {
  return check(id, group, label, 'skipped', reason, Date.now(), parentId);
}

function cleanupProbeKey(id: string): void {
  try {
    getDb().prepare('DELETE FROM requests WHERE api_key_id = ?').run(id);
  } finally {
    deleteKey(id);
  }
}

function databaseCheck(): PreflightCheck {
  const startedAt = Date.now();
  try {
    const db = getDb();
    const quickRows = db.prepare('PRAGMA quick_check').all() as Record<string, unknown>[];
    const quickMessages = quickRows.flatMap((row) => Object.values(row).map(String));
    if (quickMessages.length !== 1 || quickMessages[0] !== 'ok') {
      return check('core.database', 'Core', 'Database integrity', 'fail', quickMessages.join('; ') || 'quick_check returned no result', startedAt);
    }
    const foreignKeyRows = db.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyRows.length > 0) {
      return check('core.database', 'Core', 'Database integrity', 'fail', `${foreignKeyRows.length} foreign-key violation(s) found`, startedAt);
    }
    return check('core.database', 'Core', 'Database integrity', 'pass', 'SQLite quick_check passed and no foreign-key violations were found.', startedAt);
  } catch (error) {
    return failedCheck('core.database', 'Core', 'Database integrity', error, startedAt);
  }
}

function apiKeyCrudCheck(): PreflightCheck {
  const startedAt = Date.now();
  const originalCount = listKeys().length;
  let createdId: string | null = null;
  try {
    const probeName = `__preflight__${Date.now()}`;
    const created = createKey(probeName);
    createdId = created.id;
    if (verifyKey(created.key)?.id !== created.id) throw new Error('Created key could not authenticate');

    updateKey(created.id, { name: `${probeName}-updated`, enabled: false });
    const disabled = verifyKeyDetailed(created.key);
    if (disabled.ok || disabled.reason !== 'key_disabled') throw new Error('Key disable path did not take effect');

    updateKey(created.id, { enabled: true });
    if (verifyKey(created.key)?.id !== created.id) throw new Error('Key re-enable path did not take effect');

    deleteKey(created.id);
    createdId = null;
    if (listKeys().length !== originalCount) throw new Error('Temporary key cleanup changed the key count');
    return check(
      'core.api-keys',
      'Core',
      'API key management',
      'pass',
      `Create, authenticate, update, disable, re-enable, and delete passed. ${originalCount} persistent key(s) unchanged.`,
      startedAt,
    );
  } catch (error) {
    return failedCheck('core.api-keys', 'Core', 'API key management', error, startedAt);
  } finally {
    if (createdId) {
      try { deleteKey(createdId); } catch { /* best-effort cleanup */ }
    }
  }
}

function usageCheck(): PreflightCheck {
  const startedAt = Date.now();
  try {
    const total = summary();
    const models = byModel();
    const series = daily({ days: 7 });
    const byKey = dailyByKey({ days: 7 });
    const pricingCount = Object.keys(MODEL_PRICING).length;
    // daily() zero-fills every calendar day the rolling 7-day window intersects,
    // which is 8 slots (days+1) rather than 7. Require at least the expected
    // coverage instead of an exact count so a healthy axis never trips this check.
    if (!Number.isFinite(total.requests) || series.length < 7 || pricingCount === 0) {
      throw new Error('Usage or pricing data has an invalid shape');
    }
    return check(
      'core.usage',
      'Core',
      'Usage and pricing',
      'pass',
      `${total.requests} request(s), ${models.length} model row(s), ${byKey.length} daily key row(s), and ${pricingCount} pricing rule(s) loaded.`,
      startedAt,
    );
  } catch (error) {
    return failedCheck('core.usage', 'Core', 'Usage and pricing', error, startedAt);
  }
}

function webAssetsCheck(): PreflightCheck {
  const startedAt = Date.now();
  try {
    const root = path.resolve(__dirname, '..', '..');
    const required = [
      path.join(root, 'public', 'admin', 'index.html'),
      path.join(root, 'public', 'app', 'index.html'),
    ];
    const missing = required.filter((file) => !fs.existsSync(file));
    if (missing.length > 0) throw new Error(`Missing built asset(s): ${missing.map((file) => path.relative(root, file)).join(', ')}`);
    return check('core.web-assets', 'Core', 'Admin and App web assets', 'pass', 'Both production web shells are present.', startedAt);
  } catch (error) {
    return failedCheck('core.web-assets', 'Core', 'Admin and App web assets', error, startedAt);
  }
}

function settingsReadCheck(): PreflightCheck {
  const startedAt = Date.now();
  try {
    const endpoints = listSelfHostEndpoints();
    const services = publicServiceConfig();
    return check(
      'core.settings',
      'Core',
      'Settings storage',
      'pass',
      `${endpoints.length} self-host endpoint(s); Azure ${services.azure.configured ? 'configured' : 'not configured'}; ComfyUI ${services.comfyui.configured ? 'configured' : 'not configured'}.`,
      startedAt,
    );
  } catch (error) {
    return failedCheck('core.settings', 'Core', 'Settings storage', error, startedAt);
  }
}

function subscriptionCheck(
  id: string,
  label: string,
  status: { configured: boolean; status: string; error?: string },
  startedAt: number,
): PreflightCheck {
  if (status.status === 'error') return check(id, 'Accounts', label, 'fail', status.error || 'Account state is error.', startedAt);
  if (status.configured && status.status === 'connected') return check(id, 'Accounts', label, 'pass', 'Account credentials are connected.', startedAt);
  if (status.status === 'pending') return check(id, 'Accounts', label, 'warning', 'Device login is waiting for completion.', startedAt);
  return check(id, 'Accounts', label, 'warning', 'Account is not connected; related provider checks are optional.', startedAt);
}

function catalogChecks(states: ProviderCatalogState[], startedAt: number): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  for (const state of states) {
    const name = providerNames[state.provider];
    const status: PreflightStatus = !state.configured ? 'warning' : state.available && state.models.length > 0 ? 'pass' : 'fail';
    const reason = !state.configured
      ? 'Provider is not configured.'
      : state.available && state.models.length > 0
        ? `${state.models.length} model(s) detected.`
        : state.unavailableReason || 'Configured provider has no available models.';
    const providerId = `provider.catalog.${state.provider}`;
    checks.push(check(providerId, 'Providers', `${name} · Detect`, status, reason, startedAt));

    for (const endpoint of state.endpointDetails ?? []) {
      const endpointStatus: PreflightStatus = !endpoint.enabled ? 'warning' : endpoint.available ? 'pass' : 'fail';
      const endpointReason = !endpoint.enabled
        ? 'Endpoint is disabled.'
        : endpoint.available
          ? `${endpoint.modelCount} model(s); ${(endpoint.routeAvailableEndpoints ?? []).join(', ') || 'model route detected'}.`
          : endpoint.unavailableReason || 'Endpoint is enabled but unavailable.';
      checks.push(check(`provider.endpoint.${endpoint.id}`, 'Providers', `Self-host · ${endpoint.name} · Detect`, endpointStatus, endpointReason, startedAt, providerId));
    }
  }
  return checks;
}

export function missingProviderCatalogChecks(
  active: readonly Provider[],
  states: readonly Pick<ProviderCatalogState, 'provider'>[],
  startedAt: number,
): PreflightCheck[] {
  const found = new Set(states.map((state) => state.provider));
  return active.filter((provider) => !found.has(provider)).map((provider) =>
    check(
      `provider.catalog.${provider}`,
      'Providers',
      `${providerNames[provider]} · Detect`,
      'fail',
      'Provider is missing from diagnostic results.',
      startedAt,
    ),
  );
}

const modelsApiNode: PreflightNode = {
  id: 'provider.models-api',
  group: 'Providers',
  label: 'Hub model API · Validate Codex metadata',
};

async function modelsApiCheck(hubBaseUrl: string, signal?: AbortSignal): Promise<PreflightCheck> {
  const startedAt = Date.now();
  let probeKeyId: string | null = null;
  try {
    const probeKey = createKey(`__preflight_models_api__${Date.now()}`);
    probeKeyId = probeKey.id;
    const result = await fetchAndValidateCodexModelsApi(hubBaseUrl, probeKey.key, signal);
    return check(modelsApiNode.id, modelsApiNode.group, modelsApiNode.label, result.status, result.reason, startedAt);
  } catch (error) {
    throwIfAborted(signal);
    return failedCheck(modelsApiNode.id, modelsApiNode.group, modelsApiNode.label, error, startedAt);
  } finally {
    if (probeKeyId) cleanupProbeKey(probeKeyId);
  }
}

const azureStageNodes: Record<AzureE2eStage, PreflightNode> = {
  generate: { id: 'service.azure.e2e.generate', group: 'Extra services', label: 'Azure image service · Generate minimal image', parentId: 'service.azure.ping' },
  artifact: { id: 'service.azure.e2e.artifact', group: 'Extra services', label: 'Azure image service · Validate image artifact', parentId: 'service.azure.e2e.generate' },
};

function mediaCheck<Stage extends string>(node: PreflightNode, row: MediaE2eResult<Stage>): PreflightCheck {
  return {
    ...node,
    status: row.status,
    reason: row.reason,
    durationMs: row.durationMs,
  };
}

type ExtraPingService = 'azure' | 'azure-speech' | 'breeze' | 'comfyui';
const EXTRA_PREFLIGHT_PROBES: Record<ExtraProvider, { service: ExtraPingService; configured: (config: ReturnType<typeof publicServiceConfig>) => boolean }> = {
  [EXTRA_PROVIDER.azureFoundry]: { service: 'azure', configured: (config) => config.azure.configured },
  [EXTRA_PROVIDER.azureSpeech]: { service: 'azure-speech', configured: (config) => config.azureSpeech.configured },
  [EXTRA_PROVIDER.breezeTts]: { service: 'breeze', configured: (config) => config.breezeTts.configured },
  [EXTRA_PROVIDER.comfyui]: { service: 'comfyui', configured: (config) => config.comfyui.configured },
};
const SERVICE_LABELS: Record<ExtraPingService | 'comfyui-ops' | 'comfyui-queue', string> = {
  azure: 'Azure image service · Ping',
  'azure-speech': 'Azure AI Speech · Ping',
  breeze: 'Breeze TTS · Ping',
  'comfyui-ops': 'ComfyUI Ops · Ping',
  comfyui: 'ComfyUI service · System stats',
  'comfyui-queue': 'ComfyUI service · Queue status',
};
function serviceCheck(service: ExtraPingService | 'comfyui-ops' | 'comfyui-queue', configured: boolean, result: ServicePingResult | null, startedAt: number): PreflightCheck {
  const label = SERVICE_LABELS[service];
  const id = service === 'comfyui-queue' ? 'service.comfyui.queue' : `service.${service}.ping`;
  if (!configured) return check(id, 'Extra services', label, 'warning', 'Service is not configured.', startedAt);
  if (!result) return check(id, 'Extra services', label, 'fail', 'Configured service returned no ping result.', startedAt);
  return check(
    id,
    'Extra services',
    label,
    result.ok ? 'pass' : 'fail',
    result.ok
      ? `${result.path} responded${result.status ? ` with HTTP ${result.status}` : ''}.${service === 'comfyui-queue' && result.responsePreview ? ` ${result.responsePreview}.` : ''}`
      : result.error || `Ping failed${result.status ? ` with HTTP ${result.status}` : ''}.`,
    startedAt,
  );
}

/** Probe every registered Extra provider, including unconfigured entries. */
export async function runExtraProviderPreflightChecks(
  config: ReturnType<typeof publicServiceConfig>,
  onStart: (node: PreflightNode) => void,
  signal?: AbortSignal,
): Promise<PreflightCheck[]> {
  const startedAt = Date.now();
  return Promise.all(EXTRA_DISPLAY_ORDER.map(async (provider) => {
    const probe = EXTRA_PREFLIGHT_PROBES[provider];
    const configured = probe.configured(config);
    onStart({ id: `service.${probe.service}.ping`, group: 'Extra services', label: SERVICE_LABELS[probe.service] });
    const result = configured ? await pingService(probe.service, {}, signal).catch((error) => {
      throwIfAborted(signal);
      return null;
    }) : null;
    return serviceCheck(probe.service, configured, result, startedAt);
  }));
}

export function summarizePreflight(checks: PreflightCheck[]): Pick<PreflightReport, 'status' | 'summary'> {
  const summary: Record<PreflightCheckStatus, number> = { pass: 0, warning: 0, fail: 0, skipped: 0 };
  for (const row of checks) summary[row.status] += 1;
  return {
    status: summary.fail > 0 ? 'fail' : summary.warning > 0 ? 'warning' : 'pass',
    summary,
  };
}

function retryFailure(target: PreflightNode, startedAt: number, reason: string): PreflightCheck {
  return failedCheck(target.id, target.group, target.label, new Error(reason), startedAt, target.parentId);
}

async function retryProviderNode(
  target: PreflightNode,
  profiles: PreflightProfiles,
  hubBaseUrl: string,
  signal?: AbortSignal,
): Promise<PreflightCheck> {
  const startedAt = Date.now();
  throwIfAborted(signal);
  let states: ProviderCatalogState[];
  try {
    states = await getProviderDiagnosticStates({ force: true, signal });
  } catch (error) {
    throwIfAborted(signal);
    return retryFailure(target, startedAt, message(error));
  }

  const catalogResult = catalogChecks(states, startedAt).find((row) => row.id === target.id);
  if (catalogResult) return catalogResult;

  const cases = buildProviderPreflightCases(states, profiles);
  const targetCase = cases.find((row) => row.id === target.id);
  if (!targetCase) {
    return retryFailure(target, startedAt, 'This provider check is no longer available in the current catalog.');
  }
  const prerequisite = targetCase.prerequisiteCaseId
    ? cases.find((row) => row.id === targetCase.prerequisiteCaseId)
    : undefined;
  if (targetCase.prerequisiteCaseId && !prerequisite) {
    return retryFailure(target, startedAt, 'The provider check prerequisite is no longer available in the current catalog.');
  }

  const probeKey = createKey(`__preflight_llm_retry__${Date.now()}`);
  try {
    const rows = await runLlmPreflightCases(
      prerequisite ? [prerequisite, targetCase] : [targetCase],
      {
        hubBaseUrl,
        hubPublicBaseUrl: defaultPublicHubBaseUrl(),
        hubApiKey: probeKey.key,
        selfHostEndpoints: listSelfHostEndpointRecords(),
        signal,
      },
    );
    return rows.find((row) => row.id === target.id)
      ?? retryFailure(target, startedAt, 'The provider retry returned no result for this node.');
  } finally {
    cleanupProbeKey(probeKey.id);
  }
}

async function retryPiNode(
  target: PreflightNode,
  hubBaseUrl: string,
): Promise<PreflightCheck> {
  const startedAt = Date.now();
  // The Pi SDK/model checks need a fresh provider catalog. If that catalog is
  // temporarily unavailable, still retry the bridge health/policy chain so a
  // transient catalog outage does not prevent a useful health retry.
  let states: ProviderCatalogState[] = [];
  try {
    states = await getProviderDiagnosticStates({ force: true });
  } catch {
    states = [];
  }
  const piConfig = loadAgentConfig();
  const needsProbeKey = agentConfigValid(piConfig) && piWebAgentNeedsHubProbeKey(states);
  let probeKeyId: string | null = null;
  const rows: PreflightCheck[] = [];
  try {
    const probeKey = needsProbeKey ? createKey(`__preflight_agent_retry__${Date.now()}`) : null;
    probeKeyId = probeKey?.id ?? null;
    await runPiWebAgentChecks({
      states,
      hubBaseUrl: resolvePiPreflightHubBaseUrl(hubBaseUrl),
      ...(probeKey ? { hubApiKey: probeKey.key } : {}),
      onResult: (row) => rows.push(row),
    });
  } finally {
    if (probeKeyId) cleanupProbeKey(probeKeyId);
  }
  return rows.find((row) => row.id === target.id)
    ?? retryFailure(target, startedAt, 'The Pi bridge retry returned no result for this node.');
}

async function retryCodexSearchNode(target: PreflightNode, hubBaseUrl: string, signal?: AbortSignal): Promise<PreflightCheck> {
  const key = createKey(`__preflight_search_retry__${Date.now()}`);
  try {
    const rows = await runCodexSearchChecks({ hubBaseUrl: resolvePiPreflightHubBaseUrl(hubBaseUrl), hubApiKey: key.key, signal });
    return rows.find(row => row.id === target.id) ?? retryFailure(target, Date.now(), 'Search retry returned no result.');
  } finally { cleanupProbeKey(key.id); }
}

async function retryAzureNode(
  target: PreflightNode,
  hubBaseUrl: string,
  signal?: AbortSignal,
): Promise<PreflightCheck> {
  const startedAt = Date.now();
  const services = publicServiceConfig();
  const ping = services.azure.configured ? await pingService('azure', {}, signal) : null;
  if (!ping?.ok) {
    return retryFailure(
      target,
      startedAt,
      `Azure ping prerequisite failed: ${ping?.error ?? 'service is not configured'}`,
    );
  }

  const imageModels = getImageModels();
  const probeModel = imageModels.find((model) => model === 'gpt-image-1.5') ?? imageModels[0];
  if (!probeModel) return retryFailure(target, startedAt, 'No image model is configured for the Azure retry.');

  const probeKey = createKey(`__preflight_e2e_retry__${Date.now()}`);
  try {
    const stage = target.id === azureStageNodes.generate.id ? 'generate' : 'artifact';
    const rows = await runAzureE2e(hubBaseUrl, probeKey.key, probeModel, {}, { signal });
    const row = rows.find((item) => item.stage === stage);
    return row
      ? mediaCheck(azureStageNodes[stage], row)
      : retryFailure(target, startedAt, 'The Azure retry returned no result for this node.');
  } finally {
    cleanupProbeKey(probeKey.id);
  }
}

/** Re-run one previously failed Admin node without clearing the rest of the report. */
export async function runAdminPreflightNode(
  target: PreflightNode,
  options: {
    hubBaseUrl: string;
    profiles: PreflightProfiles;
    signal?: AbortSignal;
  },
): Promise<PreflightCheck> {
  throwIfAborted(options.signal);
  const extraProbe = EXTRA_DISPLAY_ORDER.map((provider) => EXTRA_PREFLIGHT_PROBES[provider])
    .find((probe) => target.id === `service.${probe.service}.ping`);
  if (extraProbe) {
    const startedAt = Date.now();
    const configured = extraProbe.configured(publicServiceConfig());
    const result = configured ? await pingService(extraProbe.service, {}, options.signal) : null;
    return serviceCheck(extraProbe.service, configured, result, startedAt);
  }
  switch (target.id) {
    case 'core.admin-auth':
      return check(target.id, target.group, target.label, 'pass', 'This authenticated, CSRF-protected retry was accepted.', Date.now(), target.parentId);
    case 'core.database':
      return databaseCheck();
    case 'core.api-keys':
      return apiKeyCrudCheck();
    case 'core.usage':
      return usageCheck();
    case 'core.settings':
      return settingsReadCheck();
    case 'core.web-assets':
      return webAssetsCheck();
    case 'provider.models-api':
      return modelsApiCheck(options.hubBaseUrl, options.signal);
    case 'account.openai': {
      const startedAt = Date.now();
      const status = await getOpenAiCodexLoginStatus().catch((error) => ({
        configured: false,
        status: 'error',
        error: message(error),
      }));
      return subscriptionCheck(target.id, target.label, status, startedAt);
    }
    case 'account.copilot': {
      if (!hasCopilotCredentials()) {
        return subscriptionCheck(target.id, target.label, { configured: false, status: 'disconnected' }, Date.now());
      }
      const startedAt = Date.now();
      const status = await getGitHubCopilotLoginStatus().catch((error) => ({
        configured: false,
        status: 'error',
        error: message(error),
      }));
      return subscriptionCheck(target.id, target.label, status, startedAt);
    }
    case 'service.comfyui-ops.ping': {
      const startedAt = Date.now();
      const services = publicServiceConfig();
      const result = services.comfyuiOps.configured ? await pingService('comfyui-ops', {}, options.signal) : null;
      return serviceCheck('comfyui-ops', services.comfyuiOps.configured, result, startedAt);
    }
    case 'service.comfyui.queue': {
      const startedAt = Date.now();
      const services = publicServiceConfig();
      const result = services.comfyui.configured ? await pingService('comfyui-queue', {}, options.signal) : null;
      return serviceCheck('comfyui-queue', services.comfyui.configured, result, startedAt);
    }
    case 'service.azure.e2e.generate':
    case 'service.azure.e2e.artifact':
      return retryAzureNode(target, options.hubBaseUrl, options.signal);
    case 'service.codex-search.health':
    case 'service.codex-search.models':
    case 'service.codex-search.smoke':
      return retryCodexSearchNode(target, options.hubBaseUrl, options.signal);
    case 'service.pi-agent.health':
    case 'service.pi-agent.registration':
    case 'service.pi-agent.sdk':
    case 'service.pi-agent.smoke':
      return retryPiNode(target, options.hubBaseUrl);
    default:
      if (target.group === 'Providers') {
        return retryProviderNode(target, options.profiles, options.hubBaseUrl, options.signal);
      }
      return retryFailure(target, Date.now(), 'This preflight node does not support retry.');
  }
}

async function performPreflight(
  hubBaseUrl: string,
  profiles: PreflightProfiles,
  onEvent?: PreflightListener,
  signal?: AbortSignal,
): Promise<PreflightReport> {
  const startedAt = Date.now();
  const checks: PreflightCheck[] = [];
  const begin = (node: PreflightNode) => onEvent?.({ type: 'check-start', node });
  const record = (...rows: PreflightCheck[]) => {
    checks.push(...rows);
    for (const row of rows) onEvent?.({ type: 'check', check: row });
  };

  begin({ id: 'core.admin-auth', group: 'Core', label: 'Admin session and CSRF' });
  record(
    check(
      'core.admin-auth',
      'Core',
      'Admin session and CSRF',
      'pass',
      'This authenticated, CSRF-protected preflight request was accepted.',
      startedAt,
    ),
  );
  throwIfAborted(signal);
  begin({ id: 'core.database', group: 'Core', label: 'Database integrity' });
  record(databaseCheck());
  throwIfAborted(signal);
  begin({ id: 'core.api-keys', group: 'Core', label: 'API key management' });
  record(apiKeyCrudCheck());
  throwIfAborted(signal);
  begin({ id: 'core.usage', group: 'Core', label: 'Usage and pricing' });
  record(usageCheck());
  throwIfAborted(signal);
  begin({ id: 'core.settings', group: 'Core', label: 'Settings storage' });
  record(settingsReadCheck());
  throwIfAborted(signal);
  begin({ id: 'core.web-assets', group: 'Core', label: 'Admin and App web assets' });
  record(webAssetsCheck());
  throwIfAborted(signal);
  const accountStartedAt = Date.now();
  begin({ id: 'account.openai', group: 'Accounts', label: 'OpenAI subscription account' });
  begin({ id: 'account.copilot', group: 'Accounts', label: 'GitHub Copilot account' });
  const [openAiStatus, copilotStatus] = await Promise.all([
    getOpenAiCodexLoginStatus().catch((error) => ({ configured: false, status: 'error', error: message(error) })),
    hasCopilotCredentials()
      ? getGitHubCopilotLoginStatus().catch((error) => ({ configured: false, status: 'error', error: message(error) }))
      : Promise.resolve({ configured: false, status: 'disconnected' }),
  ]);
  throwIfAborted(signal);
  const accountChecks = [
    subscriptionCheck('account.openai', 'OpenAI subscription account', openAiStatus, accountStartedAt),
  ];
  accountChecks.push(subscriptionCheck('account.copilot', 'GitHub Copilot account', copilotStatus, accountStartedAt));
  record(...accountChecks);

  begin(modelsApiNode);
  record(await modelsApiCheck(hubBaseUrl, signal));
  throwIfAborted(signal);

  let states: ProviderCatalogState[] = [];
  const detectStartedAt = Date.now();
  const activeProviders = getActiveProviders();
  for (const provider of activeProviders) {
    begin({ id: `provider.catalog.${provider}`, group: 'Providers', label: `${providerNames[provider]} · Detect` });
  }
  try {
    states = await getProviderDiagnosticStates({ force: true, signal });
    const rows = [...catalogChecks(states, detectStartedAt), ...missingProviderCatalogChecks(activeProviders, states, detectStartedAt)];
    for (const row of rows) {
      if (row.parentId) begin({ id: row.id, group: row.group, label: row.label, parentId: row.parentId });
      record(row);
    }
  } catch (error) {
    throwIfAborted(signal);
    for (const provider of activeProviders) {
      record(failedCheck(`provider.catalog.${provider}`, 'Providers', `${providerNames[provider]} · Detect`, error, detectStartedAt));
    }
  }

  for (const provider of activeProviders) {
    const state = states.find((item) => item.provider === provider);
    const providerParent = `provider.catalog.${provider}`;
    if (!state || !state.configured || !state.available || state.models.length === 0) {
      if (provider !== 'self-host' || !state?.endpointDetails?.length) {
        record(skippedCheck(
          `provider.verify.${provider}.skipped`,
          'Providers',
          `${providerNames[provider]} · Verify`,
          `Skipped because ${providerNames[provider]} detection did not find an available model.`,
          providerParent,
        ));
      }
      for (const endpoint of state?.endpointDetails ?? []) {
        record(skippedCheck(
          `provider.verify.${provider}.${endpoint.id}`,
          'Providers',
          `Self-host · ${endpoint.name} · Verify`,
          `Skipped because endpoint detection was ${endpoint.available ? 'not callable' : 'unavailable'}.`,
          `provider.endpoint.${endpoint.id}`,
        ));
      }
      continue;
    }
    if (provider === 'self-host') {
      for (const endpoint of state.endpointDetails ?? []) {
        if (endpoint.available) continue;
        record(skippedCheck(
          `provider.verify.${provider}.${endpoint.id}`,
          'Providers',
          `Self-host · ${endpoint.name} · Verify`,
          'Skipped because endpoint detection was unavailable.',
          `provider.endpoint.${endpoint.id}`,
        ));
      }
    }
  }

  const llmCases = buildProviderPreflightCases(states, profiles);
  if (llmCases.length > 0) {
    throwIfAborted(signal);
    const probeKey = createKey(`__preflight_llm__${Date.now()}`);
    try {
      await runLlmPreflightCases(llmCases, {
        hubBaseUrl,
        hubPublicBaseUrl: defaultPublicHubBaseUrl(),
        hubApiKey: probeKey.key,
        selfHostEndpoints: listSelfHostEndpointRecords(),
        signal,
        onStart: begin,
        onResult: (row) => record(row),
      });
    } finally {
      cleanupProbeKey(probeKey.id);
    }
  }

  const serviceStartedAt = Date.now();
  const services = publicServiceConfig();
  const serviceChecksPending = runExtraProviderPreflightChecks(services, begin, signal);
  begin({ id: 'service.comfyui-ops.ping', group: 'Extra services', label: SERVICE_LABELS['comfyui-ops'] });
  const comfyuiOpsPending = services.comfyuiOps.configured
    ? pingService('comfyui-ops', {}, signal).catch((error) => {
        throwIfAborted(signal);
        return null;
      })
    : Promise.resolve(null);
  begin({ id: 'service.comfyui.queue', group: 'Extra services', label: SERVICE_LABELS['comfyui-queue'] });
  const [serviceChecks, comfyuiOpsPing, comfyuiQueue] = await Promise.all([
    serviceChecksPending,
    comfyuiOpsPending,
    services.comfyui.configured
      ? pingService('comfyui-queue', {}, signal).catch((error) => {
          throwIfAborted(signal);
          return null;
        })
      : Promise.resolve(null),
  ]);
  throwIfAborted(signal);
  const comfyuiQueueCheck = serviceCheck('comfyui-queue', services.comfyui.configured, comfyuiQueue, serviceStartedAt);
  const comfyuiOpsCheck = serviceCheck('comfyui-ops', services.comfyuiOps.configured, comfyuiOpsPing, serviceStartedAt);
  record(...serviceChecks, comfyuiOpsCheck, comfyuiQueueCheck);
  const azurePingCheck = serviceChecks.find((row) => row.id === 'service.azure.ping')!;

  // Pi web-agent branch (spec 42): Extra services, included in both quick and
  // full. It runs regardless of the LLM profile and continues independently
  // even if this branch fails.
  const piConfig = loadAgentConfig();
  const needsPiProbeKey = agentConfigValid(piConfig) && piWebAgentNeedsHubProbeKey(states);
  let piProbeKeyId: string | null = null;
  try {
    const piProbeKey = needsPiProbeKey ? createKey(`__preflight_agent__${Date.now()}`) : null;
    piProbeKeyId = piProbeKey?.id ?? null;
    await runPiWebAgentChecks({
      states,
      hubBaseUrl: resolvePiPreflightHubBaseUrl(hubBaseUrl),
      ...(piProbeKey ? { hubApiKey: piProbeKey.key } : {}),
      onStart: (node) => begin(node),
      onResult: (row) => record(row),
    });
  } finally {
    if (piProbeKeyId) cleanupProbeKey(piProbeKeyId);
  }

  // Standalone search is independent of Pi SDK/model health. Manual preflight
  // spends one bounded real query through the same authenticated public API.
  const searchProbeKey = createKey(`__preflight_search__${Date.now()}`);
  try {
    await runCodexSearchChecks({
      hubBaseUrl: resolvePiPreflightHubBaseUrl(hubBaseUrl), hubApiKey: searchProbeKey.key, signal,
      onStart: node => begin(node), onResult: row => record(row),
    });
  } finally { cleanupProbeKey(searchProbeKey.id); }

  const mediaBranches: Array<Promise<unknown>> = [];
  let probeKeyId: string | null = null;
  if (azurePingCheck.status === 'pass') {
    const probeKey = createKey(`__preflight_e2e__${Date.now()}`);
    probeKeyId = probeKey.id;
    if (azurePingCheck.status === 'pass') {
      const imageModels = getImageModels();
      const probeModel = imageModels.find((model) => model === 'gpt-image-1.5') ?? imageModels[0];
      mediaBranches.push(runAzureE2e(hubBaseUrl, probeKey.key, probeModel, {
        onStart: (stage) => begin(azureStageNodes[stage]),
        onResult: (row) => record(mediaCheck(azureStageNodes[row.stage], row)),
      }, { signal }));
    } else {
      record(
        skippedCheck(azureStageNodes.generate.id, azureStageNodes.generate.group, azureStageNodes.generate.label, 'Skipped because Azure Ping did not pass.', azureStageNodes.generate.parentId),
        skippedCheck(azureStageNodes.artifact.id, azureStageNodes.artifact.group, azureStageNodes.artifact.label, 'Skipped because image generation was not run.', azureStageNodes.artifact.parentId),
      );
    }
    try {
      await Promise.all(mediaBranches);
    } finally {
      cleanupProbeKey(probeKey.id);
      probeKeyId = null;
    }
  } else {
    record(
      skippedCheck(azureStageNodes.generate.id, azureStageNodes.generate.group, azureStageNodes.generate.label, 'Skipped because Azure Ping did not pass.', azureStageNodes.generate.parentId),
      skippedCheck(azureStageNodes.artifact.id, azureStageNodes.artifact.group, azureStageNodes.artifact.label, 'Skipped because image generation was not run.', azureStageNodes.artifact.parentId),
    );
  }
  if (probeKeyId) {
    try { cleanupProbeKey(probeKeyId); } catch { /* best-effort cleanup after an unexpected branch error */ }
  }

  const completedAt = Date.now();
  throwIfAborted(signal);
  return {
    profiles,
    startedAt: new Date(startedAt).toISOString(),
    completedAt: new Date(completedAt).toISOString(),
    durationMs: completedAt - startedAt,
    ...summarizePreflight(checks),
    checks,
  };
}

export function runAdminPreflight(options: {
  hubBaseUrl?: string;
  profiles?: unknown;
  signal?: AbortSignal;
  onEvent?: PreflightListener;
} = {}): Promise<PreflightReport> {
  return performPreflight(
    options.hubBaseUrl ?? 'http://127.0.0.1:4000',
    normalizePreflightProfiles(options.profiles),
    options.onEvent,
    options.signal,
  );
}
