import { publicModelList, type PublicModelList } from './modelCatalogProtocol';
import { getCopilotModelCatalog } from './copilotModels';
import { getActiveProviders, type Provider } from './providers';
import type { ApiKey } from './auth';
import { getBaseUrl, getCopilotToken, hasCopilotCredentials } from './token';
import { getProviderModelsCacheMs } from './providerCache';
import { emitLogEvent } from './logger';
import { OPENAI_CODEX_BASE_URL, getOpenAiCodexRequestHeaders, hasOpenAiCodexCredentials } from './openaiCodexAuth';
import { codexResponsesRequest } from './openaiCodexCompat';
import { resolveCodexClientVersion } from './openaiCodexModels';
import { getSelfHostEndpointRecord, listSelfHostEndpointRecords, type SelfHostEndpointRecord } from './selfHostEndpoints';
import { isEngineLinkUrl } from './engineInstance';
import { copilotHeaders } from './proxy';
import { getAzureOpenAiConfig, getDeepSeekConfig, getGeminiConfig, getServiceConfig } from './serviceConfig';
import { DEFAULT_LLM_MODEL_ALIAS } from './providerTypes';
import { awaitWithAbort, fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import { AZURE_MODEL_METADATA_BY_ID } from './azureModelMetadata';
import {
  buildCodexModelCatalog,
  toCodexCatalogWireModel,
  type CodexCatalogWireModel,
} from './codexCatalog';

export type ModelEndpointPath = '/messages' | '/chat/completions' | '/responses';
export type ModelProtocol = 'anthropic-messages' | 'openai-chat-completions' | 'openai-responses';

export interface ModelEndpoint {
  path: ModelEndpointPath;
  protocol: ModelProtocol;
}

export interface ProviderRouteMetadata {
  baseUrl: string;
  apiKey: string;
  endpointId: string;
  supportedEndpoints?: ModelEndpointPath[];
  alternatives?: ProviderRouteTarget[];
}

export interface ProviderRouteTarget {
  baseUrl: string;
  apiKey: string;
  endpointId: string;
  supportedEndpoints: ModelEndpointPath[];
}

export const PROVIDER_ROUTE_METADATA = Symbol('providerRouteMetadata');
export const PROVIDER_RAW_MODEL_METADATA = Symbol('providerRawModelMetadata');

export interface ProviderModel {
  id: string;
  object: 'model';
  provider: Provider;
  supported_endpoints: ModelEndpoint[];
  [PROVIDER_ROUTE_METADATA]?: ProviderRouteMetadata;
  [PROVIDER_RAW_MODEL_METADATA]?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AggregateModelCatalog extends PublicModelList {
  /** Codex field-format adapter over the same authorized canonical rows. */
  models: CodexCatalogWireModel[];
  /** Admin-configured default LLM model id; empty when unset. The reserved
   * 'default' selector and model-less requests resolve to this model. */
  default_model: string;
}

export type { CodexModelCatalogEntry, CodexReasoningLevel } from './codexCatalog';

export interface ProviderCatalogState {
  lastKnownModels?: ProviderModel[];
  provider: Provider;
  configured: boolean;
  available: boolean;
  models: ProviderModel[];
  unavailableReason?: string;
  lastCheckedAt?: string;
  lastSuccessfulCatalogAt?: string;
  routeAvailableEndpoints?: ModelEndpointPath[];
  endpointDetails?: SelfHostEndpointDiagnostic[];
  rawCatalog?: unknown;
}

export interface SelfHostEndpointDiagnostic {
  verification?: SelfHostVerifyResult & { checkedAt: string };
  discoveryState: SelfHostDiscoveryState;
  id: string;
  name: string;
  baseUrl: string;
  enabled: boolean;
  legacy?: boolean;
  configured: boolean;
  available: boolean;
  modelCount: number;
  models: ProviderModel[];
  routeAvailableEndpoints?: ModelEndpointPath[];
  unavailableReason?: string;
  lastCheckedAt?: string;
  lastSuccessfulCatalogAt?: string;
  rawCatalog?: unknown;
}

export interface SelfHostDetectionResult {
  ok: boolean;
  discoveryState: SelfHostDiscoveryState;
  endpoint: { id?: string; name: string; baseUrl: string; hasApiKey: boolean };
  available: boolean;
  models: Array<{ id: string; supportedEndpoints: ModelEndpointPath[] }>;
  routeAvailableEndpoints: ModelEndpointPath[];
  error?: string;
}

interface LoadedSelfHostCatalog {
  models: ProviderModel[];
  routes: Set<ModelEndpointPath>;
  rawCatalog: unknown;
}

export interface SelfHostVerifyResult {
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: ModelEndpointPath;
  model: string;
  responsePreview?: string;
  error?: string;
}

export type SelfHostDiscoveryState = 'unchecked' | 'ready' | 'empty' | 'offline';

export interface ProviderVerifyResult {
  provider: Provider;
  target: string;
  ok: boolean;
  status?: number;
  durationMs: number;
  endpoint: ModelEndpointPath;
  model: string;
  responsePreview?: string;
  error?: string;
}

export interface ProviderCatalogOptions {
  force?: boolean;
  signal?: AbortSignal;
}

interface SelfHostRouteDiscovery {
  routes: Set<ModelEndpointPath>;
  imageRenderPath?: string;
  imageInputModels: Set<string>;
  reasoningEfforts: {
    responses?: string[];
    chatCompletions?: string[];
    messages?: string[];
  };
  imageInputs: {
    responses?: boolean;
    chatCompletions?: boolean;
    messages?: boolean;
  };
}

const providerState = new Map<Provider, ProviderCatalogState>();
const providerCatalogCache = new Map<Provider, { expiresAt: number; state: ProviderCatalogState }>();
const providerGenerations = new Map<Provider, number>();

function providerGenerationFor(provider: Provider): number {
  return providerGenerations.get(provider) ?? 0;
}

function invalidateProviderGeneration(provider: Provider): void {
  providerGenerations.set(provider, providerGenerationFor(provider) + 1);
}

function isCurrentProviderGeneration(provider: Provider, generation: number): boolean {
  return providerGenerationFor(provider) === generation;
}

interface EndpointDiscoveryOperation {
  generation: number;
  request: number;
  fingerprint: string;
}

interface EndpointRefreshResult {
  diagnostic: SelfHostEndpointDiagnostic;
  operation: EndpointDiscoveryOperation;
  committed: boolean;
}

const endpointCatalog = new Map<string, { fingerprint: string; expiresAt: number; diagnostic: SelfHostEndpointDiagnostic; operation: EndpointDiscoveryOperation }>();
const endpointInflight = new Map<string, { fingerprint: string; operation: EndpointDiscoveryOperation; promise: Promise<EndpointRefreshResult> }>();
const endpointRequests = new Map<string, number>();
const verificationRequests = new Map<string, number>();
let catalogGeneration = 0;

function endpointFingerprint(endpoint: SelfHostEndpointRecord): string {
  return JSON.stringify([endpoint.name, endpoint.baseUrl, endpoint.apiKey, endpoint.enabled, endpoint.legacy ? 0 : endpoint.updatedAt, endpoint.legacy]);
}

function isCurrentEndpointOperation(endpointId: string, operation: EndpointDiscoveryOperation): boolean {
  const current = getSelfHostEndpointRecord(endpointId);
  return operation.generation === catalogGeneration
    && endpointRequests.get(endpointId) === operation.request
    && current !== null
    && endpointFingerprint(current) === operation.fingerprint;
}

function refreshSelfHostEndpoint(
  endpoint: SelfHostEndpointRecord,
  signal?: AbortSignal,
  existingOperation?: EndpointDiscoveryOperation,
): Promise<EndpointRefreshResult> {
  const fingerprint = endpointFingerprint(endpoint);
  const matchingInflight = endpointInflight.get(endpoint.id);
  if (matchingInflight?.fingerprint === fingerprint
    && (!existingOperation || matchingInflight.operation.request === existingOperation.request)) {
    return awaitWithAbort(matchingInflight.promise, signal);
  }

  const operation = existingOperation ?? {
    generation: catalogGeneration,
    request: (endpointRequests.get(endpoint.id) ?? 0) + 1,
    fingerprint,
  } satisfies EndpointDiscoveryOperation;
  endpointRequests.set(endpoint.id, operation.request);

  const promise = (async (): Promise<EndpointRefreshResult> => {
    const checkedAt = new Date().toISOString();
    let loaded: LoadedSelfHostCatalog | undefined;
    let error: string | undefined;
    try { loaded = await loadSelfHostCatalog(endpoint); }
    catch (err) { error = err instanceof Error ? err.message : String(err); }
    const models = (loaded?.models ?? []).filter(model => model.supported_endpoints.length > 0).map(model => withRouteMetadata(model, endpoint));
    const previous = endpointCatalog.get(endpoint.id);
    const discoveryState = error ? 'offline' : models.length > 0 ? 'ready' : 'empty';
    const diagnostic: SelfHostEndpointDiagnostic = {
      id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl,
      enabled: endpoint.enabled, legacy: endpoint.legacy, configured: true,
      discoveryState,
      available: models.length > 0, models, modelCount: models.length,
      routeAvailableEndpoints: [...new Set(models.flatMap(model => model.supported_endpoints.map(route => route.path)))],
      unavailableReason: error ?? (models.length ? undefined : 'No callable models detected'),
      lastCheckedAt: checkedAt,
      lastSuccessfulCatalogAt: models.length
        ? checkedAt
        : previous?.fingerprint === fingerprint ? previous.diagnostic.lastSuccessfulCatalogAt : undefined,
      rawCatalog: loaded?.rawCatalog,
      verification: previous?.fingerprint === fingerprint && discoveryState !== 'offline'
        ? previous.diagnostic.verification
        : undefined,
    };
    const committed = isCurrentEndpointOperation(endpoint.id, operation);
    if (committed) {
      endpointCatalog.set(endpoint.id, { fingerprint, expiresAt: Date.now() + getProviderModelsCacheMs(), diagnostic, operation });
      providerCatalogCache.delete('self-host');
    }
    return { diagnostic, operation, committed };
  })();
  endpointInflight.set(endpoint.id, { fingerprint, operation, promise });
  promise.then(
    () => { if (endpointInflight.get(endpoint.id)?.promise === promise) endpointInflight.delete(endpoint.id); },
    () => { if (endpointInflight.get(endpoint.id)?.promise === promise) endpointInflight.delete(endpoint.id); },
  );
  return awaitWithAbort(promise, signal);
}

function detectionFromDiagnostic(endpoint: SelfHostEndpointRecord, diagnostic: SelfHostEndpointDiagnostic): SelfHostDetectionResult {
  return {
    ok: diagnostic.discoveryState !== 'offline',
    discoveryState: diagnostic.discoveryState,
    available: diagnostic.available,
    endpoint: { id: endpoint.id, name: endpoint.name, baseUrl: sanitizedUrl(endpoint.baseUrl), hasApiKey: Boolean(endpoint.apiKey) },
    models: diagnostic.models.map(model => ({ id: model.id, supportedEndpoints: model.supported_endpoints.map(route => route.path) })),
    routeAvailableEndpoints: diagnostic.routeAvailableEndpoints ?? [], error: diagnostic.unavailableReason,
  };
}

interface SavedEndpointDiscovery {
  endpoint: SelfHostEndpointRecord;
  diagnostic: SelfHostEndpointDiagnostic;
  operation: EndpointDiscoveryOperation;
}

async function discoverSavedSelfHostEndpoint(id: string): Promise<SavedEndpointDiscovery> {
  for (;;) {
    const endpoint = getSelfHostEndpointRecord(id);
    if (!endpoint) throw new Error('endpoint not found');
    await refreshSelfHostEndpoint(endpoint);
    const current = getSelfHostEndpointRecord(id);
    if (!current) throw new Error('endpoint not found');
    const entry = endpointCatalog.get(id);
    if (entry?.fingerprint === endpointFingerprint(current)) {
      return { endpoint: current, diagnostic: entry.diagnostic, operation: entry.operation };
    }
  }
}

export async function detectSavedSelfHostEndpoint(id: string): Promise<SelfHostDetectionResult> {
  const { endpoint, diagnostic } = await discoverSavedSelfHostEndpoint(id);
  return detectionFromDiagnostic(endpoint, diagnostic);
}

const ENDPOINTS: Record<ModelEndpointPath, ModelEndpoint> = {
  '/messages': { path: '/messages', protocol: 'anthropic-messages' },
  '/chat/completions': { path: '/chat/completions', protocol: 'openai-chat-completions' },
  '/responses': { path: '/responses', protocol: 'openai-responses' },
};

const PUBLIC_MODEL_FIELD_ALLOWLIST = new Set([
  'name',
  'display_name',
  'description',
  'owned_by',
  'created',
  'capabilities',
  'default_reasoning_level',
  'supported_reasoning_levels',
  'max_model_len',
  'context_length',
  'context_window',
  'max_context_window',
  'input_modalities',
  'modalities',
  'supported_modalities',
  'limits',
]);

function setState(state: ProviderCatalogState): ProviderCatalogState {
  providerState.set(state.provider, state);
  return state;
}

function unavailableState(
  provider: Provider,
  unavailableReason: string,
  checkedAt: string,
): ProviderCatalogState {
  return { provider, configured: false, available: false, models: [], unavailableReason, lastCheckedAt: checkedAt };
}

function catalogSuccessState(
  provider: Provider,
  checkedAt: string,
  models: ProviderModel[],
  extra: Pick<ProviderCatalogState, 'rawCatalog' | 'routeAvailableEndpoints'> = {},
): ProviderCatalogState {
  return {
    provider,
    configured: true,
    available: true,
    models,
    lastCheckedAt: checkedAt,
    lastSuccessfulCatalogAt: checkedAt,
    ...extra,
  };
}

function catalogFailureState(
  provider: Provider,
  checkedAt: string,
  unavailableReason: string,
): ProviderCatalogState {
  const previous = providerState.get(provider);
  return {
    provider,
    configured: true,
    available: false,
    models: previous?.models ?? [],
    unavailableReason,
    lastCheckedAt: checkedAt,
    lastSuccessfulCatalogAt: previous?.lastSuccessfulCatalogAt,
    rawCatalog: previous?.rawCatalog,
  };
}

function emitCatalogSucceeded(provider: Provider, models: ProviderModel[], generation: number, routes?: Set<ModelEndpointPath> | null): void {
  if (!isCurrentProviderGeneration(provider, generation)) return;
  const wasUnavailable = providerState.get(provider)?.available === false;
  emitLogEvent({
    level: 'debug',
    event: 'provider.catalog.refresh_succeeded',
    message: `${provider} catalog refresh succeeded`,
    provider,
    details: {
      catalogModelCount: models.length,
      routeCount: routes?.size ?? null,
    },
  });
  if (wasUnavailable) {
    emitLogEvent({
      level: 'info',
      event: 'provider.recovered',
      message: `${provider} provider recovered`,
      provider,
      details: { catalogModelCount: models.length },
    });
  }
}

function emitCatalogFailed(provider: Provider, err: unknown, generation: number): void {
  if (!isCurrentProviderGeneration(provider, generation)) return;
  const message = err instanceof Error ? err.message : String(err);
  emitLogEvent({
    level: 'warn',
    event: 'provider.catalog.refresh_failed',
    message: `${provider} catalog refresh failed`,
    provider,
    errorCode: 'provider_unavailable',
    details: { reason: message.slice(0, 300) },
  });
  emitLogEvent({
    level: 'warn',
    event: 'provider.unavailable',
    message: `${provider} provider unavailable`,
    provider,
    errorCode: 'provider_unavailable',
    details: { reason: message.slice(0, 300) },
  });
}

function endpointFromRaw(raw: unknown): ModelEndpoint | null {
  if (typeof raw === 'string') {
    if (raw === '/v1/messages' || raw === '/messages') return ENDPOINTS['/messages'];
    if (raw === '/chat/completions') return ENDPOINTS['/chat/completions'];
    if (raw === '/responses') return ENDPOINTS['/responses'];
    return null;
  }
  if (raw && typeof raw === 'object') {
    const path = (raw as any).path;
    const protocol = (raw as any).protocol;
    if (path === '/messages' && protocol === ENDPOINTS['/messages'].protocol) return ENDPOINTS['/messages'];
    if (path === '/chat/completions' && protocol === ENDPOINTS['/chat/completions'].protocol) return ENDPOINTS['/chat/completions'];
    if (path === '/responses' && protocol === ENDPOINTS['/responses'].protocol) return ENDPOINTS['/responses'];
  }
  return null;
}

function normalizeEndpointList(raw: unknown): ModelEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const endpoints: ModelEndpoint[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const endpoint = endpointFromRaw(item);
    if (!endpoint || seen.has(endpoint.path)) continue;
    seen.add(endpoint.path);
    endpoints.push(endpoint);
  }
  return endpoints;
}

function publicModelMetadata(row: any): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  if (!row || typeof row !== 'object') return safe;
  for (const [key, value] of Object.entries(row)) {
    if (!PUBLIC_MODEL_FIELD_ALLOWLIST.has(key)) continue;
    safe[key] = value;
  }
  return safe;
}

