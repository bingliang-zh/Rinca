import type { ApiKey } from './auth';
import { getActiveProviders, isProvider, type Provider } from './providers';
import { isDefaultLlmModelAlias } from './providerTypes';
import { getServiceConfig } from './serviceConfig';
import {
  apiKeyCanUseProvider,
  getProviderCatalog,
  type ModelEndpointPath,
  type ModelProtocol,
  type ProviderModel,
  type ProviderRouteTarget,
  PROVIDER_RAW_MODEL_METADATA,
  PROVIDER_ROUTE_METADATA,
} from './providerCatalog';
import { openAiCodexModelProfile, type OpenAiCodexModelProfile } from './openaiCodexModels';

export type EndpointKind = 'messages' | 'chat' | 'responses';

export interface ResolvedProviderRoute {
  providerId: Provider;
  modelId: string;
  upstreamModelId: string;
  method: 'POST';
  publicPath: string;
  upstreamPath: string;
  endpointKind: EndpointKind;
  protocol: ModelProtocol;
  upstreamBaseUrl?: string;
  upstreamApiKey?: string;
  endpointId?: string;
  codexModelProfile?: OpenAiCodexModelProfile;
}

export class ProviderResolutionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code:
      | 'missing_model'
      | 'provider_not_found'
      | 'model_not_allowed'
      | 'provider_disabled'
      | 'provider_unavailable'
      | 'provider_route_unavailable',
    message: string,
  ) {
    super(message);
  }
}

interface ResolveOptions {
  apiKey: ApiKey;
  requestedProvider?: string;
  endpointKind: EndpointKind;
  body: unknown;
  publicPath: string;
}

const PUBLIC_PATH_BY_KIND: Record<EndpointKind, ModelEndpointPath> = {
  messages: '/messages',
  chat: '/chat/completions',
  responses: '/responses',
};

const PROTOCOL_BY_KIND: Record<EndpointKind, ModelProtocol> = {
  messages: 'anthropic-messages',
  chat: 'openai-chat-completions',
  responses: 'openai-responses',
};

const UPSTREAM_PATH_BY_PROVIDER: Record<Provider, Record<EndpointKind, string>> = {
  copilot: {
    messages: '/v1/messages',
    chat: '/chat/completions',
    responses: '/responses',
  },
  'self-host': {
    messages: '/messages',
    chat: '/chat/completions',
    responses: '/responses',
  },
  'openai-codex': {
    messages: '/messages',
    // The public Chat Completions surface is adapted to Codex Responses
    // before the request is sent upstream.
    chat: '/responses',
    responses: '/responses',
  },
  deepseek: { messages: '/anthropic/v1/messages', chat: '/chat/completions', responses: '/responses' },
  gemini: {
    messages: '/messages',
    chat: '/chat/completions',
    responses: '/responses',
  },
  azure: {
    messages: '/messages',
    chat: '/chat/completions',
    responses: '/responses',
  },
};

function modelFromBody(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const model = (body as any).model;
  if (typeof model !== 'string') return '';
  return model.trim() ? model : '';
}

function supportsEndpoint(model: ProviderModel, endpointKind: EndpointKind): boolean {
  const path = PUBLIC_PATH_BY_KIND[endpointKind];
  const protocol = PROTOCOL_BY_KIND[endpointKind];
  return model.supported_endpoints.some((endpoint) => endpoint.path === path && endpoint.protocol === protocol);
}

function buildResolved(
  provider: Provider,
  model: ProviderModel,
  endpointKind: EndpointKind,
  publicPath: string,
): ResolvedProviderRoute {
  const metadata = model[PROVIDER_ROUTE_METADATA];
  const requestedPath = PUBLIC_PATH_BY_KIND[endpointKind];
  const targets: ProviderRouteTarget[] = metadata?.alternatives
    ?? (metadata
      ? [{
          baseUrl: metadata.baseUrl,
          apiKey: metadata.apiKey,
          endpointId: metadata.endpointId,
          supportedEndpoints: metadata.supportedEndpoints ?? [],
        }]
      : []);
  const target = targets.find((candidate) => candidate.supportedEndpoints.includes(requestedPath)) ?? targets[0];
  return {
    providerId: provider,
    modelId: model.id,
    upstreamModelId: model.id,
    method: 'POST',
    publicPath,
    upstreamPath: UPSTREAM_PATH_BY_PROVIDER[provider][endpointKind],
    endpointKind,
    protocol: PROTOCOL_BY_KIND[endpointKind],
    upstreamBaseUrl: target?.baseUrl,
    upstreamApiKey: target?.apiKey,
    endpointId: target?.endpointId,
    ...(provider === 'openai-codex'
      ? { codexModelProfile: openAiCodexModelProfile(model[PROVIDER_RAW_MODEL_METADATA]) }
      : {}),
  };
}

interface ProviderModelLookup {
  model: ProviderModel | null;
  available: boolean;
  configured: boolean;
  routeAvailableEndpoints?: ModelEndpointPath[];
}

async function modelForProvider(provider: Provider, modelId: string): Promise<ProviderModelLookup> {
  const catalog = await getProviderCatalog(provider);
  const model = (catalog.available ? catalog.models : catalog.lastKnownModels ?? catalog.models).find((candidate) => candidate.id === modelId) ?? null;
  if (!catalog.configured || !catalog.available) {
    return {
      model,
      available: catalog.available,
      configured: catalog.configured,
      routeAvailableEndpoints: catalog.routeAvailableEndpoints,
    };
  }
  return {
    model,
    available: true,
    configured: true,
    routeAvailableEndpoints: catalog.routeAvailableEndpoints,
  };
}

