/**
 * The Pi bridge's view of the shared browser-chat contract.
 *
 * Public surface and behavior are owned by
 * `docs/spec/22-target-web-search-adapter.md`. The wire shapes, event names,
 * error codes, and the bounds both sides validate are owned by
 * `shared/agent-contract`, because the browser and the Hub read the very same
 * values; re-declaring them here is what let the sides drift. This module
 * re-exports that contract under the names the bridge already uses and adds only
 * what is internal to the bridge. Validation lives in `validation.ts` and the
 * fail-closed search policy in `policy.ts`.
 */

import type * as Shared from '@hub/agent-contract';
import {
  API_ENDPOINTS,
  ERROR_CODES,
  IMAGE_MEDIA_TYPES,
  MAX_CONTENT_PARTS,
  MAX_FIELD_BYTES,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_SOURCES,
  MAX_HISTORY_TAIL,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_SOURCE_FIELD_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  PROVIDERS,
  PUBLIC_EVENTS,
  REASONING_OFF_MODES,
  REQUEST_BODY_LIMIT_BYTES,
  TERMINAL_EVENTS,
  isTerminalEvent as sharedIsTerminalEvent,
} from '@hub/agent-contract';

export const AGENT_REQUEST_BODY_LIMIT_BYTES = REQUEST_BODY_LIMIT_BYTES;
export const AGENT_MAX_HISTORY_MESSAGES = MAX_HISTORY_MESSAGES;
export const AGENT_MAX_FIELD_BYTES = MAX_FIELD_BYTES; // 64 KiB per field
export const AGENT_MAX_HISTORY_SOURCES = MAX_HISTORY_SOURCES;
export const AGENT_MAX_SOURCE_FIELD_BYTES = MAX_SOURCE_FIELD_BYTES; // bounded source field
export const AGENT_MAX_CONTENT_PARTS = MAX_CONTENT_PARTS;
export const AGENT_MAX_IMAGES = MAX_IMAGES;
export const AGENT_MAX_IMAGE_BYTES = MAX_IMAGE_BYTES; // decoded bytes per image
export const AGENT_MAX_TOTAL_IMAGE_BYTES = MAX_TOTAL_IMAGE_BYTES; // decoded bytes across one request

/** Checkpoint summary cap (spec 22 Context-Window Policy). Internal to the
 *  bridge: no other component reads it, so it is not part of the shared wire. */
export const AGENT_MAX_COMPACTION_SUMMARY_TOKENS = 4096;
/** Hard retained-tail maximum for the next request, after a compaction. */
export const AGENT_MAX_HISTORY_TAIL = MAX_HISTORY_TAIL;

export const AGENT_IMAGE_MEDIA_TYPES = IMAGE_MEDIA_TYPES;
export const AGENT_PROVIDERS = PROVIDERS;
export const AGENT_API_ENDPOINTS = API_ENDPOINTS;
/** Public SSE record type names. Unknown Pi events are never forwarded raw. */
export const AGENT_PUBLIC_EVENTS = PUBLIC_EVENTS;
/** Exactly one terminal event is emitted per turn (spec 22 "Stream"). */
export const AGENT_TERMINAL_EVENT_TYPES = TERMINAL_EVENTS;
/** Stable pre-stream public error codes (spec 22 "Errors and Availability"). */
export const AGENT_ERROR_CODES = ERROR_CODES;
/** Values the Hub may resolve for endpoint.reasoningOffMode. */
export const AGENT_REASONING_OFF_MODES = REASONING_OFF_MODES;

export type AgentImageMediaType = Shared.AgentImageMediaType;
export type AgentProvider = Shared.AgentProvider;
export type AgentApiEndpoint = Shared.AgentApiEndpoint;
export type AgentEventType = Shared.AgentEventType;
export type AgentTerminalEventType = Shared.AgentTerminalEventType;
export type AgentErrorCode = Shared.AgentErrorCode;
export type AgentTextPart = Shared.AgentTextPart;
export type AgentImagePart = Shared.AgentImagePart;
export type AgentUserContent = Shared.AgentUserContent;
export type AgentHistorySource = Shared.AgentHistorySource;
export type AgentHistoryMessage = Shared.AgentHistoryMessage;
export type AgentContextCheckpoint = Shared.AgentContextCheckpoint;
export type AgentChatRequest = Shared.AgentChatRequest;
export type AgentEndpointDescriptor = Shared.AgentEndpointDescriptor;
export type AgentBridgeRequest = Shared.AgentBridgeRequest;
export type AgentUsage = Shared.AgentUsage;
export type TurnEvent = Shared.TurnEvent;

/** Narrows a turn event once its type is known, so the writer can record that a
 *  turn ended without repeating the terminal names. */
export function isTerminalEvent(event: TurnEvent): event is TurnEvent & { type: AgentTerminalEventType } {
  return sharedIsTerminalEvent(event.type);
}

/** Canonical, deterministic conversation context handed to a runtime. */
export interface CanonicalContext {
  checkpoint?: AgentContextCheckpoint;
  modelMessages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }>;
  /** Deterministic history ordinal used as the synthetic timestamp. */
  version: number;
}

export interface AgentTurnResult {
  stopReason: string;
  usage: AgentUsage;
}