function withRawModelMetadata(model: ProviderModel, row: unknown): ProviderModel {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return model;
  Object.defineProperty(model, PROVIDER_RAW_MODEL_METADATA, {
    value: row as Record<string, unknown>,
    enumerable: false,
    configurable: false,
  });
  return model;
}

function isPublicCodexModel(row: any): boolean {
  if (row?.supported_in_api === false) return false;
  if (typeof row?.visibility === 'string' && row.visibility !== 'list') return false;
  return true;
}

function normalizeCopilotModel(row: any): ProviderModel | null {
  const id = typeof row?.id === 'string' ? row.id : typeof row?.name === 'string' ? row.name : null;
  if (!id) return null;
  const supported = normalizeEndpointList(row.supported_endpoints);
  if (supported.length === 0) return null;
  return withRawModelMetadata({
    ...publicModelMetadata(row),
    id,
    object: 'model',
    provider: 'copilot',
    supported_endpoints: supported,
  }, row);
}

function configuredBaseUrl(provider: Provider): string | null {
  return provider === 'openai-codex' ? OPENAI_CODEX_BASE_URL
    : provider === 'azure' ? getAzureOpenAiConfig()?.baseUrl ?? null
    : provider === 'gemini' ? getGeminiConfig()?.baseUrl ?? null
    : null;
}

function selfHostOpenApiUrl(baseUrl: string): string {
  return selfHostAbsoluteRouteUrl(baseUrl, '/openapi.json');
}

function sanitizedUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return raw;
  }
}

function providerHeaders(): Record<string, string> {
  return {};
}

async function providerRequestHeaders(provider: Provider, signal?: AbortSignal): Promise<Record<string, string>> {
  if (provider === 'openai-codex') return getOpenAiCodexRequestHeaders(signal);
  return providerHeaders();
}

async function fetchJson(
  url: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  missingAsNull = false,
  redirect: RequestRedirect = 'follow',
): Promise<any> {
  const maxBytes = 4 * 1024 * 1024;
  let response: Response;
  try {
    response = await fetchWithUpstreamTimeout(url, { headers, signal, redirect });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(message.split(url).join(sanitizedUrl(url)));
  }
  const body = await readUpstreamFetchBody(response, maxBytes);
  if (missingAsNull && response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`${sanitizedUrl(url)} returned ${response.status}: ${body.toString('utf8').slice(0, 300)}`);
  }
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`${sanitizedUrl(url)} returned invalid JSON`);
  }
}

