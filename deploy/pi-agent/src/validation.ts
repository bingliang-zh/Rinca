/**
 * Strict request validation for `POST /api/agent/chat` (spec 22 "Request").
 *
 * The browser can select only a public model row that the Hub already resolved;
 * it may supply a bounded user system prompt, but cannot supply an upstream
 * URL, API key, extension path, Pi option, developer prompt, or server resume
 * token. Unknown fields are rejected
 * rather than forwarded into Pi.
 */

import {
  AGENT_MAX_FIELD_BYTES,
  AGENT_MAX_HISTORY_MESSAGES,
  AGENT_MAX_HISTORY_SOURCES,
  AGENT_MAX_SOURCE_FIELD_BYTES,
  AGENT_MAX_CONTENT_PARTS,
  AGENT_MAX_IMAGES,
  AGENT_MAX_IMAGE_BYTES,
  AGENT_MAX_TOTAL_IMAGE_BYTES,
  AGENT_IMAGE_MEDIA_TYPES,
  AGENT_REASONING_OFF_MODES,
  type AgentProvider,
  type AgentBridgeRequest,
  type AgentChatRequest,
  type AgentImagePart,
  type AgentHistoryMessage,
  type AgentTextPart,
  type AgentUserContent,
} from './contract.js';

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const KNOWN_REQUEST_KEYS = new Set([
  'conversation_id',
  'turn_id',
  'provider',
  'model',
  'checkpoint',
  'history',
  'input',
  'reasoning_effort',
  'api_endpoint',
  'system',
]);
const KNOWN_MESSAGE_KEYS = new Set(['role', 'content', 'sources']);
const KNOWN_CONTENT_PART_KEYS = new Set(['type', 'text', 'mediaType', 'data']);
const KNOWN_SOURCE_KEYS = new Set(['id', 'title', 'url']);
const KNOWN_CHECKPOINT_KEYS = new Set(['version', 'summary', 'covered_history_messages']);
const KNOWN_BRIDGE_REQUEST_KEYS = new Set([...KNOWN_REQUEST_KEYS, 'endpoint']);
/** Allowed internal bridge endpoint descriptor keys. */
const KNOWN_ENDPOINT_KEYS = new Set([
  'baseUrl', 'apiKey', 'apiEndpoint', 'supportsImages', 'reasoningOffMode', 'contextWindow', 'maxTokens',
]);
const REASONING_OFF_MODES = new Set<string>(AGENT_REASONING_OFF_MODES);
const IMAGE_MEDIA_TYPES = new Set<string>(AGENT_IMAGE_MEDIA_TYPES);

export type ValidationResult = { ok: true } | { ok: false; reason: string };

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function asRecord(value: unknown, context: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: `${context} must be an object` };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

function requiredString(value: unknown, context: string, maxBytes = AGENT_MAX_FIELD_BYTES): { ok: true; value: string; bytes: number } | { ok: false; reason: string } {
  if (typeof value !== 'string') return { ok: false, reason: `${context} must be a string` };
  const bytes = byteLength(value);
  if (bytes > maxBytes) {
    return { ok: false, reason: `${context} exceeds ${maxBytes} bytes` };
  }
  return { ok: true, value, bytes };
}

interface ImageBudget {
  count: number;
  decodedBytes: number;
}

/**
 * Validate a user string or ordered text/image-part list. Decoded image bytes
 * share one request-wide budget so a caller cannot bypass the per-image cap by
 * splitting a large payload across many parts or history messages.
 */
