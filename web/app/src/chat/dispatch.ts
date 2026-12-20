import type { ChatApiEndpoint, ChatMessage, ChatResponseMetadata, ChatSendOptions } from './types';
import { CLAUDE_LABELS, sendClaude } from './claude';
import { sendOpenAIChat } from './openai';
import { sendOpenAIResponses } from './responses';
import { anthropicOffMode } from './reasoningOptions';

/**
 * Routes a chat request to the right backend surface based on model id.
 *
 * Each surface speaks a distinct wire protocol (per AGENTS.md "no translation"
 * rule), so the dispatcher just picks the matching sender — there is no shared
 * abstraction layer.
 */

export type ModelKind = 'claude' | 'openai-chat' | 'openai-responses';

export interface ModelDispatchEntry {
  provider?: string;
  modelId: string;
  endpoints: ChatApiEndpoint[];
  reasoningOptions?: string[];
  reasoningOptionsByEndpoint?: Partial<Record<ChatApiEndpoint, string[]>>;
  supportsImagesByEndpoint?: Partial<Record<ChatApiEndpoint, boolean>>;
}

export interface ModelDispatchResolution {
  kind: ModelKind;
  modelId: string;
  endpoint: ChatApiEndpoint;
  apiPath: string;
}

let modelDispatchEntries: Record<string, ModelDispatchEntry> = {};

export function setModelEndpoints(endpoints: Record<string, ChatApiEndpoint[]>): void {
  modelDispatchEntries = Object.fromEntries(
    Object.entries(endpoints).map(([model, paths]) => [model, { modelId: model, endpoints: paths }]),
  );
}

export function setModelDispatchEntries(entries: Record<string, ModelDispatchEntry>): void {
  modelDispatchEntries = entries;
}

function dispatchEntry(model: string): ModelDispatchEntry {
  return modelDispatchEntries[model] ?? { modelId: model, endpoints: [] };
}

function pathFor(provider: string | undefined, endpoint: string): string {
  return provider ? `/api/${provider}/v1${endpoint}` : `/api/v1${endpoint}`;
}

export function modelKind(model: string): ModelKind {
  return resolveModelDispatch(model).kind;
}

export function modelIdForSelection(model: string): string {
  return dispatchEntry(model).modelId;
}

export function resolveModelDispatch(model: string, requestedEndpoint?: ChatApiEndpoint): ModelDispatchResolution {
  const entry = dispatchEntry(model);
  const endpoints = entry.endpoints;
  if (requestedEndpoint) {
    if (!endpoints.includes(requestedEndpoint)) {
      throw new Error(`Model '${model}' does not support endpoint '${requestedEndpoint}'`);
    }
    if (requestedEndpoint === '/messages') {
      return { kind: 'claude', modelId: entry.modelId, endpoint: requestedEndpoint, apiPath: pathFor(entry.provider, requestedEndpoint) };
    }
    if (requestedEndpoint === '/chat/completions') {
      return { kind: 'openai-chat', modelId: entry.modelId, endpoint: requestedEndpoint, apiPath: pathFor(entry.provider, requestedEndpoint) };
    }
    return { kind: 'openai-responses', modelId: entry.modelId, endpoint: requestedEndpoint, apiPath: pathFor(entry.provider, requestedEndpoint) };
  }
  if (entry.modelId.startsWith('gemini') && endpoints.includes('/chat/completions')) {
    return { kind: 'openai-chat', modelId: entry.modelId, endpoint: '/chat/completions', apiPath: pathFor(entry.provider, '/chat/completions') };
  }
  if (endpoints.includes('/responses')) {
    return { kind: 'openai-responses', modelId: entry.modelId, endpoint: '/responses', apiPath: pathFor(entry.provider, '/responses') };
  }
  if (endpoints.includes('/chat/completions')) {
    return { kind: 'openai-chat', modelId: entry.modelId, endpoint: '/chat/completions', apiPath: pathFor(entry.provider, '/chat/completions') };
  }
  if (endpoints.includes('/messages')) {
    return { kind: 'claude', modelId: entry.modelId, endpoint: '/messages', apiPath: pathFor(entry.provider, '/messages') };
  }
  throw new Error(`Model '${model}' has no supported endpoint metadata`);
}

export async function sendChat(
  token: string,
  messages: ChatMessage[],
  opts: ChatSendOptions,
  onDelta: (text: string) => void,
): Promise<ChatResponseMetadata> {
  const resolved = resolveModelDispatch(opts.model, opts.endpoint);
  const entry = dispatchEntry(opts.model);
  const endpointEfforts = entry.reasoningOptionsByEndpoint?.[resolved.endpoint] ?? entry.reasoningOptions ?? [];
  // Declaring a none tier is the off capability; the wire spelling is the
  // standard off field of the API in use (spec 60 "Standard Request Contract").
  // Off is the standard off field of the API in use, so an OpenAI endpoint
  // takes reasoning_effort/reasoning.effort = "none" whether or not the catalog
  // advertised that tier. A self-host /messages profile with no declared tiers
  // keeps its own default, which is what 'omit' means (spec 60).
  const selfHostOff: ChatSendOptions['reasoningOffMode'] = endpointEfforts.includes('none') ? 'none' : 'omit';
  const reasoningOffMode: ChatSendOptions['reasoningOffMode'] = entry.provider === 'deepseek' ? 'deepseek'
    : resolved.endpoint === '/messages'
      ? entry.provider === 'self-host' ? selfHostOff : anthropicOffMode(entry.modelId)
      : 'none';
  if (opts.reasoningEffort === 'off' && !reasoningOffMode) {
    throw new Error(`Model '${entry.modelId}' does not support disabling thinking on '${resolved.endpoint}'`);
  }
  const routedOpts = {
    ...opts,
    model: resolved.modelId,
    apiPath: resolved.apiPath,
    provider: entry.provider,
    reasoningOffMode,
  };
  switch (resolved.kind) {
    case 'claude':            return sendClaude(token, messages, routedOpts, onDelta);
    case 'openai-chat':       return sendOpenAIChat(token, messages, routedOpts, onDelta);
    case 'openai-responses':  return sendOpenAIResponses(token, messages, routedOpts, onDelta);
  }
}

export const MODEL_LABELS: Record<string, string> = {
  ...CLAUDE_LABELS,
  // OpenAI
  'gpt-5.4':             'GPT-5.4',
  'gpt-5.5':             'GPT-5.5',
  // Gemini (served via chat-completions surface)
  'gemini-3-flash-preview': 'Gemini 3 Flash',
  'gemini-3.1-pro-preview': 'Gemini 3.1 Pro',
};
