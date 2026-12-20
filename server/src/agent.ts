
/**
 * Hub-side browser-agent integration (spec 22 "Public Browser-Agent Contract",
 * "Errors and Availability", "Observability and Usage").
 *
 * The Hub authenticates the browser caller, validates the request, resolves the
 * exact provider endpoint/model, and relays one private, authenticated turn to
 * the Pi SDK bridge sidecar. It never exposes the bridge credential or the
 * internal bearer token, and it never logs user or search content.
 *
 * Turn concurrency/idempotency is owned by the bridge (the spec's single source
 * of truth): the Hub forwards the bridge's pre-stream 4xx/5xx errors verbatim.
 */

import * as crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import express, { type Request as ExpressRequest, type Response as ExpressResponse, type NextFunction } from 'express';
import type { ApiKey } from './auth';
import { emitLogEvent } from './logger';
import { logRequest } from './db';
import {
  getAggregateModelCatalog,
  apiKeyCanUseProvider,
  modelSupportsImagesForEndpoint,
  type ProviderModel,
  type ModelEndpointPath,
  type ProviderRouteMetadata,
  PROVIDER_ROUTE_METADATA,
} from './providerCatalog';
import { listSelfHostEndpointRecords } from './selfHostEndpoints';
import { modelThinkingOffMode } from './modelThinkingOffMode';
import { getActiveProviders, type Provider } from './providers';
import {
  API_ENDPOINTS,
  IMAGE_MEDIA_TYPES as CONTRACT_IMAGE_MEDIA_TYPES,
  MAX_CONTENT_PARTS,
  MAX_FIELD_BYTES,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_SOURCES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_SOURCE_FIELD_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  PROVIDERS,
  isAgentErrorCode,
  REQUEST_BODY_LIMIT_BYTES,
  type AgentApiEndpoint,
  type AgentErrorCode,
  type AgentImageMediaType,
  type AgentProvider,
} from '@hub/agent-contract';

declare global {
  namespace Express {
    interface Request {
      apiKey?: ApiKey;
      requestId?: string;
    }
  }
}

// ---------------------------------------------------------------------------
// Limits (spec 22 "Request" table)
// ---------------------------------------------------------------------------
// The browser, the Hub, and the bridge validate the same request, so every
// bound and vocabulary below comes from `shared/agent-contract`; the values in
// `contract.json` are the single source of truth. Re-declaring them per side is
// what previously let the two disagree until a turn failed at runtime.
export const AGENT_REQUEST_BODY_LIMIT_BYTES = REQUEST_BODY_LIMIT_BYTES;
const AGENT_MAX_HISTORY_MESSAGES = MAX_HISTORY_MESSAGES;
export const AGENT_MAX_FIELD_BYTES = MAX_FIELD_BYTES;
const AGENT_MAX_HISTORY_SOURCES = MAX_HISTORY_SOURCES;
const AGENT_MAX_SOURCE_FIELD_BYTES = MAX_SOURCE_FIELD_BYTES;
const AGENT_MAX_CONTENT_PARTS = MAX_CONTENT_PARTS;
const AGENT_MAX_IMAGES = MAX_IMAGES;
const AGENT_MAX_IMAGE_BYTES = MAX_IMAGE_BYTES;
export const AGENT_MAX_TOTAL_IMAGE_BYTES = MAX_TOTAL_IMAGE_BYTES;

/**
 * Agent-only JSON parser mounted before the general parser. The Agent route
 * owns a larger bounded body for image content, while its error shape must stay
 * stable instead of falling through to Express's default HTML 413 response.
 */
export const agentChatBodyParser = [
  express.json({ limit: AGENT_REQUEST_BODY_LIMIT_BYTES, strict: true }),
  (err: unknown, _req: ExpressRequest, res: ExpressResponse, next: NextFunction): void => {
    const type = (err as { type?: string } | null)?.type;
    if (type === 'entity.too.large') {
      sendAgentError(res, 413, 'agent_context_too_large', `Request body exceeds ${AGENT_REQUEST_BODY_LIMIT_BYTES} bytes`);
      return;
    }
    if (type === 'entity.parse.failed') {
      sendAgentError(res, 400, 'agent_invalid_request', 'Request body must be valid JSON');
      return;
    }
    next(err);
  },
];

const AGENT_DEFAULT_REQUEST_TIMEOUT_MS = 180_000;
const AGENT_MIN_REQUEST_TIMEOUT_MS = 30_000;
const AGENT_MAX_REQUEST_TIMEOUT_MS = 600_000;
const AGENT_HEALTH_TTL_MS = 3_000;
/** Hub mirrors the bridge: the internal bearer secret must be at least this many UTF-8 bytes. */
export const PI_AGENT_INTERNAL_TOKEN_MIN_BYTES = 32;
const PI_AGENT_BASE_URL = 'http://pi-agent:4317';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
export interface AgentConfig {
  baseUrl: string;
  internalToken: string;
  requestTimeoutMs: number;
  maxConcurrentTurns: number;
  maxQueue: number;
}