function validateUserContent(
  value: unknown,
  budget: ImageBudget,
  context: string,
  requireTextFirst = false,
): { ok: true; content: AgentUserContent } | { ok: false; reason: string } {
  if (typeof value === 'string') {
    if (value.trim().length === 0) return { ok: false, reason: `${context} must contain non-whitespace text` };
    const bytes = byteLength(value);
    if (bytes > AGENT_MAX_FIELD_BYTES) return { ok: false, reason: `${context} exceeds ${AGENT_MAX_FIELD_BYTES} bytes` };
    return { ok: true, content: value };
  }
  if (!Array.isArray(value)) return { ok: false, reason: `${context} must be a string or content-part list` };
  if (value.length === 0) return { ok: false, reason: `${context} must not be empty` };
  if (value.length > AGENT_MAX_CONTENT_PARTS) {
    return { ok: false, reason: `${context} exceeds ${AGENT_MAX_CONTENT_PARTS} parts` };
  }

  const parts: Array<AgentTextPart | AgentImagePart> = [];
  let textBytes = 0;
  let sawImage = false;
  let textAfterImage = false;
  for (const raw of value) {
    const rec = asRecord(raw, `${context} part`);
    if (!rec.ok) return rec;
    for (const key of Object.keys(rec.value)) {
      if (!KNOWN_CONTENT_PART_KEYS.has(key)) return { ok: false, reason: `${context} part has unknown field: ${key}` };
    }
    if (rec.value.type === 'text') {
      for (const key of Object.keys(rec.value)) {
        if (key !== 'type' && key !== 'text') {
          return { ok: false, reason: `${context} text part has unknown field: ${key}` };
        }
      }
      if (typeof rec.value.text !== 'string' || rec.value.text.trim().length === 0) {
        return { ok: false, reason: `${context} text part must contain non-whitespace text` };
      }
      const bytes = byteLength(rec.value.text);
      textBytes += bytes;
      if (textBytes > AGENT_MAX_FIELD_BYTES) {
        return { ok: false, reason: `${context} text exceeds ${AGENT_MAX_FIELD_BYTES} bytes` };
      }
      if (sawImage) textAfterImage = true;
      parts.push({ type: 'text', text: rec.value.text });
      continue;
    }
    if (rec.value.type !== 'image') {
      return { ok: false, reason: `${context} part type must be text or image` };
    }
    for (const key of Object.keys(rec.value)) {
      if (key !== 'type' && key !== 'mediaType' && key !== 'data') {
        return { ok: false, reason: `${context} image part has unknown field: ${key}` };
      }
    }
    if (typeof rec.value.mediaType !== 'string' || !IMAGE_MEDIA_TYPES.has(rec.value.mediaType)) {
      return { ok: false, reason: `${context} image mediaType must be image/png, image/jpeg, or image/webp` };
    }
    if (typeof rec.value.data !== 'string' || rec.value.data.length === 0) {
      return { ok: false, reason: `${context} image data must be a non-empty base64 string` };
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(rec.value.data) || rec.value.data.length % 4 !== 0) {
      return { ok: false, reason: `${context} image data must be valid base64` };
    }
    const decodedBytes = Buffer.from(rec.value.data, 'base64').byteLength;
    if (decodedBytes === 0 || decodedBytes > AGENT_MAX_IMAGE_BYTES) {
      return { ok: false, reason: `${context} image exceeds ${AGENT_MAX_IMAGE_BYTES} decoded bytes or is empty` };
    }
    budget.count += 1;
    budget.decodedBytes += decodedBytes;
    if (budget.count > AGENT_MAX_IMAGES) return { ok: false, reason: `Request exceeds ${AGENT_MAX_IMAGES} images` };
    if (budget.decodedBytes > AGENT_MAX_TOTAL_IMAGE_BYTES) {
      return { ok: false, reason: `Request images exceed ${AGENT_MAX_TOTAL_IMAGE_BYTES} decoded bytes` };
    }
    parts.push({
      type: 'image',
      mediaType: rec.value.mediaType as AgentImagePart['mediaType'],
      data: rec.value.data,
    });
    sawImage = true;
  }
  if (requireTextFirst && textAfterImage) {
    return { ok: false, reason: `${context} must put all text parts before image parts` };
  }
  return { ok: true, content: parts };
}

