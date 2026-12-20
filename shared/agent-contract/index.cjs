/* Generated from contract.json by scripts/generate.mjs. Do not edit. */

const contract = require('./contract.json');

/** Exactly one terminal event ends a turn (spec 22 "Stream"). */
function isTerminalEvent(type) {
  return contract.terminalEvents.includes(type);
}

/** Public SSE record names; unknown bridge events are never forwarded raw. */
function isPublicEvent(type) {
  return contract.publicEvents.includes(type);
}

/** Codes the bridge may report for one failed turn. */
function isAgentErrorCode(code) {
  return contract.errorCodes.includes(code);
}

module.exports = Object.freeze({
  CONTRACT: contract,
  REQUEST_BODY_LIMIT_BYTES: contract.requestBodyLimitBytes,
  MAX_HISTORY_MESSAGES: contract.maxHistoryMessages,
  MAX_HISTORY_TAIL: contract.maxHistoryTail,
  MAX_FIELD_BYTES: contract.maxFieldBytes,
  MAX_HISTORY_SOURCES: contract.maxHistorySources,
  MAX_SOURCE_FIELD_BYTES: contract.maxSourceFieldBytes,
  MAX_CONTENT_PARTS: contract.maxContentParts,
  MAX_IMAGES: contract.maxImages,
  MAX_IMAGE_BYTES: contract.maxImageBytes,
  MAX_TOTAL_IMAGE_BYTES: contract.maxTotalImageBytes,
  IMAGE_MEDIA_TYPES: contract.imageMediaTypes,
  PROVIDERS: contract.providers,
  API_ENDPOINTS: contract.apiEndpoints,
  REASONING_OFF_MODES: contract.reasoningOffModes,
  PUBLIC_EVENTS: contract.publicEvents,
  TERMINAL_EVENTS: contract.terminalEvents,
  ERROR_CODES: contract.errorCodes,
  isTerminalEvent,
  isPublicEvent,
  isAgentErrorCode,
});
