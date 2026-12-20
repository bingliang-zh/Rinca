/* Generated from contract.json by scripts/generate.mjs. Do not edit. */

/** Shared limits and vocabularies for the browser-chat agent boundary.
 *  Behavior and public surface are owned by docs/spec/22-target-web-search-adapter.md;
 *  this contract only fixes the wire shape and the bounds both sides validate. */
export declare const CONTRACT: Readonly<{
  requestBodyLimitBytes: number;
  maxHistoryMessages: number;
  maxHistoryTail: number;
  maxFieldBytes: number;
  maxHistorySources: number;
  maxSourceFieldBytes: number;
  maxContentParts: number;
  maxImages: number;
  maxImageBytes: number;
  maxTotalImageBytes: number;
  imageMediaTypes: readonly ["image/png", "image/jpeg", "image/webp"];
  providers: readonly ["copilot", "self-host", "openai-codex", "azure", "deepseek", "gemini"];
  apiEndpoints: readonly ["/messages", "/responses", "/chat/completions"];
  reasoningOffModes: readonly ["none", "deepseek", "omit", "anthropic-disabled", "anthropic-between-tools"];
  publicEvents: readonly ["turn.started", "context_compaction.started", "context_compaction.completed", "output_text.delta", "web_search.started", "web_search.completed", "usage", "response.completed", "response.failed"];
  terminalEvents: readonly ["response.completed", "response.failed"];
  errorCodes: readonly ["agent_invalid_request", "agent_model_not_supported", "provider_disabled", "turn_in_progress", "duplicate_turn", "agent_context_too_large", "agent_busy", "agent_runtime_unavailable", "agent_compaction_failed", "agent_search_failed", "agent_timeout"];
}>;

export declare const REQUEST_BODY_LIMIT_BYTES: number;
export declare const MAX_HISTORY_MESSAGES: number;
export declare const MAX_HISTORY_TAIL: number;
export declare const MAX_FIELD_BYTES: number;
export declare const MAX_HISTORY_SOURCES: number;
export declare const MAX_SOURCE_FIELD_BYTES: number;
export declare const MAX_CONTENT_PARTS: number;
export declare const MAX_IMAGES: number;
export declare const MAX_IMAGE_BYTES: number;
export declare const MAX_TOTAL_IMAGE_BYTES: number;
export declare const IMAGE_MEDIA_TYPES: readonly ["image/png", "image/jpeg", "image/webp"];
export declare const PROVIDERS: readonly ["copilot", "self-host", "openai-codex", "azure", "deepseek", "gemini"];
export declare const API_ENDPOINTS: readonly ["/messages", "/responses", "/chat/completions"];
export declare const REASONING_OFF_MODES: readonly ["none", "deepseek", "omit", "anthropic-disabled", "anthropic-between-tools"];
export declare const PUBLIC_EVENTS: readonly ["turn.started", "context_compaction.started", "context_compaction.completed", "output_text.delta", "web_search.started", "web_search.completed", "usage", "response.completed", "response.failed"];
export declare const TERMINAL_EVENTS: readonly ["response.completed", "response.failed"];
export declare const ERROR_CODES: readonly ["agent_invalid_request", "agent_model_not_supported", "provider_disabled", "turn_in_progress", "duplicate_turn", "agent_context_too_large", "agent_busy", "agent_runtime_unavailable", "agent_compaction_failed", "agent_search_failed", "agent_timeout"];

export type AgentImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];
export type AgentProvider = (typeof PROVIDERS)[number];
export type AgentApiEndpoint = (typeof API_ENDPOINTS)[number];
export type AgentReasoningOffMode = (typeof REASONING_OFF_MODES)[number];
export type AgentEventType = (typeof PUBLIC_EVENTS)[number];
export type AgentTerminalEventType = (typeof TERMINAL_EVENTS)[number];
export type AgentErrorCode = (typeof ERROR_CODES)[number];

export interface AgentTextPart {
  type: 'text';
  text: string;
}

export interface AgentImagePart {
  type: 'image';
  mediaType: AgentImageMediaType;
  /** Base64 without a data-URL prefix. */
  data: string;
}

export type AgentUserContent = string | Array<AgentTextPart | AgentImagePart>;

export interface AgentHistorySource {
  id: string; // scoped to its assistant turn
  title: string;
  url: string; // safe public HTTP(S) URL
}

export type AgentHistoryMessage =
  | { role: 'user'; content: AgentUserContent }
  | { role: 'assistant'; content: string; sources?: AgentHistorySource[] };

export interface AgentContextCheckpoint {
  version: 1;
  summary: string;
  /** Cumulative count in the visible transcript (even, browser-owned). */
  covered_history_messages: number;
}

/** Browser request as the Hub receives it. The Hub adds the resolved endpoint. */
export interface AgentChatRequest {
  conversation_id: string; // browser-generated UUID; coordination only
  turn_id: string; // browser-generated UUID for this submission
  provider: AgentProvider;
  model: string; // exact public catalog id
  checkpoint?: AgentContextCheckpoint;
  history: AgentHistoryMessage[]; // completed tail after the checkpoint
  input: AgentUserContent; // new non-empty user turn
  reasoning_effort?: string;
  api_endpoint?: AgentApiEndpoint;
  /** Optional browser-supplied system prompt, prepended server-side (spec 22). */
  system?: string;
}

/** Hub-resolved upstream descriptor. User text can never change these values. */
export interface AgentEndpointDescriptor {
  baseUrl: string;
  apiKey: string;
  apiEndpoint?: AgentApiEndpoint;
  supportsImages: boolean;
  reasoningOffMode?: AgentReasoningOffMode;
  contextWindow?: number;
  maxTokens?: number;
}

/** Internal bridge request: the validated chat contract plus the resolved endpoint. */
export interface AgentBridgeRequest extends AgentChatRequest {
  endpoint: AgentEndpointDescriptor;
}

/** Usage on the public `usage` event. Wire names stay snake_case on purpose. */
export interface AgentUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  model_calls: number;
  search_calls: number;
  /** Terminal event only; the final non-tool round, paired with the duration. */
  final_call_output_tokens?: number;
  /** Terminal event only; wall ms of that same round. Never summed. */
  final_call_duration_ms?: number;
}

export interface TurnEventMap {
  'turn.started': {
    conversation_id: string;
    turn_id: string;
    request_id: string;
    provider: AgentProvider;
    model: string;
  };
  'context_compaction.started': Record<string, unknown>;
  'context_compaction.completed': {
    checkpoint: AgentContextCheckpoint;
    retained_history_messages: number;
    covered_history_messages: number;
  };
  'output_text.delta': { text: string };
  'web_search.started': { query_count: number };
  'web_search.completed': { result_count: number; sources: AgentHistorySource[] };
  usage: AgentUsage;
  'response.completed': { elapsed_ms: number; stop_reason: string };
  'response.failed': { code: AgentErrorCode; retryable: boolean; message?: string };
}

export type TurnEvent = {
  [K in AgentEventType]: { type: K } & TurnEventMap[K];
}[AgentEventType];

export declare function isTerminalEvent(type: string): type is AgentTerminalEventType;
export declare function isPublicEvent(type: string): type is AgentEventType;
export declare function isAgentErrorCode(code: string): code is AgentErrorCode;