function validateSource(value: unknown): ValidationResult {
  const rec = asRecord(value, 'source');
  if (!rec.ok) return rec;
  for (const key of Object.keys(rec.value)) {
    if (!KNOWN_SOURCE_KEYS.has(key)) return { ok: false, reason: `Unknown source field: ${key}` };
  }
  const url = rec.value.url;
  if (typeof url !== 'string') return { ok: false, reason: 'Source url must be a string' };
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { ok: false, reason: 'Source url must be a valid URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'Source url must use http or https' };
  }
  if (parsed.username || parsed.password) return { ok: false, reason: 'Source url must not contain credentials' };
  for (const key of ['id', 'title', 'url'] as const) {
    const field = requiredString(rec.value[key], `source.${key}`, AGENT_MAX_SOURCE_FIELD_BYTES);
    if (!field.ok) return field;
    if (key === 'id' && field.value.length > 128) return { ok: false, reason: 'Source id is too long' };
  }
  return { ok: true };
}

function validateHistoryMessage(value: unknown, imageBudget: ImageBudget): ValidationResult {
  const rec = asRecord(value, 'history message');
  if (!rec.ok) return rec;
  for (const key of Object.keys(rec.value)) {
    if (!KNOWN_MESSAGE_KEYS.has(key)) return { ok: false, reason: `Unknown history message field: ${key}` };
  }
  const role = rec.value.role;
  if (role !== 'user' && role !== 'assistant') {
    return { ok: false, reason: 'History message role must be user or assistant' };
  }
  if (role === 'assistant') {
    const content = requiredString(rec.value.content, 'history message content');
    if (!content.ok) return content;
  } else {
    const content = validateUserContent(rec.value.content, imageBudget, 'history message content');
    if (!content.ok) return content;
  }
  if (role === 'assistant' && rec.value.sources !== undefined) {
    if (!Array.isArray(rec.value.sources)) return { ok: false, reason: 'assistant sources must be a list' };
    if (rec.value.sources.length > AGENT_MAX_HISTORY_SOURCES) {
      return { ok: false, reason: `assistant message exceeds ${AGENT_MAX_HISTORY_SOURCES} sources` };
    }
    for (const source of rec.value.sources) {
      const result = validateSource(source);
      if (!result.ok) return result;
    }
  } else if (rec.value.sources !== undefined) {
    return { ok: false, reason: 'user history messages cannot carry sources' };
  }
  return { ok: true };
}

function validateCheckpoint(value: unknown): ValidationResult {
  const rec = asRecord(value, 'checkpoint');
  if (!rec.ok) return rec;
  for (const key of Object.keys(rec.value)) {
    if (!KNOWN_CHECKPOINT_KEYS.has(key)) return { ok: false, reason: `Unknown checkpoint field: ${key}` };
  }
  if (rec.value.version !== 1) return { ok: false, reason: 'Checkpoint version must be 1' };
  const summary = requiredString(rec.value.summary, 'checkpoint summary');
  if (!summary.ok) return summary;
  const covered = rec.value.covered_history_messages;
  if (typeof covered !== 'number' || !Number.isInteger(covered) || covered < 0 || covered % 2 !== 0) {
    return { ok: false, reason: 'covered_history_messages must be a non-negative even integer' };
  }
  return { ok: true };
}

/**
 * Core validator shared by the Hub chat path and the internal bridge path. The
 * bridge request additionally requires a Hub-resolved `endpoint` descriptor.
 */