export function loadAgentConfig(env: NodeJS.ProcessEnv = process.env): AgentConfig {
  return {
    baseUrl: PI_AGENT_BASE_URL,
    internalToken: (env.PI_AGENT_INTERNAL_TOKEN ?? '').trim(),
    requestTimeoutMs: AGENT_DEFAULT_REQUEST_TIMEOUT_MS,
    maxConcurrentTurns: 4,
    maxQueue: 16,
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Static capability check; runtime readiness is proved separately by /health. */
export function agentConfigValid(config: AgentConfig): boolean {
  return (
    isHttpUrl(config.baseUrl) &&
    Buffer.byteLength(config.internalToken, 'utf8') >= PI_AGENT_INTERNAL_TOKEN_MIN_BYTES
  );
}

// ---------------------------------------------------------------------------
// Capability registry (spec 22 "Capability discovery")
// ---------------------------------------------------------------------------
export interface AgentCapabilityProfile {
  family: string;
  match: (model: unknown) => boolean;
}

function modelText(model: unknown): string {
  const id = (model as any)?.id;
  const root = (model as any)?.root;
  return `${typeof id === 'string' ? id : ''} ${typeof root === 'string' ? root : ''}`.toLowerCase();
}

/**
 * Known families retain their more descriptive labels for diagnostics. The
 * generic fallback below is intentional: Agent mode is a runtime capability,
 * not a hard-coded model-family allowlist. Every catalog model that exposes a
 * supported native tool-call route is allowed to reach the bridge.
 */
export const AGENT_CAPABILITY_REGISTRY: readonly AgentCapabilityProfile[] = [
  { family: 'qwen3.8', match: (model) => /qwen3[.]8(?:[.\-_/]|\b)/.test(modelText(model)) },
  { family: 'deepseek-v4', match: (model) => /deepseek(?:[.\-_/]|\b)/.test(modelText(model)) && /v?4[.]|4[-_]/i.test(modelText(model)) },
];

const GENERIC_AGENT_CAPABILITY: AgentCapabilityProfile = {
  family: 'catalog-model',
  match: (model) => modelText(model).trim().length > 0,
};

export function agentCapabilityForModel(model: unknown): AgentCapabilityProfile | null {
  return AGENT_CAPABILITY_REGISTRY.find((profile) => profile.match(model))
    ?? (GENERIC_AGENT_CAPABILITY.match(model) ? GENERIC_AGENT_CAPABILITY : null);
}

// ---------------------------------------------------------------------------
// Lightweight bridge readiness (cached briefly; never inference or search)
// ---------------------------------------------------------------------------
let healthCache: { ok: boolean; at: number } | null = null;

async function agentReady(now: number = Date.now()): Promise<boolean> {
  const config = loadAgentConfig();
  if (!agentConfigValid(config)) return false;
  if (healthCache && now - healthCache.at < AGENT_HEALTH_TTL_MS) return healthCache.ok;
  let ok = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    if (typeof timer.unref === 'function') timer.unref();
    const health = await fetch(`${config.baseUrl}/health`, { signal: controller.signal });
    if (health.ok) {
      const body: any = await health.json().catch(() => ({}));
      ok = body?.ok === true && body?.ready === true;
    }
  } catch {
    ok = false;
  }
  healthCache = { ok, at: now };
  return ok;
}

function resetAgentHealthCache(): void {
  healthCache = null;
}

// ---------------------------------------------------------------------------
// Endpoint resolution
// ---------------------------------------------------------------------------
function resolveAgentHubBaseUrl(): string {
  return 'http://ai-proxy-hub:4000';
}

export interface ResolvedAgentEndpoint {
  baseUrl: string;
  apiKey: string;
  endpointId: string;
}

/**
 * Whether a resolved self-host endpoint goes back through the Hub's own
 * `/api/self-host/v1` relay (paired devices) instead of a direct address.
 * The relay always authenticates the bearer the bridge receives, unlike a
 * direct device endpoint that carries its own data token.
 */
export function isHubSelfHostRelayEndpoint(endpoint: ResolvedAgentEndpoint): boolean {
  return endpoint.baseUrl === `${resolveAgentHubBaseUrl()}/api/self-host/v1`;
}

export function resolveEndpointForModel(model: ProviderModel, relayApiKey = '', apiEndpoint: ModelEndpointPath = '/chat/completions'): ResolvedAgentEndpoint | null {
  // Hosted providers are reached through the Hub's own provider routes. The
  // bridge supplies the caller's bearer key for normal API-key auth; in
  // trusted-LAN mode the empty credential is intentional because the Hub
  // route itself is auth-free.
  if (model.provider !== 'self-host') {
    if (!getActiveProviders().includes(model.provider)) return null;
    return {
      baseUrl: `${resolveAgentHubBaseUrl()}/api/${model.provider}/v1`,
      apiKey: relayApiKey,
      endpointId: `hub-${model.provider}`,
    };
  }

  const meta = model[PROVIDER_ROUTE_METADATA] as ProviderRouteMetadata | undefined;
  if (meta?.endpointId) {
    const targets = meta.alternatives ?? [meta];
    const records = listSelfHostEndpointRecords();
    for (const target of targets) {
      if (target.supportedEndpoints && !target.supportedEndpoints.includes(apiEndpoint)) continue;
      const endpoint = records.find(record => record.id === target.endpointId && record.enabled);
      if (endpoint?.pairedTailnetOrigin) {
        // The workspace is outside the Hub link's network namespace. Relay
        // through the Hub so it never receives a device bearer or direct IP.
        return { baseUrl: `${resolveAgentHubBaseUrl()}/api/self-host/v1`, apiKey: relayApiKey, endpointId: endpoint.id };
      }
      if (endpoint) return { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, endpointId: endpoint.id };
    }
    return null;
  }
  // Models loaded through the legacy environment endpoint carry no route
  // metadata; resolve against the enabled legacy record.
  const legacy = listSelfHostEndpointRecords().find((endpoint) => endpoint.legacy && endpoint.enabled);
  if (legacy) return { baseUrl: legacy.baseUrl, apiKey: legacy.apiKey, endpointId: legacy.id };
  return null;
}

// ---------------------------------------------------------------------------
// GET /api/agent/models
// ---------------------------------------------------------------------------
interface AgentModelsEntry {
  provider: Provider;
  id: string;
  web_search: true;
}

interface AgentModelsResponse {
  object: 'list';
  default_mode_enabled: boolean;
  data: AgentModelsEntry[];
}

async function listAgentCapableModels(apiKey: ApiKey): Promise<AgentModelsResponse> {
  const config = loadAgentConfig();
  if (!agentConfigValid(config) || !(await agentReady())) {
    return { object: 'list', default_mode_enabled: false, data: [] };
  }
  const catalog = await getAggregateModelCatalog(apiKey);
  const seen = new Set<string>();
  const data: AgentModelsEntry[] = [];
  for (const model of catalog.data) {
    if (!agentCapabilityForModel(model)) continue;
    if (!model.supported_endpoints.some(endpoint => resolveEndpointForModel(model, '', endpoint.path))) continue;
    const key = `${model.provider}:${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    data.push({ provider: model.provider, id: model.id, web_search: true });
  }
  return {
    object: 'list',
    // Agent mode is the default whenever the bridge is healthy and at least
    // one catalog model exposes a callable native tool-call route. The
    // capability result, rather than a rollout flag, is the source of truth.
    default_mode_enabled: data.length > 0,
    data,
  };
}

export function agentModelsHandler(req: ExpressRequest, res: ExpressResponse): void {
  void listAgentCapableModels(req.apiKey!)
    .then((body) => res.json(body))
    .catch((error) => {
      emitLogEvent({
        level: 'error',
        event: 'agent.models.failed',
        message: 'Agent model discovery failed',
        requestId: req.requestId,
        details: { errorClass: error instanceof Error ? error.name : String(error) },
      });
      if (!res.headersSent) sendAgentError(res, 502, 'agent_runtime_unavailable', 'Agent model discovery failed');
    });
}

// ---------------------------------------------------------------------------
// Request validation (mirrors bridge limits; spec 22 "Request")
// ---------------------------------------------------------------------------
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const KNOWN_REQUEST_KEYS = new Set(['api_endpoint', 'conversation_id', 'turn_id', 'provider', 'model', 'checkpoint', 'history', 'input', 'reasoning_effort', 'system']);
const KNOWN_MESSAGE_KEYS = new Set(['role', 'content', 'sources']);
const KNOWN_CONTENT_PART_KEYS = new Set(['type', 'text', 'mediaType', 'data']);
const KNOWN_SOURCE_KEYS = new Set(['id', 'title', 'url']);
const KNOWN_CHECKPOINT_KEYS = new Set(['version', 'summary', 'covered_history_messages']);
const IMAGE_MEDIA_TYPES = new Set<string>(CONTRACT_IMAGE_MEDIA_TYPES);

export interface AgentHistorySource {
  id: string;
  title: string;
  url: string;
}

export interface AgentTextPart {
  type: 'text';
  text: string;
}

export interface AgentImagePart {
  type: 'image';
  mediaType: AgentImageMediaType;
  data: string;
}

export type AgentUserContent = string | Array<AgentTextPart | AgentImagePart>;

export type AgentHistoryMessage =
  | { role: 'user'; content: AgentUserContent }
  | { role: 'assistant'; content: string; sources?: AgentHistorySource[] };

export interface AgentContextCheckpoint {
  version: 1;
  summary: string;
  covered_history_messages: number;
}

export interface AgentChatRequest {
  conversation_id: string;
  turn_id: string;
  provider: Provider;
  model: string;
  checkpoint?: AgentContextCheckpoint;
  history: AgentHistoryMessage[];
  input: AgentUserContent;
  reasoning_effort?: string;
  api_endpoint?: ModelEndpointPath;
  /** Optional browser-supplied system prompt, prepended to the agent prompt server-side. */
  system?: string;
}

export interface AgentBridgeRequestBody extends AgentChatRequest {
  endpoint: { baseUrl: string; apiKey: string; apiEndpoint?: ModelEndpointPath; supportsImages: boolean;
    reasoningOffMode?: 'none' | 'deepseek' | 'omit' | 'anthropic-disabled' | 'anthropic-between-tools';
    contextWindow?: number; maxTokens?: number };
}

export type AgentValidationResult =
  | { ok: true; request: AgentChatRequest }
  | { ok: false; status: number; code: AgentErrorCode; message: string };

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string') return null;
  if (byteLength(value) > maxBytes) return null;
  return value;
}

function invalid(message: string): AgentValidationResult {
  return { ok: false, status: 400, code: 'agent_invalid_request', message };
}

interface ImageBudget {
  count: number;
  decodedBytes: number;
}

function validateUserContent(
  value: unknown,
  budget: ImageBudget,
  context: string,
  requireTextFirst = false,
): { ok: true; content: AgentUserContent } | { ok: false; message: string } {
  if (typeof value === 'string') {
    if (value.trim().length === 0) {
      return { ok: false, message: `${context} must contain non-whitespace text` };
    }
    if (byteLength(value) > AGENT_MAX_FIELD_BYTES) {
      return { ok: false, message: `${context} text exceeds ${AGENT_MAX_FIELD_BYTES} bytes` };
    }
    return { ok: true, content: value };
  }
  if (!Array.isArray(value)) return { ok: false, message: `${context} must be a string or content-part list` };
  if (value.length === 0) return { ok: false, message: `${context} must not be empty` };
  if (value.length > AGENT_MAX_CONTENT_PARTS) {
    return { ok: false, message: `${context} exceeds ${AGENT_MAX_CONTENT_PARTS} parts` };
  }

  const parts: Array<AgentTextPart | AgentImagePart> = [];
  let hasImage = false;
  let sawImage = false;
  let textAfterImage = false;
  let textBytes = 0;
  for (const raw of value) {
    if (!isRecord(raw)) return { ok: false, message: `${context} part must be an object` };
    for (const key of Object.keys(raw)) {
      if (!KNOWN_CONTENT_PART_KEYS.has(key)) {
        return { ok: false, message: `${context} part has unknown field: ${key}` };
      }
    }
    if (raw.type === 'text') {
      if (typeof raw.text !== 'string' || raw.text.trim().length === 0) {
        return { ok: false, message: `${context} text part must contain non-whitespace text` };
      }
      if (byteLength(raw.text) > AGENT_MAX_FIELD_BYTES) {
        return { ok: false, message: `${context} text part exceeds ${AGENT_MAX_FIELD_BYTES} bytes` };
      }
      textBytes += byteLength(raw.text);
      if (textBytes > AGENT_MAX_FIELD_BYTES) {
        return { ok: false, message: `${context} text exceeds ${AGENT_MAX_FIELD_BYTES} bytes` };
      }
      if (sawImage) textAfterImage = true;
      for (const key of Object.keys(raw)) {
        if (key !== 'type' && key !== 'text') {
          return { ok: false, message: `${context} text part has unknown field: ${key}` };
        }
      }
      parts.push({ type: 'text', text: raw.text });
      continue;
    }
    if (raw.type !== 'image') {
      return { ok: false, message: `${context} part type must be text or image` };
    }
    if (typeof raw.mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(raw.mediaType)) {
      return { ok: false, message: `${context} image mediaType must be image/png, image/jpeg, or image/webp` };
    }
    if (typeof raw.data !== 'string' || raw.data.length === 0) {
      return { ok: false, message: `${context} image data must be a non-empty base64 string` };
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'type' && key !== 'mediaType' && key !== 'data') {
        return { ok: false, message: `${context} image part has unknown field: ${key}` };
      }
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw.data) || raw.data.length % 4 !== 0) {
      return { ok: false, message: `${context} image data must be valid base64` };
    }
    const decodedBytes = Buffer.from(raw.data, 'base64').byteLength;
    if (decodedBytes === 0 || decodedBytes > AGENT_MAX_IMAGE_BYTES) {
      return { ok: false, message: `${context} image exceeds ${AGENT_MAX_IMAGE_BYTES} decoded bytes or is empty` };
    }
    budget.count += 1;
    budget.decodedBytes += decodedBytes;
    if (budget.count > AGENT_MAX_IMAGES) {
      return { ok: false, message: `Request exceeds ${AGENT_MAX_IMAGES} images` };
    }
    if (budget.decodedBytes > AGENT_MAX_TOTAL_IMAGE_BYTES) {
      return { ok: false, message: `Request images exceed ${AGENT_MAX_TOTAL_IMAGE_BYTES} decoded bytes` };
    }
    parts.push({ type: 'image', mediaType: raw.mediaType as AgentImagePart['mediaType'], data: raw.data });
    sawImage = true;
    hasImage = true;
  }
  if (requireTextFirst && textAfterImage) {
    return { ok: false, message: `${context} must put all text parts before image parts` };
  }
  if (!hasImage && textBytes === 0) return { ok: false, message: `${context} must contain text or an image` };
  return { ok: true, content: parts };
}

function userContentHasImages(content: AgentUserContent): boolean {
  return Array.isArray(content) && content.some((part) => part.type === 'image');
}

function validateSource(value: unknown): string | null {
  if (!isRecord(value)) return 'source must be an object';
  for (const key of Object.keys(value)) {
    if (!KNOWN_SOURCE_KEYS.has(key)) return `Unknown source field: ${key}`;
  }
  const url = value.url;
  if (typeof url !== 'string') return 'Source url must be a string';
  const id = asString(value.id, AGENT_MAX_SOURCE_FIELD_BYTES);
  const title = asString(value.title, AGENT_MAX_SOURCE_FIELD_BYTES);
  if (id === null || title === null) return 'Source field exceeds its byte limit';
  if (id.length > 128) return 'Source id is too long';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Source url must be a valid URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'Source url must use http or https';
  if (parsed.username || parsed.password) return 'Source url must not contain credentials';
  return null;
}

function validateCheckpoint(value: unknown): AgentContextCheckpoint | null {
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) {
    if (!KNOWN_CHECKPOINT_KEYS.has(key)) return null;
  }
  if (value.version !== 1) return null;
  const summary = asString(value.summary, AGENT_MAX_FIELD_BYTES);
  if (summary === null) return null;
  const covered = value.covered_history_messages;
  if (typeof covered !== 'number' || !Number.isInteger(covered) || covered < 0 || covered % 2 !== 0) return null;
  return { version: 1, summary, covered_history_messages: covered };
}

function validateHistory(
  value: unknown,
  imageBudget: ImageBudget,
): { ok: true; messages: AgentHistoryMessage[] } | { ok: false; message: string } {
  if (!Array.isArray(value)) return { ok: false, message: 'history must be a list' };
  if (value.length > AGENT_MAX_HISTORY_MESSAGES) return { ok: false, message: `history exceeds ${AGENT_MAX_HISTORY_MESSAGES} messages` };
  const messages: AgentHistoryMessage[] = [];
  let previous: 'user' | 'assistant' | null = null;
  for (const entry of value) {
    if (!isRecord(entry)) return { ok: false, message: 'history message must be an object' };
    for (const key of Object.keys(entry)) {
      if (!KNOWN_MESSAGE_KEYS.has(key)) return { ok: false, message: `Unknown history message field: ${key}` };
    }
    const role = entry.role;
    if (role !== 'user' && role !== 'assistant') return { ok: false, message: 'History message role must be user or assistant' };
    if (previous === role) return { ok: false, message: 'history must strictly alternate user and assistant roles' };
    let content: AgentUserContent;
    if (role === 'assistant') {
      const assistantContent = asString(entry.content, AGENT_MAX_FIELD_BYTES);
      if (assistantContent === null) {
        return { ok: false, message: 'assistant history content must be a bounded text string' };
      }
      content = assistantContent;
    } else {
      const userContent = validateUserContent(entry.content, imageBudget, 'history message content');
      if (!userContent.ok) return userContent;
      content = userContent.content;
    }
    let sources: AgentHistorySource[] | undefined;
    if (role === 'assistant' && entry.sources !== undefined) {
      if (!Array.isArray(entry.sources)) return { ok: false, message: 'assistant sources must be a list' };
      if (entry.sources.length > AGENT_MAX_HISTORY_SOURCES) return { ok: false, message: 'assistant message exceeds the source limit' };
      const parsedSources: AgentHistorySource[] = [];
      for (const source of entry.sources) {
        const sourceError = validateSource(source);
        if (sourceError) return { ok: false, message: sourceError };
        const item = source as Record<string, unknown>;
        parsedSources.push({ id: item.id as string, title: item.title as string, url: item.url as string });
      }
      sources = parsedSources;
    } else if (entry.sources !== undefined) {
      return { ok: false, message: 'user history messages cannot carry sources' };
    }
    if (role === 'user') messages.push({ role: 'user', content: content as AgentUserContent });
    else messages.push({ role: 'assistant', content: content as string, ...(sources ? { sources } : {}) });
    previous = role;
  }
  if (messages.length > 0 && previous !== 'assistant') {
    return { ok: false, message: 'history must end with an assistant message when non-empty' };
  }
  return { ok: true, messages };
}

export function validateAgentChatRequest(body: unknown): AgentValidationResult {
  if (!isRecord(body)) return invalid('request body must be an object');
  for (const key of Object.keys(body)) {
    if (!KNOWN_REQUEST_KEYS.has(key)) return invalid(`Unknown request field: ${key}`);
  }
  const conversationId = body.conversation_id;
  const turnId = body.turn_id;
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) return invalid('conversation_id must be a UUID');
  if (typeof turnId !== 'string' || !UUID_RE.test(turnId)) return invalid('turn_id must be a UUID');
  const activeProviders = getActiveProviders();
  if (typeof body.provider !== 'string' || !activeProviders.includes(body.provider as Provider)) {
    return invalid(`provider must be one of ${activeProviders.map((provider) => `"${provider}"`).join(', ')}`);
  }
  const model = asString(body.model, AGENT_MAX_FIELD_BYTES);
  if (model === null || model.trim().length === 0) return invalid('model must be a non-empty string');
  const imageBudget: ImageBudget = { count: 0, decodedBytes: 0 };
  let checkpoint: AgentContextCheckpoint | undefined;
  if (body.checkpoint !== undefined) {
    const parsedCheckpoint = validateCheckpoint(body.checkpoint);
    if (!parsedCheckpoint) return invalid('checkpoint is invalid');
    if (body.history === undefined || !Array.isArray(body.history) || body.history.length === 0) {
      return invalid('a checkpoint requires a non-empty history tail');
    }
    checkpoint = parsedCheckpoint;
  }
  const historyResult = validateHistory(body.history ?? [], imageBudget);
  if (!historyResult.ok) return invalid(historyResult.message);
  // Pi's AgentSession.prompt(text, { images }) emits text first and appends
  // images. Enforce that exact shape instead of accepting an interleaved list
  // whose order the bridge would silently change. Historical user content still
  // preserves its full ordered text/image parts through seeded Pi messages.
  const inputResult = validateUserContent(body.input, imageBudget, 'input', true);
  if (!inputResult.ok) return invalid(inputResult.message);
  const input = inputResult.content;
  let reasoningEffort: string | undefined;
  if (body.reasoning_effort !== undefined) {
    if (typeof body.reasoning_effort !== 'string' || !body.reasoning_effort.trim() || byteLength(body.reasoning_effort) > AGENT_MAX_FIELD_BYTES) {
      return invalid('reasoning_effort is invalid');
    }
    reasoningEffort = body.reasoning_effort;
  }
  const apiEndpoint = body.api_endpoint;
  if (apiEndpoint !== undefined && !API_ENDPOINTS.includes(apiEndpoint as AgentApiEndpoint)) {
    return invalid('api_endpoint must name a supported native inference API');
  }
  let system: string | undefined;
  if (body.system !== undefined) {
    if (typeof body.system !== 'string') return invalid('system must be a string');
    const trimmed = body.system.trim();
    if (trimmed.length === 0) {
      system = undefined;
    } else if (byteLength(trimmed) > AGENT_MAX_FIELD_BYTES) {
      return invalid('system exceeds the field byte limit');
    } else {
      system = trimmed;
    }
  }
  return {
    ok: true,
    request: {
      conversation_id: conversationId,
      turn_id: turnId,
      provider: body.provider as Provider,
      model: model.trim(),
      ...(checkpoint ? { checkpoint } : {}),
      history: historyResult.messages,
      input,
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(apiEndpoint ? { api_endpoint: apiEndpoint as ModelEndpointPath } : {}),
      ...(system ? { system } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/agent/chat handler
// ---------------------------------------------------------------------------
function sendAgentError(res: ExpressResponse, status: number, code: AgentErrorCode, message: string): void {
  if (res.headersSent || res.destroyed) return;
  res.status(status).json({ error: { code, message } });
}

interface TurnReport {
  requestId: string;
  conversationId: string;
  turnId: string;
  apiEndpoint?: ModelEndpointPath;
  startedAt: number;
  apiKeyId: string;
  provider: Provider;
  model: string;
  reasoningEffort?: string;
}

/** The authenticated bearer is relayed only to a Hub-owned provider route. */
function requestCredential(req: ExpressRequest): string {
  const authorization = req.headers.authorization;
  if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
    return authorization.slice('Bearer '.length);
  }
  const xApiKey = req.headers['x-api-key'];
  return typeof xApiKey === 'string' ? xApiKey : '';
}

async function resolveAgentTurn(
  apiKey: ApiKey,
  request: AgentChatRequest,
  relayApiKey = '',
): Promise<
  | { ok: true; bridge: AgentBridgeRequestBody; model: ProviderModel }
  | { ok: false; status: number; code: AgentErrorCode; message: string }
> {
  if (!apiKeyCanUseProvider(apiKey, request.provider)) {
    return { ok: false, status: 403, code: 'provider_disabled', message: 'Provider permission denied' };
  }
  const catalog = await getAggregateModelCatalog(apiKey);
  const model = catalog.data.find((entry) => entry.id === request.model && entry.provider === request.provider);
  if (!model) {
    return { ok: false, status: 400, code: 'agent_model_not_supported', message: 'Model is not eligible for this agent' };
  }
  if (!agentCapabilityForModel(model)) {
    return { ok: false, status: 400, code: 'agent_model_not_supported', message: 'Model is not eligible for this agent' };
  }
  const apiEndpoint = request.api_endpoint ?? '/chat/completions';
  if (!model.supported_endpoints.some((endpoint) => endpoint.path === apiEndpoint)) {
    return { ok: false, status: 400, code: 'agent_model_not_supported', message: 'Model does not support the tool-call path' };
  }
  const requestHasImages = userContentHasImages(request.input)
    || request.history.some((message) => message.role === 'user' && userContentHasImages(message.content));
  const supportsImages = modelSupportsImagesForEndpoint(model, apiEndpoint);
  if (requestHasImages && !supportsImages) {
    return {
      ok: false,
      status: 400,
      code: 'agent_model_not_supported',
      message: 'Model does not support image input on the selected API',
    };
  }
  const endpoint = resolveEndpointForModel(model, relayApiKey, apiEndpoint);
  if (!endpoint) {
    return { ok: false, status: 400, code: 'agent_model_not_supported', message: 'Model endpoint is not enabled' };
  }
  const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const positive = (...values: unknown[]): number | undefined => values.find((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);
  const limits = record(record(model.capabilities).limits);
  // One rule for every surface, shared with the harness model listing: off is
  // declaration-driven and each caller sends its API's standard off field
  // (spec 60 "Standard Request Contract").
  const reasoningOffMode = modelThinkingOffMode(model, apiEndpoint, request.provider);
  if (request.reasoning_effort === 'off' && !reasoningOffMode) {
    return { ok: false, status: 400, code: 'agent_model_not_supported', message: 'Model does not support disabling thinking on the selected API' };
  }
  const contextWindow = positive(model.max_model_len, model.context_window, model.context_length, model.max_context_window, limits.max_context_window_tokens, record(model.limits).context);
  const maxTokens = positive(limits.max_output_tokens, record(model.limits).output);
  const bridge: AgentBridgeRequestBody = {
    ...request,
    endpoint: { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, apiEndpoint, supportsImages, reasoningOffMode,
      ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) },
  };
  return { ok: true, bridge, model };
}

function principalIdFor(apiKeyId: string): string {
  return crypto.createHash('sha256').update(apiKeyId).digest('hex').slice(0, 24);
}

/** Split a UTF-8 SSE byte stream into complete lines (CR/LF tolerant). */
class LineBuffer {
  private buffer = '';

  push(text: string): string[] {
    this.buffer += text;
    const lines: string[] = [];
    let index: number;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      lines.push(line.replace(/\r$/, ''));
    }
    return lines;
  }

  flush(): string[] {
    const rest = this.buffer;
    this.buffer = '';
    return rest.length > 0 ? [rest] : [];
  }
}

interface AgentUsageAggregate {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  modelCalls: number | null;
  searchCalls: number | null;
}

function statusForAgentCode(code: AgentErrorCode): number {
  if (code === 'agent_timeout') return 504;
  return 502;
}

async function relayAgentSse(
  req: ExpressRequest,
  res: ExpressResponse,
  upstream: Awaited<ReturnType<typeof fetch>>,
  report: TurnReport,
): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const parser = new LineBuffer();
  // Stateful UTF-8 decoding across chunk boundaries: a multi-byte character
  // (CJK text, emoji) split between two upstream chunks must not become
  // replacement characters in the relayed stream (review P1).
  const utf8 = new StringDecoder('utf8');
  let succeeded = false;
  let terminalCode: AgentErrorCode | null = null;
  let usage: AgentUsageAggregate = {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    modelCalls: null,
    searchCalls: null,
  };

  const writeChunk = (line: string): void => {
    if (res.destroyed || res.writableEnded) return;
    try {
      res.write(`${line}\n`);
    } catch {
      // Client went away mid-stream; the close handler cancels the bridge.
    }
  };

  const onAbort = (): void => {
    void upstream.body?.cancel().catch(() => {});
  };
  req.on('close', onAbort);
  res.on('close', onAbort);

  const consume = (line: string): void => {
    writeChunk(line);
    if (!line.startsWith('data: ')) return;
    let payload: any;
    try {
      payload = JSON.parse(line.slice(6));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;
    switch (payload.type) {
      case 'usage':
        usage = {
          inputTokens: typeof payload.input_tokens === 'number' ? payload.input_tokens : null,
          outputTokens: typeof payload.output_tokens === 'number' ? payload.output_tokens : null,
          cacheReadTokens: typeof payload.cache_read_tokens === 'number' ? payload.cache_read_tokens : null,
          cacheWriteTokens: typeof payload.cache_write_tokens === 'number' ? payload.cache_write_tokens : null,
          modelCalls: typeof payload.model_calls === 'number' ? payload.model_calls : null,
          searchCalls: typeof payload.search_calls === 'number' ? payload.search_calls : null,
        };
        break;
      case 'response.completed':
        succeeded = true;
        terminalCode = null;
        break;
      case 'response.failed':
        succeeded = false;
        terminalCode = isAgentErrorCode(payload.code) ? payload.code : 'agent_runtime_unavailable';
        break;
      default:
        break;
    }
  };

  let streamError: unknown;
  try {
    if (!upstream.body) throw new Error('upstream response body missing');
    for await (const chunk of upstream.body as AsyncIterable<Uint8Array>) {
      const text = typeof chunk === 'string' ? chunk : utf8.write(Buffer.from(chunk));
      for (const line of parser.push(text)) consume(line);
    }
  } catch (error) {
    streamError = error;
    emitLogEvent({
      level: 'warn',
      event: 'agent.chat.stream_interrupted',
      message: 'Agent turn stream interrupted',
      requestId: report.requestId,
      details: { errorClass: error instanceof Error ? error.name : String(error) },
    });
  }
  // Drain any bytes the decoder buffered plus a final partial line.
  const trailing = utf8.end();
  if (trailing.length > 0) for (const line of parser.push(trailing)) consume(line);
  for (const line of parser.flush()) consume(line);

  // The client must always observe exactly one terminal event. An upstream
  // stream that ends (cleanly EOF or interrupted) without relaying one gets a
  // synthesized terminal failure here. `res.destroyed`/`res.writableEnded`
  // are the reliable client-gone signals; checking `req.destroyed` misfires
  // on the error path and would swallow the terminal (review P2).
  if (!res.destroyed && !res.writableEnded && !succeeded && terminalCode === null) {
    const timedOut = streamError instanceof Error && streamError.name === 'TimeoutError';
    terminalCode = timedOut ? 'agent_timeout' : 'agent_runtime_unavailable';
    writeChunk(`event: agent\ndata: ${JSON.stringify({
      type: 'response.failed',
      code: terminalCode,
      retryable: true,
      message: timedOut ? 'Agent turn exceeded its total deadline' : 'Agent stream interrupted',
    })}\n\n`);
  }
  {
    req.removeListener('close', onAbort);
    res.removeListener('close', onAbort);
    if (!res.destroyed && !res.writableEnded) res.end();

    const status = succeeded ? 200 : statusForAgentCode(terminalCode ?? 'agent_runtime_unavailable');
    emitLogEvent({
      level: succeeded ? 'info' : 'warn',
      event: succeeded ? 'agent.chat.completed' : 'agent.chat.failed',
      message: succeeded ? 'Agent turn completed' : 'Agent turn failed',
      requestId: report.requestId,
      details: {
        provider: report.provider,
        model: report.model,
        status,
        errorCode: succeeded ? null : terminalCode,
        elapsedMs: Date.now() - report.startedAt,
        modelCalls: usage.modelCalls,
        searchCalls: usage.searchCalls,
        conversation_id: report.conversationId,
        turn_id: report.turnId,
        api_endpoint: report.apiEndpoint,
      },
    });
    logRequest({
      requestId: report.requestId,
      timestamp: report.startedAt,
      apiKeyId: report.apiKeyId,
      provider: report.provider,
      publicPath: '/api/agent/chat',
      upstreamPath: '/turn',
      model: report.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningEffort: report.reasoningEffort,
      status,
      error: succeeded ? null : (terminalCode ?? 'agent_runtime_unavailable'),
      durationMs: Date.now() - report.startedAt,
      stream: true,
      metadata: {
        agent: true,
        conversation_id: report.conversationId,
        turn_id: report.turnId,
        api_endpoint: report.apiEndpoint,
        model_calls: usage.modelCalls,
        search_calls: usage.searchCalls,
      },
    });
  }
}

export async function handleAgentChat(req: ExpressRequest, res: ExpressResponse): Promise<void> {
  const startedAt = Date.now();
  const requestId = req.requestId ?? crypto.randomUUID();
  const apiKey = req.apiKey!;
  try {
    const config = loadAgentConfig();
    if (!agentConfigValid(config) || !(await agentReady())) {
      sendAgentError(res, 502, 'agent_runtime_unavailable', 'Agent runtime is not available');
      emitLogEvent({
        level: 'warn',
        event: 'agent.chat.unavailable',
        message: 'Agent turn rejected because the runtime is unavailable',
        requestId,
      });
      return;
    }
    const validated = validateAgentChatRequest(req.body);
    if (!validated.ok) {
      sendAgentError(res, validated.status, validated.code, validated.message);
      return;
    }
    const request = validated.request;

    const resolution = await resolveAgentTurn(apiKey, request, requestCredential(req));
    if (!resolution.ok) {
      sendAgentError(res, resolution.status, resolution.code, resolution.message);
      return;
    }

    // Internal bridge request: resolved endpoint, principal hash, request id.
    const upstream = await fetch(`${config.baseUrl}/turn`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.internalToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'x-principal-id': principalIdFor(apiKey.id),
        'x-request-id': requestId,
      },
      body: JSON.stringify(resolution.bridge),
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    });

    // Pre-stream failures (including bridge-owned 409/429 validation) are
    // forwarded verbatim with stable public codes.
    if (upstream.status !== 200) {
      let body: unknown = { error: { code: 'agent_runtime_unavailable', message: 'Agent turn failed' } };
      try {
        const parsed: any = await upstream.json();
        if (parsed && typeof parsed === 'object' && parsed.error) body = parsed;
      } catch {
        // Fall back to the stable unavailable error.
      }
      sendAgentError(
        res,
        upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502,
        (body as any).error?.code ?? 'agent_runtime_unavailable',
        (body as any).error?.message ?? 'Agent turn failed',
      );
      emitLogEvent({
        level: 'warn',
        event: 'agent.chat.bridge_rejected',
        message: 'Agent bridge rejected turn before streaming',
        requestId,
        details: { status: upstream.status, errorCode: (body as any).error?.code ?? null },
      });
      return;
    }

    await relayAgentSse(req, res, upstream, {
      requestId,
      conversationId: request.conversation_id,
      turnId: request.turn_id,
      apiEndpoint: resolution.bridge.endpoint.apiEndpoint,
      startedAt,
      apiKeyId: apiKey.id,
      provider: request.provider,
      model: request.model,
      reasoningEffort: request.reasoning_effort,
    });
  } catch (error) {
    emitLogEvent({
      level: 'error',
      event: 'agent.chat.unexpected',
      message: 'Agent chat handler failed unexpectedly',
      requestId,
      details: { errorClass: error instanceof Error ? error.name : String(error) },
    });
    if (!res.headersSent && !res.destroyed) {
      sendAgentError(res, 502, 'agent_runtime_unavailable', 'Agent turn failed unexpectedly');
    } else if (!res.destroyed && !res.writableEnded && res.headersSent) {
      try {
        res.write(`event: agent\ndata: ${JSON.stringify({
          type: 'response.failed',
          code: 'agent_runtime_unavailable',
          retryable: true,
          message: 'Agent turn failed unexpectedly',
        })}\n\n`);
      } catch {
        // Client already gone.
      }
    }
  }
}