function resolveOpenApiRef(root: any, schema: any): any {
  if (!schema || typeof schema !== 'object' || typeof schema.$ref !== 'string') return schema;
  let current = root;
  for (const part of schema.$ref.replace(/^#\//, '').split('/')) {
    current = current?.[part];
  }
  return current ?? schema;
}

function openApiProperty(root: any, schema: any, name: string): any | null {
  const resolved = resolveOpenApiRef(root, schema);
  if (!resolved || typeof resolved !== 'object') return null;
  const direct = resolved.properties?.[name];
  if (direct) return resolveOpenApiRef(root, direct);
  for (const group of ['allOf', 'anyOf', 'oneOf']) {
    const children = resolved[group];
    if (!Array.isArray(children)) continue;
    for (const child of children) {
      const found = openApiProperty(root, child, name);
      if (found) return found;
    }
  }
  return null;
}

function openApiEnumValues(root: any, schema: any): string[] {
  // Distinguish an unknown/unconstrained branch from a proven empty enum.
  // Dropping the latter would turn a disjoint allOf into invented support.
  function declaredValues(value: any, seen: Set<unknown>): string[] | undefined {
    const resolved = resolveOpenApiRef(root, value);
    if (!resolved || typeof resolved !== 'object' || seen.has(resolved)) return undefined;
    const nextSeen = new Set(seen).add(resolved);
    let result: string[] | undefined = Array.isArray(resolved.enum)
      ? resolved.enum.filter((item: unknown): item is string => typeof item === 'string') : undefined;
    if (typeof resolved.const === 'string') result = [resolved.const];
    for (const group of ['anyOf', 'oneOf', 'allOf']) {
      if (!Array.isArray(resolved[group])) continue;
      const branches = resolved[group].map((child: unknown) => declaredValues(child, nextSeen))
        .filter((values: string[] | undefined): values is string[] => values !== undefined);
      if (!branches.length) continue;
      const values: string[] = group === 'allOf' ? intersectStrings(branches) : [...new Set<string>(branches.flat())];
      result = result === undefined ? values : result.filter(item => values.includes(item));
    }
    return result;
  }
  return [...new Set(declaredValues(schema, new Set()) ?? [])];
}

function openApiRequestSchema(root: any, path: string): any | null {
  const schema = root?.paths?.[path]?.post?.requestBody?.content?.['application/json']?.schema;
  return schema ? resolveOpenApiRef(root, schema) : null;
}

function extractResponsesReasoningEfforts(root: any): string[] {
  const schema = openApiRequestSchema(root, '/v1/responses') ?? openApiRequestSchema(root, '/responses');
  const reasoning = schema ? openApiProperty(root, schema, 'reasoning') : null;
  const effort = reasoning ? openApiProperty(root, reasoning, 'effort') : null;
  return effort ? openApiEnumValues(root, effort) : [];
}

function extractChatReasoningEfforts(root: any): string[] {
  const schema = openApiRequestSchema(root, '/v1/chat/completions') ?? openApiRequestSchema(root, '/chat/completions');
  const effort = schema ? openApiProperty(root, schema, 'reasoning_effort') : null;
  return effort ? openApiEnumValues(root, effort) : [];
}

function extractMessagesReasoningEfforts(root: any): string[] {
  const schema = openApiRequestSchema(root, '/v1/messages') ?? openApiRequestSchema(root, '/messages');
  const outputConfig = schema ? openApiProperty(root, schema, 'output_config') : null;
  const effort = outputConfig ? openApiProperty(root, outputConfig, 'effort') : null;
  return effort ? openApiEnumValues(root, effort) : [];
}

function openApiSchemaMentionsImage(root: any, schema: any, seen = new Set<any>()): boolean {
  const resolved = resolveOpenApiRef(root, schema);
  if (!resolved || typeof resolved !== 'object' || seen.has(resolved)) return false;
  seen.add(resolved);

  const properties = resolved.properties;
  if (properties && typeof properties === 'object') {
    if (Object.keys(properties).some((key) => /image|image_url|input_image/i.test(key))) return true;
    if (Object.values(properties).some((child) => openApiSchemaMentionsImage(root, child, seen))) return true;
  }
  if (Array.isArray(resolved.enum) && resolved.enum.some((value: unknown) => typeof value === 'string' && /image/i.test(value))) {
    return true;
  }
  for (const key of ['items', 'additionalProperties', 'not', 'contains']) {
    if (openApiSchemaMentionsImage(root, resolved[key], seen)) return true;
  }
  for (const group of ['allOf', 'anyOf', 'oneOf']) {
    const children = resolved[group];
    if (Array.isArray(children) && children.some((child) => openApiSchemaMentionsImage(root, child, seen))) return true;
  }
  return false;
}

function extractRequestImageSupport(root: any, paths: string[]): boolean {
  for (const path of paths) {
    const schema = openApiRequestSchema(root, path);
    if (schema && openApiSchemaMentionsImage(root, schema)) return true;
  }
  return false;
}

async function discoverSelfHostRoutes(
  baseUrl: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<SelfHostRouteDiscovery | null> {
  let raw: any;
  try {
    // A registered engine must be changed by re-registration, not by an
    // HTTP redirect leading the Hub to an unregistered target (spec 63).
    raw = await fetchJson(selfHostOpenApiUrl(baseUrl), headers, signal, false, 'error');
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  if (!raw || typeof raw !== 'object' || !raw.paths || typeof raw.paths !== 'object') return null;

  const routes = new Set<ModelEndpointPath>();
  for (const rawPath of Object.keys(raw.paths)) {
    if (rawPath === '/chat/completions' || rawPath === '/v1/chat/completions') routes.add('/chat/completions');
    if (rawPath === '/responses' || rawPath === '/v1/responses') routes.add('/responses');
    if (rawPath === '/messages' || rawPath === '/v1/messages') routes.add('/messages');
  }
  return {
    routes,
    imageRenderPath: Object.keys(raw.paths).find((path) => (
      path === '/v1/chat/completions/render' || path === '/chat/completions/render'
    )),
    imageInputModels: new Set<string>(),
    reasoningEfforts: {
      responses: extractResponsesReasoningEfforts(raw),
      chatCompletions: extractChatReasoningEfforts(raw),
      messages: extractMessagesReasoningEfforts(raw),
    },
    imageInputs: {
      responses: extractRequestImageSupport(raw, ['/v1/responses', '/responses']),
      chatCompletions: extractRequestImageSupport(raw, ['/v1/chat/completions', '/chat/completions']),
      messages: extractRequestImageSupport(raw, ['/v1/messages', '/messages']),
    },
  };
}

/**
 * vLLM 0.26.0 capability-discovery note:
 *
 * - `/v1/models` does not advertise model modalities.
 * - `/openapi.json` describes image support at the API-schema level, not for
 *   the particular model currently loaded by the server.
 * - `/v1/chat/completions/render` is an official Renderer API for request
 *   preprocessing (including multimodal preprocessing), not an official
 *   capability-discovery endpoint.
 * - A successful multimodal render returns `features.mm_hashes` and
 *   `features.mm_placeholders` keyed by modality. We therefore use an `image`
 *   entry as runtime evidence that this model/server configuration accepts
 *   image input, without running text generation.
 *
 * Keep this as a guarded probe: discover the route and image request schema
 * first, prefer explicit model metadata when available, and treat absence of
 * the Renderer API as unknown rather than proof that the model is text-only.
 *
 * References:
 * https://docs.vllm.ai/en/v0.26.0/serving/online_serving/renderer/
 * https://docs.vllm.ai/en/latest/api/vllm/entrypoints/scale_out/render/serving/
 */
const IMAGE_CAPABILITY_PROBE_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function responseContainsImageFeatures(response: Response): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let body = '';
  let done = false;
  try {
    while (body.length < 256 * 1024) {
      const next = await reader.read();
      done = next.done;
      if (done) break;
      body += decoder.decode(next.value, { stream: true });
      if (/"mm_hashes"\s*:\s*\{[\s\S]{0,8192}"image"\s*:/.test(body)) return true;
    }
    return /"mm_hashes"\s*:\s*\{[\s\S]{0,8192}"image"\s*:/.test(body);
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function selfHostAbsoluteRouteUrl(baseUrl: string, path: string): string {
  const parsed = new URL(baseUrl);
  if (isEngineLinkUrl(baseUrl) || /^\/services\/[a-z0-9_-]+$/.test(parsed.pathname)) {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('invalid managed Compat route');
    const prefix = parsed.pathname.replace(/\/+$/, '');
    const destination = new URL(`${prefix}${path}`, parsed.origin);
    if (!destination.pathname.startsWith(`${prefix}/`)) throw new Error('invalid managed Compat route');
    return destination.toString();
  }
  return new URL(path, `${parsed.origin}/`).toString();
}

async function probeSelfHostImageSupport(
  baseUrl: string,
  headers: Record<string, string>,
  modelId: string,
  renderPath: string,
  signal?: AbortSignal,
): Promise<boolean | null> {
  let response: Response;
  try {
    response = await fetchWithUpstreamTimeout(selfHostAbsoluteRouteUrl(baseUrl, renderPath), {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image briefly.' },
            { type: 'image_url', image_url: { url: IMAGE_CAPABILITY_PROBE_DATA_URL } },
          ],
        }],
      }),
      signal,
    }, 10_000);
  } catch {
    signal?.throwIfAborted();
    return null;
  }

  if (response.status === 400) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    return false;
  }
  if (!response.ok) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    return null;
  }
  return responseContainsImageFeatures(response);
}

async function discoverSelfHostModelCapabilities(
  baseUrl: string,
  headers: Record<string, string>,
  rows: any[],
  discovery: SelfHostRouteDiscovery | null,
  signal?: AbortSignal,
): Promise<SelfHostRouteDiscovery | null> {
  if (!discovery?.imageRenderPath || !discovery.imageInputs.chatCompletions) return discovery;

  const modelIdsToProbe: string[] = [];
  for (const row of rows) {
    const modelId = typeof row?.id === 'string' ? row.id : null;
    if (!modelId) continue;
    const explicit = explicitImageSupportForModel(row);
    if (explicit === true) {
      discovery.imageInputModels.add(modelId);
      continue;
    }
    if (explicit !== false) modelIdsToProbe.push(modelId);
  }

  // A vLLM catalog can contain several models. Keep probing bounded so a
  // detection refresh cannot fan out into an unbounded burst of render calls.
  const concurrency = 3;
  for (let index = 0; index < modelIdsToProbe.length; index += concurrency) {
    signal?.throwIfAborted();
    const batch = modelIdsToProbe.slice(index, index + concurrency);
    const results = await Promise.all(batch.map((modelId) => (
      probeSelfHostImageSupport(baseUrl, headers, modelId, discovery.imageRenderPath!, signal)
    )));
    results.forEach((supported, offset) => {
      if (supported) discovery.imageInputModels.add(batch[offset]);
    });
  }

  return discovery;
}