function validateCore(
  body: unknown,
  knownKeys: ReadonlySet<string>,
  allowedProviders: readonly AgentProvider[],
): ValidationResult {
  const rec = asRecord(body, 'request body');
  if (!rec.ok) return rec;
  for (const key of Object.keys(rec.value)) {
    if (!knownKeys.has(key)) return { ok: false, reason: `Unknown request field: ${key}` };
  }

  const conversationId = rec.value.conversation_id;
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId)) {
    return { ok: false, reason: 'conversation_id must be a UUID' };
  }
  const turnId = rec.value.turn_id;
  if (typeof turnId !== 'string' || !UUID_RE.test(turnId)) {
    return { ok: false, reason: 'turn_id must be a UUID' };
  }
  if (!allowedProviders.includes(rec.value.provider as AgentProvider)) {
    return { ok: false, reason: `provider must be one of ${allowedProviders.map((provider) => `"${provider}"`).join(', ')}` };
  }
  const model = requiredString(rec.value.model, 'model');
  if (!model.ok || model.value.length === 0) {
    return { ok: false, reason: 'model must be a non-empty string' };
  }

  if (rec.value.reasoning_effort !== undefined) {
    if (typeof rec.value.reasoning_effort !== 'string' || !rec.value.reasoning_effort.trim() || byteLength(rec.value.reasoning_effort) > AGENT_MAX_FIELD_BYTES) {
      return { ok: false, reason: 'Unsupported reasoning_effort' };
    }
  }

  if (rec.value.api_endpoint !== undefined && !['/messages', '/responses', '/chat/completions'].includes(rec.value.api_endpoint as string)) {
    return { ok: false, reason: 'Unsupported api_endpoint' };
  }

  if (rec.value.system !== undefined) {
    if (typeof rec.value.system !== 'string') {
      return { ok: false, reason: 'system must be a string' };
    }
    if (byteLength(rec.value.system.trim()) > AGENT_MAX_FIELD_BYTES) {
      return { ok: false, reason: 'system exceeds the field byte limit' };
    }
  }

  if (rec.value.checkpoint !== undefined && rec.value.checkpoint !== null) {
    const result = validateCheckpoint(rec.value.checkpoint);
    if (!result.ok) return result;
  }

  if (!Array.isArray(rec.value.history)) return { ok: false, reason: 'history must be a list' };
  if (rec.value.history.length > AGENT_MAX_HISTORY_MESSAGES) {
    return { ok: false, reason: `history exceeds ${AGENT_MAX_HISTORY_MESSAGES} messages` };
  }
  const imageBudget: ImageBudget = { count: 0, decodedBytes: 0 };
  if (rec.value.history.length === 0 && rec.value.checkpoint !== undefined) {
    return { ok: false, reason: 'A checkpoint requires a non-empty retained history tail' };
  }
  for (let i = 0; i < rec.value.history.length; i += 1) {
    const message = rec.value.history[i];
    const result = validateHistoryMessage(message, imageBudget);
    if (!result.ok) return result;
    const role = (message as AgentHistoryMessage).role;
    const expected = i === 0 ? 'user' : i % 2 === 0 ? 'user' : 'assistant';
    if (role !== expected) {
      return { ok: false, reason: 'history must start with a user message and strictly alternate user/assistant' };
    }
  }
  if (rec.value.history.length > 0) {
    const last = rec.value.history[rec.value.history.length - 1] as AgentHistoryMessage;
    if (last.role !== 'assistant') {
      return { ok: false, reason: 'history must end with a completed assistant message' };
    }
  }
  // With a checkpoint, the tail must include at least the most recent complete
  // user/assistant pair.
  if (rec.value.checkpoint !== undefined && rec.value.history.length < 2) {
    return { ok: false, reason: 'A checkpoint requires a retained tail with at least one complete user/assistant pair' };
  }
  // Pi's prompt(text, { images }) normalizes the current turn to text-first.
  // Reject an interleaved shape rather than silently reordering it. Historical
  // user content remains fully ordered because it is seeded as Pi messages.
  const input = validateUserContent(rec.value.input, imageBudget, 'input', true);
  if (!input.ok) return input;

  return { ok: true };
}

/** Validate a Hub-facing parsed agent-chat request body. */
export function validateAgentChatRequest(body: unknown): ValidationResult {
  return validateCore(body, KNOWN_REQUEST_KEYS, ['copilot', 'self-host', 'openai-codex', 'azure', 'deepseek', 'gemini']);
}

