/**
 * The browser's view of the shared browser-chat contract.
 *
 * The wire shapes, event names, and error codes are owned by
 * `shared/agent-contract`, because the Hub and the Pi bridge read the very same
 * values; re-declaring them per side is what let them drift. This module only
 * adds what is local to the browser: the aggregate event map alias the client
 * uses and the two failure codes a turn can get without the bridge reporting
 * one (an abort and a non-Agent HTTP failure).
 */
import type * as Shared from '@hub/agent-contract';

export type AgentHistorySource = Shared.AgentHistorySource;
export type AgentTextPart = Shared.AgentTextPart;
export type AgentImagePart = Shared.AgentImagePart;
export type AgentImageMediaType = Shared.AgentImageMediaType;
export type AgentUserContent = Shared.AgentUserContent;
export type AgentHistoryMessage = Shared.AgentHistoryMessage;
/** @deprecated Use AgentHistoryMessage; kept for the sources/sessions callers. */
export type AgentHistoryInput = Shared.AgentHistoryMessage;
export type AgentProvider = Shared.AgentProvider;
export type AgentContextCheckpoint = Shared.AgentContextCheckpoint;
export type AgentEventType = Shared.AgentEventType;
export type AgentUsage = Shared.AgentUsage;

/** Per-event payloads, keyed by the public event name. */
export type AgentEventMap = Shared.TurnEventMap;

/** One parsed SSE record. Unknown Pi events never reach this type. */
export type AgentEvent = Shared.TurnEvent;

/** Stable wire codes plus the browser-only local failures. */
export type AgentErrorCode = Shared.AgentErrorCode | 'aborted' | 'http_error';

export class AgentChatError extends Error {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;
  readonly status: number;
  readonly requestId?: string;

  constructor(code: AgentErrorCode, retryable: boolean, message: string, status = 0, requestId?: string) {
    super(message);
    this.name = 'AgentChatError';
    this.code = code;
    this.retryable = retryable;
    this.status = status;
    this.requestId = requestId;
  }
}