async function loadSelfHostCatalogFromBaseUrl(
  baseUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<LoadedSelfHostCatalog> {
  // Self-host catalogs are direct registered-engine surfaces: no redirects.
  const [raw, routeDiscovery] = await Promise.all([
    fetchJson(`${baseUrl}/models`, headers, signal, false, 'error'),
    discoverSelfHostRoutes(baseUrl, headers, signal),
  ]);
  const rows = rowsFromRawCatalog(raw);
  const discovery = await discoverSelfHostModelCapabilities(baseUrl, headers, rows, routeDiscovery, signal);
  const models = rows
    .map((row) => normalizeSelfHostModel('self-host', row, discovery))
    .filter((model): model is ProviderModel => !!model);
  const routes = discovery
    ? discovery.routes
    : new Set(models.flatMap((model) => model.supported_endpoints.map((item) => item.path)));
  return { models, routes, rawCatalog: raw };
}

function defaultSelfHostEndpoints(discovery: SelfHostRouteDiscovery | null): ModelEndpoint[] {
  const routes = discovery?.routes ?? null;
  const supported: ModelEndpoint[] = [];
  if (!routes || routes.has('/chat/completions')) supported.push(ENDPOINTS['/chat/completions']);
  if (routes?.has('/responses')) supported.push(ENDPOINTS['/responses']);
  if (routes?.has('/messages')) supported.push(ENDPOINTS['/messages']);
  return supported;
}

function selfHostRouteAllows(endpoint: ModelEndpoint, discovery: SelfHostRouteDiscovery | null): boolean {
  const routes = discovery?.routes ?? null;
  if (endpoint.path === '/chat/completions') return !routes || routes.has('/chat/completions');
  return routes?.has(endpoint.path) === true;
}

function advertisedReasoningEfforts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap(item => {
    const effort = typeof item === 'string' ? item : item?.effort;
    return typeof effort === 'string' && effort.length > 0 && effort !== 'off' ? [effort] : [];
  }))];
}

function selfHostReasoningEffortsByEndpoint(
  row: any, supported: ModelEndpoint[], discovery: SelfHostRouteDiscovery | null,
): Partial<Record<ModelEndpointPath, string[]>> {
  const supports = row?.capabilities?.supports;
  const explicitMap = supports?.reasoning_effort_by_endpoint;
  const discovered = {
    '/responses': discovery?.reasoningEfforts.responses,
    '/chat/completions': discovery?.reasoningEfforts.chatCompletions,
    '/messages': discovery?.reasoningEfforts.messages,
  };
  return Object.fromEntries(supported.map(endpoint => [endpoint.path, advertisedReasoningEfforts(
    explicitMap && typeof explicitMap === 'object' ? explicitMap[endpoint.path]
      : row.supported_reasoning_levels ?? supports?.reasoning_effort ?? discovered[endpoint.path],
  )]));
}

function explicitImageSupportForModel(row: any): boolean | null {
  const supports = row?.capabilities?.supports;
  for (const value of [supports?.input_images, supports?.vision, row?.supports_input_images]) {
    if (typeof value === 'boolean') return value;
  }

  for (const value of [row?.input_modalities, row?.modalities, row?.supported_modalities]) {
    const modalities = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    if (modalities.length === 0) continue;
    return modalities.some((item) => typeof item === 'string' && /image|vision|visual/i.test(item));
  }
  const endpointMap = supports?.input_images_by_endpoint;
  if (endpointMap && typeof endpointMap === 'object' && !Array.isArray(endpointMap)) {
    return Object.values(endpointMap).some((value) => value === true);
  }
  return null;
}

function selfHostImageSupportByEndpoint(
  row: any,
  supported: ModelEndpoint[],
  discovery: SelfHostRouteDiscovery | null,
): Partial<Record<ModelEndpointPath, boolean>> {
  const explicit = row?.capabilities?.supports?.input_images_by_endpoint;
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
    return Object.fromEntries(supported.map(endpoint => [endpoint.path, explicit[endpoint.path] === true]));
  }
  const modelId = typeof row?.id === 'string' ? row.id : '';
  const modelSupportsImages = explicitImageSupportForModel(row) === true || discovery?.imageInputModels.has(modelId) === true;
  if (!discovery || !modelSupportsImages) return {};
  const discovered: Partial<Record<ModelEndpointPath, boolean | undefined>> = {
    '/responses': discovery.imageInputs.responses,
    '/chat/completions': discovery.imageInputs.chatCompletions,
    '/messages': discovery.imageInputs.messages,
  };
  const result: Partial<Record<ModelEndpointPath, boolean>> = {};
  for (const endpoint of supported) {
    if (discovered[endpoint.path] === true) result[endpoint.path] = true;
  }
  return result;
}

function enrichSelfHostModel(row: any, model: ProviderModel, discovery: SelfHostRouteDiscovery | null): ProviderModel {
  const reasoningEffortsByEndpoint = selfHostReasoningEffortsByEndpoint(row, model.supported_endpoints, discovery);
  const reasoningEfforts = intersectStrings(Object.values(reasoningEffortsByEndpoint));
  const imageInputsByEndpoint = selfHostImageSupportByEndpoint(row, model.supported_endpoints, discovery);
  if (reasoningEfforts.length === 0 && Object.keys(reasoningEffortsByEndpoint).length === 0 && Object.keys(imageInputsByEndpoint).length === 0) {
    return model;
  }
  const existingCapabilities = model.capabilities && typeof model.capabilities === 'object' && !Array.isArray(model.capabilities)
    ? model.capabilities as Record<string, unknown>
    : {};
  const existingSupports = existingCapabilities.supports && typeof existingCapabilities.supports === 'object' && !Array.isArray(existingCapabilities.supports)
    ? existingCapabilities.supports as Record<string, unknown>
    : {};
  return {
    ...model,
    capabilities: {
      ...existingCapabilities,
      supports: {
        ...existingSupports,
        ...(reasoningEfforts.length > 0 ? { reasoning_effort: reasoningEfforts } : {}),
        ...(Object.keys(reasoningEffortsByEndpoint).length > 0
          ? { reasoning_effort_by_endpoint: reasoningEffortsByEndpoint }
          : {}),
        ...(Object.keys(imageInputsByEndpoint).length > 0
          ? { input_images: true, input_images_by_endpoint: imageInputsByEndpoint }
          : {}),
      },
    },
  };
}

function normalizeSelfHostModel(provider: Provider, row: any, discovery: SelfHostRouteDiscovery | null): ProviderModel | null {
  const id = typeof row?.id === 'string' ? row.id : null;
  if (!id || typeof row?.max_model_len !== 'number') return null;

  const explicitEndpoints = normalizeEndpointList(row.supported_endpoints);
  const supported = explicitEndpoints.length > 0
    ? explicitEndpoints.filter((endpoint) => selfHostRouteAllows(endpoint, discovery))
    : defaultSelfHostEndpoints(discovery);

  if (supported.length === 0) return null;

  const model: ProviderModel = {
    ...publicModelMetadata(row),
    id,
    object: 'model',
    provider,
    supported_endpoints: supported,
  };
  return withRawModelMetadata(enrichSelfHostModel(row, model, discovery), row);
}

function withRouteMetadata(model: ProviderModel, endpoint: SelfHostEndpointRecord): ProviderModel {
  Object.defineProperty(model, PROVIDER_ROUTE_METADATA, {
    value: {
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      endpointId: endpoint.id,
      supportedEndpoints: model.supported_endpoints.map((item) => item.path),
    } satisfies ProviderRouteMetadata,
    enumerable: false,
    configurable: false,
  });
  return model;
}