/**
 * Validate the Hub-resolved upstream endpoint descriptor carried on an
 * internal bridge request. Rejects non-HTTP(S) URLs, URLs with embedded
 * credentials, and empty or oversized credentials so nothing here can leak
 * into Pi or logs.
 */
export function validateEndpoint(value: unknown): ValidationResult {
  const rec = asRecord(value, 'endpoint');
  if (!rec.ok) return rec;
  for (const key of Object.keys(rec.value)) {
    if (!KNOWN_ENDPOINT_KEYS.has(key)) return { ok: false, reason: `Unknown endpoint field: ${key}` };
  }
  if (rec.value.apiEndpoint !== undefined && !['/messages', '/responses', '/chat/completions'].includes(rec.value.apiEndpoint as string)) {
    return { ok: false, reason: 'Unsupported endpoint.apiEndpoint' };
  }
  const baseUrl = rec.value.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    return { ok: false, reason: 'endpoint.baseUrl must be a non-empty string' };
  }
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, reason: 'endpoint.baseUrl must use http or https' };
    }
    if (url.username || url.password) {
      return { ok: false, reason: 'endpoint.baseUrl must not contain credentials' };
    }
  } catch {
    return { ok: false, reason: 'endpoint.baseUrl must be a valid URL' };
  }
  // An empty apiKey selects a credential-free upstream (Hub resolves self-host
  // endpoints that require no auth, e.g. local vLLM without a key). Only the
  // shape and size are enforced here so nothing can leak into Pi or logs.
  const apiKey = requiredString(rec.value.apiKey, 'endpoint.apiKey', AGENT_MAX_FIELD_BYTES);
  if (!apiKey.ok) return apiKey;
  if (typeof rec.value.supportsImages !== 'boolean') {
    return { ok: false, reason: 'endpoint.supportsImages must be a boolean' };
  }
  if (rec.value.reasoningOffMode !== undefined && !REASONING_OFF_MODES.has(rec.value.reasoningOffMode as string)) {
    return { ok: false, reason: 'Unsupported endpoint.reasoningOffMode' };
  }
  for (const field of ['contextWindow', 'maxTokens'] as const) {
    const value = rec.value[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) <= 0)) {
      return { ok: false, reason: `endpoint.${field} must be a positive integer` };
    }
  }
  return { ok: true };
}

/**
 * Validate an internal bridge request (the agent-chat contract plus the
 * Hub-resolved endpoint descriptor). The bridge re-validates because the
 * internal request is already Hub-normalized; user text can never change the
 * endpoint or a capability profile.
 */
export function validateAgentBridgeRequest(body: unknown): ValidationResult {
  const base = validateCore(body, KNOWN_BRIDGE_REQUEST_KEYS, ['copilot', 'self-host', 'openai-codex', 'azure', 'deepseek', 'gemini']);
  if (!base.ok) return base;
  const rec = body as Record<string, unknown>;
  if (rec.endpoint === undefined || rec.endpoint === null) {
    return { ok: false, reason: 'endpoint is required for bridge requests' };
  }
  const endpoint = rec.endpoint as Record<string, unknown>;
  if ((endpoint.apiEndpoint ?? '/chat/completions') !== (rec.api_endpoint ?? '/chat/completions')) {
    return { ok: false, reason: 'Resolved API does not match api_endpoint' };
  }
  return validateEndpoint(rec.endpoint);
}

/**
 * Deterministic per-message check that also resolves the typed request. The
 * Hub validates and resolves the request before contacting the bridge; the
 * bridge re-validates because the internal request is already Hub-normalized.
 */
export function parseAgentChatRequest(body: unknown): AgentChatRequest | null {
  const validated = validateAgentChatRequest(body);
  if (!validated.ok) return null;
  return body as AgentChatRequest;
}

/** Resolve a validated internal bridge request, or null when invalid. */
export function parseAgentBridgeRequest(body: unknown): AgentBridgeRequest | null {
  const validated = validateAgentBridgeRequest(body);
  if (!validated.ok) return null;
  return body as AgentBridgeRequest;
}