function providerRouteUnavailable(provider: Provider, candidate: ProviderModelLookup, endpointKind: EndpointKind): boolean {
  if (provider !== 'self-host') return false;
  const path = PUBLIC_PATH_BY_KIND[endpointKind];
  if (path === '/chat/completions') return candidate.routeAvailableEndpoints !== undefined && !candidate.routeAvailableEndpoints.includes(path);
  return !candidate.routeAvailableEndpoints?.includes(path);
}

export async function resolveProviderRoute(options: ResolveOptions): Promise<ResolvedProviderRoute> {
  const modelId = modelFromBody(options.body);
  // The admin-configured default model answers requests that omit model and
  // requests naming the reserved 'default' selector. Without a configured
  // default, an omitted model is an error and a literal 'default' id falls
  // through to ordinary catalog matching.
  if (modelId === '' || isDefaultLlmModelAlias(modelId)) {
    const configuredDefault = getServiceConfig().defaultLlmModel;
    if (configuredDefault && configuredDefault !== modelId) {
      return resolveProviderRoute({
        ...options,
        body: { ...(options.body && typeof options.body === 'object' ? options.body : {}), model: configuredDefault },
      });
    }
    if (modelId === '') {
      throw new ProviderResolutionError(400, 'missing_model', 'Request body must include model');
    }
  }

  // Codex selectors preserve provider identity where canonical model ids collide.
  const separator = modelId.indexOf('/');
  const selectorProvider = modelId.slice(0, separator);
  if (options.requestedProvider === undefined && options.endpointKind === 'responses'
    && separator > 0 && isProvider(selectorProvider)) {
    return resolveProviderRoute({
      ...options, requestedProvider: selectorProvider,
      body: { ...(options.body as Record<string, unknown>), model: modelId.slice(separator + 1) },
    });
  }

  if (
    options.requestedProvider === undefined
    && options.endpointKind === 'responses'
    && modelId === 'gpt-6-luna-azure'
  ) {
    // The Codex-only selector maps to the canonical Azure model and reuses
    // provider-scoped availability and API-key authorization checks.
    return resolveProviderRoute({
      ...options,
      requestedProvider: 'azure',
      body: { ...(options.body as Record<string, unknown>), model: 'gpt-6-luna' },
    });
  }

  if (options.requestedProvider === undefined && options.endpointKind === 'responses' && modelId.endsWith('-deepseek')) {
    const canonical = modelId.slice(0, -'-deepseek'.length);
    const candidate = await modelForProvider('deepseek', canonical);
    if (candidate.model && supportsEndpoint(candidate.model, 'responses')) {
      return resolveProviderRoute({ ...options, requestedProvider: 'deepseek', body: { ...(options.body as Record<string, unknown>), model: canonical } });
    }
  }

  if (options.requestedProvider !== undefined) {
    if (!isProvider(options.requestedProvider)) {
      throw new ProviderResolutionError(404, 'provider_not_found', `Unknown provider '${options.requestedProvider}'`);
    }
    const provider = options.requestedProvider;
    if (!apiKeyCanUseProvider(options.apiKey, provider)) {
      throw new ProviderResolutionError(403, 'provider_disabled', `Provider '${provider}' is disabled for this key`);
    }
    const candidate = await modelForProvider(provider, modelId);
    if (!candidate.configured || !candidate.available) {
      throw new ProviderResolutionError(502, 'provider_unavailable', `Provider '${provider}' is unavailable`);
    }
    if (candidate.model && !supportsEndpoint(candidate.model, options.endpointKind) && providerRouteUnavailable(provider, candidate, options.endpointKind)) {
      throw new ProviderResolutionError(400, 'provider_route_unavailable', `Provider '${provider}' does not expose this endpoint`);
    }
    if (!candidate.model || !supportsEndpoint(candidate.model, options.endpointKind)) {
      throw new ProviderResolutionError(400, 'model_not_allowed', `Model '${modelId}' is not supported on this endpoint`);
    }
    return buildResolved(provider, candidate.model, options.endpointKind, options.publicPath);
  }

  // This Codex preset selector is an unscoped Responses alias, not an Azure catalog id.
  const isAzureCodexLunaAlias = options.endpointKind === 'responses' && modelId === 'gpt-6-luna-azure';
  const providers = isAzureCodexLunaAlias ? ['azure' as const] : getActiveProviders();
  const resolvedModelId = isAzureCodexLunaAlias ? 'gpt-6-luna' : modelId;
  let disabledMatch = false;
  let unavailableMatch = false;
  for (const provider of providers) {
    const candidate = await modelForProvider(provider, resolvedModelId);
    const matchingModel = candidate.model && supportsEndpoint(candidate.model, options.endpointKind)
      ? candidate.model
      : null;
    if (!candidate.configured || !candidate.available) {
      if (candidate.configured && matchingModel) {
        if (!apiKeyCanUseProvider(options.apiKey, provider)) disabledMatch = true;
        else unavailableMatch = true;
      }
      continue;
    }
    if (!matchingModel) continue;
    if (!apiKeyCanUseProvider(options.apiKey, provider)) {
      disabledMatch = true;
      continue;
    }
    return buildResolved(provider, matchingModel, options.endpointKind, options.publicPath);
  }

  if (disabledMatch) {
    throw new ProviderResolutionError(403, 'provider_disabled', `All matching providers for '${modelId}' are disabled for this key`);
  }
  if (unavailableMatch) {
    throw new ProviderResolutionError(502, 'provider_unavailable', `Provider for '${modelId}' is unavailable`);
  }
  throw new ProviderResolutionError(400, 'model_not_allowed', `Model '${modelId}' is not supported on this endpoint`);
}