function mergeSelfHostModels(models: ProviderModel[]): ProviderModel[] {
  const grouped = new Map<string, {
    model: ProviderModel;
    routes: ProviderRouteTarget[];
    sourceModels: ProviderModel[];
    supportedEndpoints: ModelEndpoint[];
  }>();
  for (const model of models) {
    const metadata = model[PROVIDER_ROUTE_METADATA];
    if (!metadata) continue;
    const route: ProviderRouteTarget = {
      baseUrl: metadata.baseUrl,
      apiKey: metadata.apiKey,
      endpointId: metadata.endpointId,
      supportedEndpoints: metadata.supportedEndpoints ?? model.supported_endpoints.map((item) => item.path),
    };
    const existing = grouped.get(model.id);
    if (!existing) {
      grouped.set(model.id, {
        model,
        routes: [route],
        sourceModels: [model],
        supportedEndpoints: [...model.supported_endpoints],
      });
      continue;
    }
    const paths = new Set(existing.supportedEndpoints.map((item) => item.path));
    for (const endpoint of model.supported_endpoints) {
      if (paths.has(endpoint.path)) continue;
      paths.add(endpoint.path);
      existing.supportedEndpoints.push(endpoint);
    }
    existing.sourceModels.push(model);
    existing.routes.push(route);
  }

  return [...grouped.values()].map(({ model, routes, sourceModels, supportedEndpoints }) => {
    const primary = routes[0];
    const safetyMetadata = mergeSelfHostSafetyMetadata(model, sourceModels, supportedEndpoints);
    const mergedModel: ProviderModel = {
      ...model,
      supported_endpoints: supportedEndpoints,
      ...safetyMetadata,
    };
    if (mergedModel.capabilities === undefined) delete mergedModel.capabilities;
    if (mergedModel.default_reasoning_level === undefined) delete mergedModel.default_reasoning_level;
    const rawModel = model[PROVIDER_RAW_MODEL_METADATA];
    if (rawModel) {
      Object.defineProperty(mergedModel, PROVIDER_RAW_MODEL_METADATA, {
        value: rawModel,
        enumerable: false,
        configurable: false,
      });
    }
    Object.defineProperty(mergedModel, PROVIDER_ROUTE_METADATA, {
      value: { ...primary, alternatives: routes } satisfies ProviderRouteMetadata,
      enumerable: false,
      configurable: false,
    });
    return mergedModel;
  });
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function modelSupports(model: ProviderModel): Record<string, unknown> {
  return objectRecord(objectRecord(model.capabilities).supports);
}

function reasoningForPath(model: ProviderModel, path: ModelEndpointPath): string[] {
  const supports = modelSupports(model);
  const byEndpoint = supports.reasoning_effort_by_endpoint;
  if (byEndpoint && typeof byEndpoint === 'object' && !Array.isArray(byEndpoint)) {
    const value = (byEndpoint as Record<string, unknown>)[path];
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  }
  return Array.isArray(supports.reasoning_effort)
    ? supports.reasoning_effort.filter((item): item is string => typeof item === 'string')
    : [];
}

function imageSupportForPath(model: ProviderModel, path: ModelEndpointPath): boolean {
  const supports = modelSupports(model);
  const byEndpoint = supports.input_images_by_endpoint;
  if (byEndpoint && typeof byEndpoint === 'object' && !Array.isArray(byEndpoint)) {
    return (byEndpoint as Record<string, unknown>)[path] === true;
  }
  if (supports.input_images === true || supports.vision === true) return true;
  for (const value of [
    (model as Record<string, unknown>).input_modalities,
    (model as Record<string, unknown>).modalities,
    (model as Record<string, unknown>).supported_modalities,
  ]) {
    const modalities = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
    if (modalities.length === 0) continue;
    return modalities.some((item) => typeof item === 'string' && /image|vision|visual/i.test(item));
  }
  return false;
}

/**
 * Shared public image-input decision for one supported endpoint. An explicit
 * endpoint map is authoritative (including false/missing values); only when it
 * is absent do global capability flags and top-level modality lists apply.
 */
export function modelSupportsImagesForEndpoint(
  model: ProviderModel,
  path: ModelEndpointPath,
): boolean {
  return imageSupportForPath(model, path);
}

function intersectStrings(groups: string[][]): string[] {
  if (groups.length === 0) return [];
  return [...new Set(groups[0])].filter(value => groups.slice(1).every(group => group.includes(value)));
}

function mergeSelfHostSafetyMetadata(
  primary: ProviderModel,
  sourceModels: ProviderModel[],
  supportedEndpoints: ModelEndpoint[],
): Record<string, unknown> {
  const maxModelLengths = sourceModels
    .map(model => model.max_model_len)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  const capabilities = objectRecord(primary.capabilities);
  const supports = { ...objectRecord(capabilities.supports) };
  delete supports.reasoning_effort;
  delete supports.reasoning_effort_by_endpoint;
  delete supports.input_images;
  delete supports.input_images_by_endpoint;
  delete supports.vision;

  const reasoningByEndpoint: Partial<Record<ModelEndpointPath, string[]>> = {};
  const imageByEndpoint: Partial<Record<ModelEndpointPath, boolean>> = {};
  const reasoningAcrossPaths: string[][] = [];
  let imagesSupportedOnDefaultPath = false;
  for (const endpoint of supportedEndpoints) {
    const candidates = sourceModels.filter(model => model.supported_endpoints.some(item => item.path === endpoint.path));
    const reasoning = intersectStrings(candidates.map(model => reasoningForPath(model, endpoint.path)));
    reasoningAcrossPaths.push(reasoning);
    reasoningByEndpoint[endpoint.path] = reasoning;
    const supportsImages = candidates.length > 0 && candidates.every(model => imageSupportForPath(model, endpoint.path));
    if (supportsImages) imageByEndpoint[endpoint.path] = true;
    if (endpoint === supportedEndpoints[0]) imagesSupportedOnDefaultPath = supportsImages;
  }

  const reasoning = intersectStrings(reasoningAcrossPaths);
  if (reasoning.length > 0) supports.reasoning_effort = reasoning;
  if (Object.keys(reasoningByEndpoint).length > 0) supports.reasoning_effort_by_endpoint = reasoningByEndpoint;
  if (imagesSupportedOnDefaultPath) supports.input_images = true;
  if (Object.keys(imageByEndpoint).length > 0) supports.input_images_by_endpoint = imageByEndpoint;

  const mergedCapabilities = { ...capabilities, supports };
  // `data` is the generic aggregate catalog and its default must belong to
  // the cross-endpoint intersection. The Codex field adapter
  // chooses the Responses vocabulary separately; do not leak an xhigh-only
  // Responses default into a Chat-Completions-capable aggregate row.
  const defaultReasoningLevel = typeof primary.default_reasoning_level === 'string'
    && reasoning.includes(primary.default_reasoning_level)
    ? primary.default_reasoning_level
    : undefined;
  return {
    ...(maxModelLengths.length > 0 ? { max_model_len: Math.min(...maxModelLengths) } : {}),
    ...(Object.keys(capabilities).some(key => key !== 'supports') || Object.keys(supports).length > 0
      ? { capabilities: mergedCapabilities }
      : primary.capabilities !== undefined ? { capabilities: undefined } : {}),
    ...(defaultReasoningLevel
      ? { default_reasoning_level: defaultReasoningLevel }
      : typeof primary.default_reasoning_level === 'string' ? { default_reasoning_level: undefined } : {}),
  };
}

function endpointPathFromKind(kind: string | undefined): ModelEndpointPath | undefined {
  if (kind === '/messages' || kind === '/chat/completions' || kind === '/responses') return kind;
  return undefined;
}

function endpointPathForVerify(models: ProviderModel[], requested?: string): ModelEndpointPath {
  const wanted = endpointPathFromKind(requested);
  if (wanted && models.some((model) => model.supported_endpoints.some((endpoint) => endpoint.path === wanted))) return wanted;
  for (const path of ['/chat/completions', '/responses', '/messages'] as ModelEndpointPath[]) {
    if (models.some((model) => model.supported_endpoints.some((endpoint) => endpoint.path === path))) return path;
  }
  return '/chat/completions';
}

function verifyPathForEndpoint(path: ModelEndpointPath): string {
  return path;
}

export async function detectSelfHostEndpoint(endpoint: SelfHostEndpointRecord): Promise<SelfHostDetectionResult> {
  try {
    const loaded = await loadSelfHostCatalog(endpoint);
    const models = loaded.models.filter(model => model.supported_endpoints.length > 0);
    return {
      ok: true,
      discoveryState: models.length > 0 ? 'ready' : 'empty',
      available: models.length > 0,
      ...(models.length ? {} : { error: 'No callable models detected' }),
      endpoint: { id: endpoint.id, name: endpoint.name, baseUrl: sanitizedUrl(endpoint.baseUrl), hasApiKey: Boolean(endpoint.apiKey) },
      models: models.map((model) => ({ id: model.id, supportedEndpoints: model.supported_endpoints.map((item) => item.path) })),
      routeAvailableEndpoints: [...loaded.routes],
    };
  } catch (err) {
    return {
      ok: false,
      discoveryState: 'offline',
      available: false,
      endpoint: { id: endpoint.id, name: endpoint.name, baseUrl: sanitizedUrl(endpoint.baseUrl), hasApiKey: Boolean(endpoint.apiKey) },
      models: [],
      routeAvailableEndpoints: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function loadSelfHostCatalog(
  endpoint: SelfHostEndpointRecord,
  signal?: AbortSignal,
): Promise<LoadedSelfHostCatalog> {
  const headers: Record<string, string> = endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {};
  return loadSelfHostCatalogFromBaseUrl(endpoint.baseUrl, headers, signal);
}

export async function verifySelfHostEndpoint(
  endpoint: SelfHostEndpointRecord,
  options: { modelId?: string; endpointPath?: string } = {},
): Promise<SelfHostVerifyResult> {
  const generation = catalogGeneration;
  const request = (verificationRequests.get(endpoint.id) ?? 0) + 1;
  verificationRequests.set(endpoint.id, request);
  const attempt = await verifySelfHostEndpointRequest(endpoint, options);
  const result = attempt.result;
  const current = getSelfHostEndpointRecord(endpoint.id);
  if (generation === catalogGeneration && current && endpointFingerprint(current) === attempt.endpointFingerprint && verificationRequests.get(endpoint.id) === request) {
    if (!result.ok && result.model && attempt.operation && isCurrentEndpointOperation(current.id, attempt.operation)) {
      await refreshSelfHostEndpoint(current, undefined, attempt.operation);
    }
    const entry = endpointCatalog.get(endpoint.id);
    if (generation === catalogGeneration && entry?.fingerprint === endpointFingerprint(current) && verificationRequests.get(endpoint.id) === request) {
      entry.diagnostic.verification = { ...result, checkedAt: new Date().toISOString() };
    }
  }
  return result;
}

interface SelfHostVerifyAttempt {
  result: SelfHostVerifyResult;
  endpointFingerprint: string;
  operation?: EndpointDiscoveryOperation;
}

async function verifySelfHostEndpointRequest(
  endpoint: SelfHostEndpointRecord,
  options: { modelId?: string; endpointPath?: string } = {},
): Promise<SelfHostVerifyAttempt> {
  const startedAt = Date.now();
  const stored = getSelfHostEndpointRecord(endpoint.id);
  const savedDiscovery = stored && endpointFingerprint(stored) === endpointFingerprint(endpoint)
    ? await discoverSavedSelfHostEndpoint(endpoint.id)
    : null;
  const activeEndpoint = savedDiscovery?.endpoint ?? endpoint;
  const detected = savedDiscovery
    ? detectionFromDiagnostic(activeEndpoint, savedDiscovery.diagnostic)
    : await detectSelfHostEndpoint(endpoint);
  const finish = (result: SelfHostVerifyResult): SelfHostVerifyAttempt => ({
    result,
    endpointFingerprint: endpointFingerprint(activeEndpoint),
    operation: savedDiscovery?.operation,
  });
  const models = detected.models;
  const model = options.modelId && models.some((candidate) => candidate.id === options.modelId)
    ? options.modelId
    : models[0]?.id;
  if (!model) {
    return finish({ ok: false, durationMs: Date.now() - startedAt, endpoint: '/chat/completions', model: '', error: detected.error ?? 'No callable model was detected' });
  }
  const normalizedModels = models.map((candidate) => ({
    id: candidate.id,
    object: 'model' as const,
    provider: 'self-host' as Provider,
    supported_endpoints: candidate.supportedEndpoints.map((path) => ENDPOINTS[path]),
  }));
  // Resolve the route against the selected model. Looking at every detected
  // model lets an explicit endpointPath for model A accidentally select a
  // route that is only supported by model B.
  const selectedModel = normalizedModels.find((candidate) => candidate.id === model);
  const endpointPath = endpointPathForVerify(selectedModel ? [selectedModel] : normalizedModels, options.endpointPath);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (activeEndpoint.apiKey) headers.Authorization = `Bearer ${activeEndpoint.apiKey}`;
  if (endpointPath === '/messages') headers['anthropic-version'] = '2023-06-01';
  const body = endpointPath === '/responses'
    ? { model, input: 'Reply with exactly OK.', max_output_tokens: 512, stream: false }
    : { model, messages: [{ role: 'user', content: 'Reply with exactly OK.' }], max_tokens: 16, stream: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch(`${activeEndpoint.baseUrl}${verifyPathForEndpoint(endpointPath)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    const raw = (await readUpstreamFetchBody(response, 1 * 1024 * 1024)).toString('utf8');
    return finish({
      ok: response.ok,
      status: response.status,
      durationMs: Date.now() - startedAt,
      endpoint: endpointPath,
      model,
      responsePreview: raw.slice(0, 500),
      ...(response.ok ? {} : { error: `Endpoint returned HTTP ${response.status}` }),
    });
  } catch (err) {
    return finish({
      ok: false,
      durationMs: Date.now() - startedAt,
      endpoint: endpointPath,
      model,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
}

function providerVerifyPath(provider: Provider, endpoint: ModelEndpointPath): string {
  if (provider === 'deepseek') return endpoint === '/messages' ? '/anthropic/v1/messages' : endpoint;
  if (provider === 'copilot' && endpoint === '/messages') return '/v1/messages';
  if (provider === 'openai-codex' && endpoint === '/chat/completions') return '/responses';
  if (provider === 'azure' && endpoint === '/chat/completions') return '/chat/completions';
  return endpoint;
}

function providerVerifyBody(provider: Provider, endpoint: ModelEndpointPath, model: string): Record<string, unknown> {
  if (provider === 'openai-codex' && (endpoint === '/chat/completions' || endpoint === '/responses')) {
    return codexResponsesRequest({
      model,
      input: [{ role: 'user', content: 'Reply with exactly OK.' }],
      // The ChatGPT Codex backend only accepts streaming Responses requests.
      // Verify consumes the short SSE response body after the call completes.
      stream: true,
    });
  }
  if (endpoint === '/responses') return { model, input: 'Reply with exactly OK.', max_output_tokens: 512, stream: false };
  if (endpoint === '/messages') return { model, max_tokens: 16, stream: false, messages: [{ role: 'user', content: 'Reply with exactly OK.' }] };
  return {
    model,
    messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
    [provider === 'azure' ? 'max_completion_tokens' : 'max_tokens']: 16,
    stream: false,
  };
}

async function verifyProviderModel(provider: Provider, model: ProviderModel): Promise<ProviderVerifyResult> {
  const startedAt = Date.now();
  const endpoint = endpointPathForVerify([model]);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let baseUrl: string;
  let deepseekSecret: string | undefined;
  let geminiSecret: string | undefined;
  try {
    if (provider === 'copilot') {
      headers.Authorization = `Bearer ${await getCopilotToken()}`;
      Object.assign(headers, copilotHeaders(headers.Authorization.slice('Bearer '.length)));
      if (endpoint === '/messages') headers['anthropic-version'] = '2023-06-01';
      baseUrl = getBaseUrl();
    } else if (provider === 'deepseek') {
      const config = getDeepSeekConfig();
      deepseekSecret = config?.apiKey;
      headers.Authorization = `Bearer ${deepseekSecret ?? ''}`;
      baseUrl = config?.baseUrl ?? '';
    } else if (provider === 'azure') {
      headers['api-key'] = getAzureOpenAiConfig()?.apiKey ?? '';
      baseUrl = configuredBaseUrl(provider) ?? '';
    } else if (provider === 'gemini') {
      const config = getGeminiConfig();
      geminiSecret = config?.apiKey;
      headers.Authorization = `Bearer ${geminiSecret ?? ''}`;
      baseUrl = config?.baseUrl ?? '';
    } else {
      Object.assign(headers, await getOpenAiCodexRequestHeaders());
      baseUrl = OPENAI_CODEX_BASE_URL;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const response = await fetch(`${baseUrl}${providerVerifyPath(provider, endpoint)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(providerVerifyBody(provider, endpoint, model.id)),
        signal: controller.signal,
      });
      const raw = (await readUpstreamFetchBody(response, 1 * 1024 * 1024)).toString('utf8');
      const safePreview = raw
        .replaceAll(deepseekSecret ?? '\u0000', '[REDACTED]')
        .replaceAll(geminiSecret ?? '\u0000', '[REDACTED]');
      return {
        provider,
        target: provider,
        ok: response.ok,
        status: response.status,
        durationMs: Date.now() - startedAt,
        endpoint,
        model: model.id,
        responsePreview: safePreview.slice(0, 500),
        ...(response.ok ? {} : { error: `Endpoint returned HTTP ${response.status}` }),
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      provider,
      target: provider,
      ok: false,
      durationMs: Date.now() - startedAt,
      endpoint,
      model: model.id,
      error: provider === 'deepseek' ? 'DeepSeek verification request failed' : err instanceof Error ? err.message : String(err),
    };
  }
}

export async function verifyProvider(provider: Provider): Promise<ProviderVerifyResult[]> {
  if (provider === 'self-host') {
    const endpoints = listSelfHostEndpointRecords().filter((endpoint) => endpoint.enabled);
    if (endpoints.length === 0) {
      const error = 'No self-host endpoints configured';
      return [{ provider, target: provider, ok: false, durationMs: 0, endpoint: '/chat/completions', model: '', error }];
    }
    return Promise.all(endpoints.map(async (endpoint) => {
      const result = await verifySelfHostEndpoint(endpoint);
      return { provider, target: endpoint.name, ...result };
    }));
  }

  const startedAt = Date.now();
  let catalog: ProviderCatalogState;
  try {
    catalog = await getProviderCatalog(provider, { force: true });
  } catch (err) {
    return [{ provider, target: provider, ok: false, durationMs: Date.now() - startedAt, endpoint: '/chat/completions', model: '', error: err instanceof Error ? err.message : String(err) }];
  }
  if (!catalog.configured) {
    return [{ provider, target: provider, ok: false, durationMs: Date.now() - startedAt, endpoint: '/chat/completions', model: '', error: 'Provider is not connected' }];
  }
  if (!catalog.available || catalog.models.length === 0) {
    return [{ provider, target: provider, ok: false, durationMs: Date.now() - startedAt, endpoint: '/chat/completions', model: '', error: catalog.unavailableReason ?? 'No callable model is available' }];
  }
  return [await verifyProviderModel(provider, catalog.models[0])];
}

export async function verifyProviders(): Promise<ProviderVerifyResult[]> {
  const providers = getActiveProviders();
  const results = await Promise.all(providers.map((provider) => verifyProvider(provider)));
  return results.flat();
}

function normalizeOpenAiCodexModel(row: any): ProviderModel | null {
  if (!isPublicCodexModel(row)) return null;
  const id = typeof row?.id === 'string'
    ? row.id
    : typeof row?.slug === 'string'
      ? row.slug
      : typeof row?.model === 'string'
        ? row.model
        : null;
  if (!id) return null;
  const model: ProviderModel = {
    ...publicModelMetadata(row),
    id,
    object: 'model',
    provider: 'openai-codex',
    // Chat Completions is exposed by the hub and bridged to Codex Responses.
    supported_endpoints: [
      ENDPOINTS['/chat/completions'],
      ENDPOINTS['/responses'],
    ],
  };
  // Upstream Codex rows declare image input as a top-level modality list;
  // expose it as the shared capability flag so public clients and the Codex
  // installer both derive image support from capabilities.supports.
  if (explicitImageSupportForModel(row) === true) {
    const existingCapabilities = model.capabilities && typeof model.capabilities === 'object' && !Array.isArray(model.capabilities)
      ? model.capabilities as Record<string, unknown>
      : {};
    const existingSupports = existingCapabilities.supports && typeof existingCapabilities.supports === 'object' && !Array.isArray(existingCapabilities.supports)
      ? existingCapabilities.supports as Record<string, unknown>
      : {};
    model.capabilities = {
      ...existingCapabilities,
      supports: {
        ...existingSupports,
        input_images: true,
        // The bridge makes image support endpoint-agnostic for this provider.
        input_images_by_endpoint: { '/chat/completions': true, '/responses': true },
      },
    };
  }
  return withRawModelMetadata(model, row);
}

function rowsFromRawCatalog(raw: any): any[] {
  const data = Array.isArray(raw) ? raw : raw?.data ?? raw?.models;
  if (!Array.isArray(data)) throw new Error('/models response did not contain a model array');
  return data;
}

/* Google lists far more than chat models under one key (TTS, image/Nano
 * Banana, transcribe, embeddings, Lyria music, live/robotics/agent variants).
 * Keep only names that still look like general chat LLMs; the authoritative
 * gate is the native list's supportedGenerationMethods metadata. */
const GEMINI_NON_CHAT_MODEL = /(nano-banana|-tts\b|-image\b|transcribe|embedding|lyria|live|robotics|computer-use|genie-|\baqa\b|decision|antigravity|deep-research)/i;

interface GeminiNativeModelRow {
  name: string;
  methods: string[];
  row: Record<string, unknown>;
}

async function fetchGeminiNativeModelRows(
  nativeRoot: string,
  apiKey: string,
  signal?: AbortSignal,
): Promise<GeminiNativeModelRow[]> {
  const rows: GeminiNativeModelRow[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const url = new URL(`${nativeRoot}/models`);
    url.searchParams.set('pageSize', '200');
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    // The native surface rejects Bearer auth; it requires the goog key header.
    const raw = await fetchJson(url.toString(), { 'x-goog-api-key': apiKey }, signal);
    for (const row of Array.isArray(raw?.models) ? raw.models : []) {
      if (!row || typeof row.name !== 'string' || !row.name.trim()) continue;
      rows.push({
        name: row.name.trim(),
        methods: Array.isArray(row.supportedGenerationMethods)
          ? row.supportedGenerationMethods.filter((method: unknown): method is string => typeof method === 'string')
          : [],
        row,
      });
    }
    pageToken = typeof raw?.nextPageToken === 'string' && raw.nextPageToken ? raw.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return rows;
}

function geminiChatModelRow(provider: Provider, name: string, native?: GeminiNativeModelRow['row']): ProviderModel {
  return {
    ...publicModelMetadata({
      ...(native?.displayName !== undefined ? { display_name: native.displayName } : {}),
      ...(native?.description !== undefined ? { description: native.description } : {}),
      ...(native?.inputTokenLimit !== undefined ? { context_length: native.inputTokenLimit } : {}),
      ...(native?.outputTokenLimit !== undefined ? { limits: { max_output_tokens: native.outputTokenLimit } } : {}),
      // Google's model list metadata omits input modalities for these keys,
      // but every chat row kept by the filter above (Gemini/Gemma chat) is
      // multimodal; the chat UI reads this flag for its image-attach button.
      capabilities: { supports: { input_images: true } },
      input_modalities: ['text', 'image'],
    }),
    id: name,
    object: 'model',
    provider,
    // Google's OpenAI-compatible surface exposes Chat Completions only.
    supported_endpoints: [ENDPOINTS['/chat/completions']],
  };
}

/* Plan gating: the metadata list shows every model the account family knows,
 * but a plan/key can still reject individual ids (retired models answer 404
 * "no longer available to new users"). countTokens only tokenizes — no
 * generation, no inference billing — so it is the sanctioned probe. A 404
 * means this credential cannot use the model at all; any other outcome
 * (including transport errors) keeps the row so transient failures never
 * empty the catalog. A 404 can also mean "not supported for countTokens",
 * so only rows whose metadata advertises countTokens are probed; the rest
 * are kept unverified rather than risk false removal. */
/* Plan verdicts are per API key and far more stable than the 5-minute
 * catalog TTL (plans change on the scale of days). Caching them collapses
 * steady-state refreshes to a single list request: only ids never probed
 * (new Google releases) or whose verdict aged out cost a countTokens.
 * Ambiguous outcomes (429/5xx/transport) are never cached, so they retry
 * next refresh instead of freezing a wrong answer. */
const GEMINI_PLAN_VERDICT_TTL_MS = 24 * 60 * 60 * 1000;
const geminiPlanVerdicts = new Map<string, Map<string, { ok: boolean; checkedAt: number }>>();

export function clearGeminiPlanVerdicts(): void {
  geminiPlanVerdicts.clear();
}

async function filterGeminiPlanAvailable(
  nativeRoot: string,
  apiKey: string,
  candidates: GeminiNativeModelRow[],
  signal?: AbortSignal,
): Promise<GeminiNativeModelRow[]> {
  const verdicts = geminiPlanVerdicts.get(apiKey) ?? new Map<string, { ok: boolean; checkedAt: number }>();
  geminiPlanVerdicts.set(apiKey, verdicts);
  const now = Date.now();
  const fresh = (name: string) => {
    const verdict = verdicts.get(name);
    return verdict !== undefined && now < verdict.checkedAt + GEMINI_PLAN_VERDICT_TTL_MS;
  };
  const usable: GeminiNativeModelRow[] = [];
  const queue: GeminiNativeModelRow[] = [];
  const kept = candidates.filter(candidate => {
    if (!candidate.methods.includes('countTokens')) return true;
    if (!fresh(candidate.name)) { queue.push(candidate); return false; }
    // Cached verdict: a cached 'ok' keeps, a cached 404 stays removed.
    return verdicts.get(candidate.name)!.ok;
  });
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        const response = await fetchWithUpstreamTimeout(`${nativeRoot}/${item.name}:countTokens`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({ contents: [{ parts: [{ text: '.' }] }] }),
          signal,
        });
        await response.body?.cancel();
        if (response.status === 404) {
          verdicts.set(item.name, { ok: false, checkedAt: Date.now() });
          continue;
        }
        if (response.ok) verdicts.set(item.name, { ok: true, checkedAt: Date.now() });
      } catch {
        if (signal?.aborted) throw signal.reason;
        // Probe failure: keep the model, the request path still surfaces errors.
      }
      usable.push(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  return candidates.filter(candidate => kept.includes(candidate) || usable.includes(candidate));
}

export async function getProviderCatalog(provider: Provider, options: ProviderCatalogOptions = {}): Promise<ProviderCatalogState> {
  options.signal?.throwIfAborted();
  const generation = providerGenerationFor(provider);
  if (provider === 'copilot' && !hasCopilotCredentials()) {
    const disabled: ProviderCatalogState = {
      provider,
      configured: false,
      available: false,
      models: [],
      unavailableReason: 'Copilot credentials not configured',
      lastCheckedAt: new Date().toISOString(),
    };
    providerCatalogCache.delete(provider);
    providerState.set(provider, disabled);
    return disabled;
  }
  const now = Date.now();
  const cached = providerCatalogCache.get(provider);
  if (provider !== 'self-host' && !options.force && cached && now < cached.expiresAt) return cached.state;

  const checkedAt = new Date().toISOString();
  const cacheMs = getProviderModelsCacheMs();
  const cacheState = (state: ProviderCatalogState): ProviderCatalogState => {
    if (!isCurrentProviderGeneration(provider, generation)) return state;
    const saved = setState(state);
    providerCatalogCache.set(provider, {
      state: saved,
      expiresAt: cacheMs > 0 ? now + cacheMs : now,
    });
    return saved;
  };

  if (provider === 'deepseek') {
    const config = getDeepSeekConfig();
    if (!config) return cacheState(unavailableState(provider, 'DeepSeek API key is not configured', checkedAt));
    try {
      const raw = await fetchJson(`${config.baseUrl}/models`, { Authorization: `Bearer ${config.apiKey}` }, options.signal);
      options.signal?.throwIfAborted();
      const models = rowsFromRawCatalog(raw).flatMap((row): ProviderModel[] => {
        if (!row || typeof row.id !== 'string' || !row.id.trim()) return [];
        const levels = Array.isArray(row.effort?.supported_levels) ? row.effort.supported_levels.filter((level: unknown): level is string => typeof level === 'string') : [];
        return [{ ...publicModelMetadata(row), id: row.id, object: 'model', provider,
          supported_endpoints: [ENDPOINTS['/chat/completions'], ENDPOINTS['/responses'], ENDPOINTS['/messages']],
          capabilities: { supports: { reasoning_effort: levels, input_images: Array.isArray(row.input_modalities) && row.input_modalities.includes('image') }, limits: { max_output_tokens: row.max_output_tokens } },
          default_reasoning_level: row.effort?.default_level,
        }];
      });
      emitCatalogSucceeded(provider, models, generation);
      return cacheState(catalogSuccessState(provider, checkedAt, models, { rawCatalog: raw }));
    } catch (err: any) {
      options.signal?.throwIfAborted();
      // Do not expose upstream error bodies, which may contain credentials.
      emitCatalogFailed(provider, 'DeepSeek catalog request failed', generation);
      return cacheState(catalogFailureState(provider, checkedAt, 'DeepSeek catalog request failed'));
    }
  }

  if (provider === 'azure') {
    const config = getAzureOpenAiConfig();
    if (!config) return cacheState(unavailableState(provider, 'Azure OpenAI endpoint and API key are not configured', checkedAt));
    try {
      const ids = getServiceConfig().azureLlmModels;
      const records = new Array<any>(ids.length);
      let cursor = 0;
      let failed = false;
      const lookups = await Promise.allSettled(Array.from({ length: Math.min(4, ids.length) }, async () => {
        while (cursor < ids.length && !failed) {
          const index = cursor++;
          try {
            records[index] = await fetchJson(`${config.baseUrl}/models/${encodeURIComponent(ids[index])}`,
              { 'api-key': config.apiKey }, options.signal, true);
          } catch (error) { failed = true; throw error; }
        }
      }));
      const failure = lookups.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
      options.signal?.throwIfAborted();
      const models = ids.flatMap((id, index): ProviderModel[] => {
        const row = records[index];
        if (!row || typeof row.id !== 'string' || !row.id.trim()) return [];
        const curated = AZURE_MODEL_METADATA_BY_ID[row.id];
        const native = [ENDPOINTS['/chat/completions'], ENDPOINTS['/responses']];
        const supported = curated
          ? curated.supportedEndpoints.map(endpoint => ENDPOINTS[endpoint])
          : row.supported_endpoints === undefined ? native
            : normalizeEndpointList(row.supported_endpoints).filter(endpoint => native.some(item => item.path === endpoint.path));
        if (!supported.length) return [];
        return [{ ...publicModelMetadata(row), ...curated?.publicMetadata, id, object: 'model', provider, supported_endpoints: supported,
          [PROVIDER_RAW_MODEL_METADATA]: row }];
      });
      emitCatalogSucceeded(provider, models, generation);
      return cacheState(catalogSuccessState(provider, checkedAt, models, {
        rawCatalog: { object: 'list', data: records.filter(Boolean) },
      }));
    } catch {
      options.signal?.throwIfAborted();
      const reason = 'Azure OpenAI catalog request failed';
      emitCatalogFailed(provider, reason, generation);
      return cacheState(catalogFailureState(provider, checkedAt, reason));
    }
  }

  if (provider === 'self-host') {
    const allEndpoints = listSelfHostEndpointRecords();
    const refreshResults = await Promise.all(allEndpoints.filter(endpoint => endpoint.enabled).map(async endpoint => {
      const entry = endpointCatalog.get(endpoint.id);
      if (options.force || !entry || entry.fingerprint !== endpointFingerprint(endpoint) || now >= entry.expiresAt) {
        return refreshSelfHostEndpoint(endpoint, options.signal);
      }
      return null;
    }));
    const didRefresh = refreshResults.some(result => result?.committed === true);
    // Re-read configuration after awaits: a delete/disable/edit wins over an old probe.
    const endpointDetails: SelfHostEndpointDiagnostic[] = listSelfHostEndpointRecords().map(endpoint => {
      const entry = endpointCatalog.get(endpoint.id);
      const diagnostic = entry?.fingerprint === endpointFingerprint(endpoint) ? entry.diagnostic : undefined;
      return {
        ...(diagnostic ?? { configured: true, available: false, models: [], modelCount: 0, unavailableReason: 'Needs detect', discoveryState: 'unchecked' }),
        id: endpoint.id, name: endpoint.name, baseUrl: endpoint.baseUrl, enabled: endpoint.enabled, legacy: endpoint.legacy,
        ...(!endpoint.enabled ? { available: false, unavailableReason: 'Endpoint is disabled' } : {}),
      } satisfies SelfHostEndpointDiagnostic;
    });
    const models = mergeSelfHostModels(endpointDetails.filter(endpoint => endpoint.enabled && endpoint.available).flatMap(endpoint => endpoint.models));
    const previous = providerState.get(provider);
    const available = models.length > 0;
    const routeAvailableEndpoints = [...new Set(models.flatMap(model => model.supported_endpoints.map(route => route.path)))];
    const latestSuccessfulCatalogAt = endpointDetails
      .map(endpoint => endpoint.lastSuccessfulCatalogAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1);
    const latestCheckedAt = endpointDetails
      .map(endpoint => endpoint.lastCheckedAt)
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1);
    const hasEnabledEndpoint = endpointDetails.some(endpoint => endpoint.enabled);
    if (hasEnabledEndpoint && didRefresh) {
      if (available) emitCatalogSucceeded(provider, models, generation, new Set(routeAvailableEndpoints));
      else emitCatalogFailed(provider, endpointDetails.find(endpoint => endpoint.unavailableReason)?.unavailableReason ?? 'No self-host endpoints configured', generation);
    }
    return cacheState({
      provider, configured: endpointDetails.length > 0, available, models,
      lastKnownModels: available ? models : previous?.lastKnownModels ?? previous?.models,
      routeAvailableEndpoints,
      unavailableReason: available ? undefined : endpointDetails.length ? 'No self-host endpoint is available' : 'No self-host endpoints configured',
      lastCheckedAt: latestCheckedAt ?? previous?.lastCheckedAt,
      lastSuccessfulCatalogAt: latestSuccessfulCatalogAt ?? previous?.lastSuccessfulCatalogAt,
      rawCatalog: endpointDetails.length === 1 ? endpointDetails[0].rawCatalog : undefined,
      endpointDetails,
    });
  }

  if (provider === 'copilot') {
    if (!hasCopilotCredentials()) {
      return cacheState(unavailableState(provider, 'Copilot credentials not configured', checkedAt));
    }
    try {
      const catalog = await getCopilotModelCatalog(options.force, options.signal);
      options.signal?.throwIfAborted();
      const models = catalog.data.map(normalizeCopilotModel).filter((m): m is ProviderModel => !!m);
      emitCatalogSucceeded(provider, models, generation);
      return cacheState(catalogSuccessState(provider, checkedAt, models, { rawCatalog: catalog }));
    } catch (err: any) {
      options.signal?.throwIfAborted();
      emitCatalogFailed(provider, err, generation);
      return cacheState(catalogFailureState(provider, checkedAt, err?.message ?? String(err)));
    }
  }

  if (provider === 'gemini') {
    const config = getGeminiConfig();
    if (!config) return cacheState(unavailableState(provider, 'Gemini API key is not configured', checkedAt));
    try {
      // The OpenAI-compatible /models list carries no capability metadata, so
      // the native v1beta list (one level below the /openai root) is the
      // source of truth for which ids are usable chat models.
      const openAiRoot = config.baseUrl.replace(/\/+$/, '');
      const nativeRoot = /\/openai$/i.test(openAiRoot) ? openAiRoot.slice(0, -'/openai'.length) : openAiRoot;
      let nativeRows: GeminiNativeModelRow[] | null = null;
      try {
        nativeRows = await fetchGeminiNativeModelRows(nativeRoot, config.apiKey, options.signal);
      } catch (err: any) {
        options.signal?.throwIfAborted();
        // A custom proxy base URL may not expose the native surface; fall
        // back to the compatible list filtered by name only.
      }
      const models = nativeRows
        ? (await filterGeminiPlanAvailable(nativeRoot, config.apiKey,
            nativeRows
              .filter(({ methods, name }) => methods.includes('generateContent')
                && !methods.some(method => method === 'embedContent' || method === 'bidiGenerateContent')
                && !GEMINI_NON_CHAT_MODEL.test(name)),
            options.signal))
          .map(({ name, row }) => geminiChatModelRow(provider, name, row))
        : rowsFromRawCatalog(await fetchJson(`${openAiRoot}/models`, { Authorization: `Bearer ${config.apiKey}` }, options.signal))
          .flatMap((row): ProviderModel[] => {
            const id = typeof row?.id === 'string' && row.id.trim() ? row.id.trim() : null;
            if (!id || GEMINI_NON_CHAT_MODEL.test(id)) return [];
            return [geminiChatModelRow(provider, id)];
          });
      options.signal?.throwIfAborted();
      emitCatalogSucceeded(provider, models, generation);
      return cacheState(catalogSuccessState(provider, checkedAt, models, { rawCatalog: nativeRows ? { models: nativeRows.map(({ row }) => row) } : undefined }));
    } catch (err: any) {
      options.signal?.throwIfAborted();
      emitCatalogFailed(provider, 'Gemini catalog request failed', generation);
      return cacheState(catalogFailureState(provider, checkedAt, 'Gemini catalog request failed'));
    }
  }

  if (provider === 'openai-codex') {
    if (!hasOpenAiCodexCredentials()) {
      return cacheState(unavailableState(provider, 'OpenAI Codex subscription is not connected', checkedAt));
    }
    const baseUrl = configuredBaseUrl(provider)!;
    try {
      const headers = await providerRequestHeaders(provider, options.signal);
      // This version selects the Codex model manifest and is intentionally
      // independent from ai-proxy-hub's APP_VERSION.
      const version = encodeURIComponent(await resolveCodexClientVersion({
        signal: options.signal,
        onWarning: (message) => {
          if (!isCurrentProviderGeneration(provider, generation)) return;
          emitLogEvent({
            level: 'warn',
            event: 'provider.catalog.client_version_fallback',
            message,
            provider,
          });
        },
      }));
      const raw = await fetchJson(`${baseUrl}/models?client_version=${version}`, headers, options.signal);
      options.signal?.throwIfAborted();
      const models = rowsFromRawCatalog(raw).map(normalizeOpenAiCodexModel).filter((m): m is ProviderModel => !!m);
      emitCatalogSucceeded(provider, models, generation);
      return cacheState(catalogSuccessState(provider, checkedAt, models, { rawCatalog: raw }));
    } catch (err: any) {
      options.signal?.throwIfAborted();
      emitCatalogFailed(provider, err, generation);
      return cacheState(catalogFailureState(provider, checkedAt, err?.message ?? String(err)));
    }
  }

  const baseUrl = configuredBaseUrl(provider);
  if (!baseUrl) {
    return cacheState(unavailableState(provider, `${provider} base URL not set`, checkedAt));
  }

  try {
    const headers = providerHeaders();
    const loaded = await loadSelfHostCatalogFromBaseUrl(baseUrl, headers, options.signal);
    emitCatalogSucceeded(provider, loaded.models, generation, loaded.routes);
    return cacheState(catalogSuccessState(provider, checkedAt, loaded.models, {
      routeAvailableEndpoints: [...loaded.routes],
      rawCatalog: loaded.rawCatalog,
    }));
  } catch (err: any) {
    options.signal?.throwIfAborted();
    emitCatalogFailed(provider, err, generation);
    return cacheState(catalogFailureState(provider, checkedAt, err?.message ?? String(err)));
  }
}

export function apiKeyCanUseProvider(apiKey: ApiKey, provider: Provider): boolean {
  return apiKey.enabled && apiKey.providers?.[provider] !== false;
}

export async function getAggregateModelCatalog(apiKey: ApiKey): Promise<AggregateModelCatalog> {
  const data: ProviderModel[] = [];
  for (const provider of getActiveProviders()) {
    if (!apiKeyCanUseProvider(apiKey, provider)) continue;
    const catalog = await getProviderCatalog(provider);
    if (!catalog.configured || !catalog.available) continue;
    data.push(...catalog.models);
  }
  const defaultModel = getServiceConfig().defaultLlmModel;
  const list = publicModelList(data);
  // Advertise the reserved selector as a catalog row so name-validating
  // clients can select it; a provider model that already owns the id wins.
  if (defaultModel && !data.some((row) => row.id === DEFAULT_LLM_MODEL_ALIAS)) {
    list.data.push({
      id: DEFAULT_LLM_MODEL_ALIAS,
      object: 'model',
      created: 0,
      owned_by: 'ai-proxy-hub',
      provider: DEFAULT_LLM_MODEL_ALIAS as ProviderModel['provider'],
      supported_endpoints: [
        { path: '/messages', protocol: 'anthropic-messages' },
        { path: '/chat/completions', protocol: 'openai-chat-completions' },
        { path: '/responses', protocol: 'openai-responses' },
      ],
    });
  }
  return { ...list, models: toCodexModelCatalog(data), default_model: defaultModel };
}

function toCodexModelCatalog(models: ProviderModel[]): CodexCatalogWireModel[] {
  // Same canonical facts, expressed using Codex ModelInfo field names.
  return buildCodexModelCatalog(models).map(entry => toCodexCatalogWireModel(entry));
}

export async function getProviderDiagnosticStates(options: ProviderCatalogOptions = {}): Promise<ProviderCatalogState[]> {
  return Promise.all(getActiveProviders().map(provider => getProviderCatalog(provider, options)));
}

function clearSelfHostCatalogCache(): void {
  invalidateProviderGeneration('self-host');
  catalogGeneration += 1;
  endpointCatalog.clear();
  endpointInflight.clear();
  endpointRequests.clear();
  verificationRequests.clear();
  providerState.delete('self-host');
  providerCatalogCache.delete('self-host');
}

export function clearSelfHostEndpointCatalog(endpointId: string): void {
  invalidateProviderGeneration('self-host');
  endpointCatalog.delete(endpointId);
  endpointInflight.delete(endpointId);
  endpointRequests.set(endpointId, (endpointRequests.get(endpointId) ?? 0) + 1);
  verificationRequests.set(endpointId, (verificationRequests.get(endpointId) ?? 0) + 1);
  providerState.delete('self-host');
  providerCatalogCache.delete('self-host');
}

export function clearProviderCatalogCache(provider?: Provider): void {
  if (provider === undefined || provider === 'gemini') clearGeminiPlanVerdicts();
  if (provider === 'self-host') {
    clearSelfHostCatalogCache();
    return;
  }
  if (provider) {
    invalidateProviderGeneration(provider);
    providerState.delete(provider);
    providerCatalogCache.delete(provider);
    return;
  }
  clearSelfHostCatalogCache();
  invalidateProviderGeneration('copilot');
  invalidateProviderGeneration('openai-codex');
  invalidateProviderGeneration('deepseek');
  providerState.clear();
  providerCatalogCache.clear();
}
