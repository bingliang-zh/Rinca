/* Generated from contract.json by scripts/generate.mjs. Do not edit. */

/** Every shared value, so a test can compare the two sides without importing them one by one. */
export const CONTRACT = Object.freeze({
  requestBodyLimitBytes: 67108864,
  maxHistoryMessages: 200,
  maxHistoryTail: 198,
  maxFieldBytes: 65536,
  maxHistorySources: 30,
  maxSourceFieldBytes: 2048,
  maxContentParts: 64,
  maxImages: 20,
  maxImageBytes: 10485760,
  maxTotalImageBytes: 31457280,
  imageMediaTypes: ["image/png","image/jpeg","image/webp"],
  providers: ["copilot","self-host","openai-codex","azure","deepseek","gemini"],
  apiEndpoints: ["/messages","/responses","/chat/completions"],
  reasoningOffModes: ["none","deepseek","omit","anthropic-disabled","anthropic-between-tools"],
  publicEvents: ["turn.started","context_compaction.started","context_compaction.completed","output_text.delta","web_search.started","web_search.completed","usage","response.completed","response.failed"],
  terminalEvents: ["response.completed","response.failed"],
  errorCodes: ["agent_invalid_request","agent_model_not_supported","provider_disabled","turn_in_progress","duplicate_turn","agent_context_too_large","agent_busy","agent_runtime_unavailable","agent_compaction_failed","agent_search_failed","agent_timeout"],
});

export const REQUEST_BODY_LIMIT_BYTES = 67108864;
export const MAX_HISTORY_MESSAGES = 200;
export const MAX_HISTORY_TAIL = 198;
export const MAX_FIELD_BYTES = 65536;
export const MAX_HISTORY_SOURCES = 30;
export const MAX_SOURCE_FIELD_BYTES = 2048;
export const MAX_CONTENT_PARTS = 64;
export const MAX_IMAGES = 20;
export const MAX_IMAGE_BYTES = 10485760;
export const MAX_TOTAL_IMAGE_BYTES = 31457280;
export const IMAGE_MEDIA_TYPES = ["image/png","image/jpeg","image/webp"];
export const PROVIDERS = ["copilot","self-host","openai-codex","azure","deepseek","gemini"];
export const API_ENDPOINTS = ["/messages","/responses","/chat/completions"];
export const REASONING_OFF_MODES = ["none","deepseek","omit","anthropic-disabled","anthropic-between-tools"];
export const PUBLIC_EVENTS = ["turn.started","context_compaction.started","context_compaction.completed","output_text.delta","web_search.started","web_search.completed","usage","response.completed","response.failed"];
export const TERMINAL_EVENTS = ["response.completed","response.failed"];
export const ERROR_CODES = ["agent_invalid_request","agent_model_not_supported","provider_disabled","turn_in_progress","duplicate_turn","agent_context_too_large","agent_busy","agent_runtime_unavailable","agent_compaction_failed","agent_search_failed","agent_timeout"];

/** Exactly one terminal event ends a turn (spec 22 "Stream"). */
export function isTerminalEvent(type) {
  return TERMINAL_EVENTS.includes(type);
}

/** Public SSE record names; unknown bridge events are never forwarded raw. */
export function isPublicEvent(type) {
  return PUBLIC_EVENTS.includes(type);
}

/** Codes the bridge may report for one failed turn. */
export function isAgentErrorCode(code) {
  return ERROR_CODES.includes(code);
}
