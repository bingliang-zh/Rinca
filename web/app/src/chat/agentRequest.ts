/** Default-mode relay client for `/api/agent/chat`. */
import { API_BASE, authHeaders } from "../api";
import {
  AgentChatError,
  type AgentContextCheckpoint,
  type AgentEvent,
  type AgentEventMap,
  type AgentErrorCode,
  type AgentHistoryMessage,
  type AgentHistorySource,
  type AgentUserContent,
} from "./agentTypes";
import { AgentSseParser } from "./agentSse";
import { dedupeSources } from "./agentSources";
import { reasoningEffortWireValue } from "./reasoningOptions";
import type { ChatResponseMetadata } from "./types";

export interface AgentChatOptions {
  conversationId: string;
  turnId: string;
  /** Exact public catalog id from the intersection rows. */
  model: string;
  /** Provider selected by the catalog intersection. Defaults for old callers to self-host. */
  provider?: string;
  checkpoint?: AgentContextCheckpoint;
  /** Completed tail strictly after `checkpoint.covered_history_messages`. */
  history: AgentHistoryMessage[];
  input: AgentUserContent;
  reasoningEffort?: string;
  endpoint?: '/messages' | '/chat/completions' | '/responses';
  /** Optional user system prompt; the hub prepends it to the server-owned web-search prompt. */
  system?: string;
  signal?: AbortSignal;
}

export interface AgentChatHandlers {
  onTurnStarted?: (payload: AgentEventMap['turn.started']) => void;
  onDelta?: (text: string) => void;
  onCompactionStarted?: () => void;
  onCompactionCompleted?: (payload: AgentEventMap['context_compaction.completed']) => void;
  onSearchStarted?: (payload: AgentEventMap['web_search.started']) => void;
  onSearchCompleted?: (payload: AgentEventMap['web_search.completed']) => void;
  onUsage?: (payload: AgentEventMap['usage']) => void;
}

export interface AgentTurnResult {
  metadata: ChatResponseMetadata;
  /** Committed staged checkpoint (present only on terminal success). */
  checkpoint?: AgentContextCheckpoint;
  /** Deduplicated source references from the final assistant turn. */
  sources: AgentHistorySource[];
}

function statusCodeForHttp(status: number): AgentErrorCode {
  if (status === 400) return 'agent_invalid_request';
  if (status === 403) return 'provider_disabled';
  if (status === 404) return 'agent_runtime_unavailable';
  if (status === 409) return 'turn_in_progress';
  if (status === 413) return 'agent_context_too_large';
  if (status === 429) return 'agent_busy';
  return 'agent_runtime_unavailable';
}

function retryableForHttp(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504 || status >= 500;
}

function mapFetchError(error: unknown, requestId?: string): AgentChatError {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new AgentChatError('aborted', false, 'Agent turn aborted', 0, requestId);
  }
  return new AgentChatError(
    'agent_runtime_unavailable',
    true,
    error instanceof Error ? error.message : String(error),
    0, requestId,
  );
}

export async function sendAgentChat(
  token: string,
  opts: AgentChatOptions,
  handlers: AgentChatHandlers,
): Promise<AgentTurnResult> {
  const startedAt = performance.now();
  let requestId: string = crypto.randomUUID();

  const body: Record<string, unknown> = {
    conversation_id: opts.conversationId,
    turn_id: opts.turnId,
    provider: opts.provider ?? 'self-host',
    model: opts.model,
    history: opts.history,
    input: opts.input,
  };
  if (opts.checkpoint) body.checkpoint = opts.checkpoint;
  if (opts.endpoint) body.api_endpoint = opts.endpoint;
  const wireEffort = reasoningEffortWireValue(opts.reasoningEffort);
  if (wireEffort) body.reasoning_effort = wireEffort;
  else if (opts.reasoningEffort === 'off') body.reasoning_effort = 'off';
  if (opts.system && opts.system.trim()) body.system = opts.system.trim();

  let resp: Response;
  try {
    resp = await fetch(`${API_BASE}/api/agent/chat`, {
      method: 'POST',
      headers: {
        ...authHeaders(token),
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-Request-Id': requestId,
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (error) {
    throw mapFetchError(error, requestId);
  }

  const canonicalId = resp.headers.get('X-Request-Id');
  if (canonicalId && /^[A-Za-z0-9._:-]{1,128}$/.test(canonicalId)) requestId = canonicalId;

  if (!resp.ok) {
    let code = statusCodeForHttp(resp.status);
    let retryable = retryableForHttp(resp.status);
    let message = resp.statusText || `Agent request failed (HTTP ${resp.status})`;
    try {
      const text = await resp.text();
      const json = JSON.parse(text);
      const err = json?.error;
      if (err && typeof err.code === 'string' && err.code) code = err.code as AgentErrorCode;
      if (err && typeof err.retryable === 'boolean') retryable = err.retryable;
      if (err && typeof err.message === 'string' && err.message) message = err.message;
    } catch {
      // Non-JSON body: keep status-derived mapping.
    }
    throw new AgentChatError(code, retryable, message, resp.status, requestId);
  }

  if (!resp.body) {
    throw new AgentChatError('agent_runtime_unavailable', true, 'Agent response had no body', resp.status, requestId);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parser = new AgentSseParser();
  const sourcesByUrl = new Map<string, AgentHistorySource>();
  let text = '';
  let ttft: number | null = null;
  let stagedCheckpoint: AgentContextCheckpoint | undefined;
  let usage: AgentEventMap['usage'] | undefined;

  const handleEvent = (event: AgentEvent): AgentTurnResult | undefined => {
    switch (event.type) {
      case 'turn.started':
        handlers.onTurnStarted?.(event);
        return undefined;
      case 'context_compaction.started':
        handlers.onCompactionStarted?.();
        return undefined;
      case 'context_compaction.completed':
        stagedCheckpoint = event.checkpoint;
        handlers.onCompactionCompleted?.(event);
        return undefined;
      case 'output_text.delta':
        if (event.text) {
          if (ttft === null) ttft = performance.now();
          text += event.text;
          handlers.onDelta?.(event.text);
        }
        return undefined;
      case 'web_search.started':
        handlers.onSearchStarted?.(event);
        return undefined;
      case 'web_search.completed':
        for (const source of event.sources ?? []) {
          if (source && typeof source === 'object' && source.url) {
            sourcesByUrl.set(source.url, source);
          }
        }
        handlers.onSearchCompleted?.(event);
        return undefined;
      case 'usage':
        usage = event;
        handlers.onUsage?.(event);
        return undefined;
      case 'response.completed': {
        const endedAt = performance.now();
        const durationMs = Math.max(0, Math.round(endedAt - startedAt));
        const ttftMs = ttft === null ? null : Math.max(0, Math.round(ttft - startedAt));
        // The bridge-measured final-round pair (spec 22/48) is the only
        // trustworthy token-rate input: aggregate output_tokens spans earlier
        // planning/search rounds and must never be divided by this window.
        const finalRoundMs = typeof usage?.final_call_duration_ms === 'number'
          ? usage.final_call_duration_ms
          : null;
        const outputTokens = typeof usage?.output_tokens === 'number' ? usage.output_tokens : null;
        const finalRoundOutputTokens = typeof usage?.final_call_output_tokens === 'number'
          ? usage.final_call_output_tokens
          : null;
        const visibleDurationMs = ttft === null
          ? Math.max(1, durationMs)
          : Math.max(1, endedAt - ttft);
        const hasFinalRoundPair = finalRoundMs !== null && finalRoundOutputTokens !== null;
        const metadata: ChatResponseMetadata = {
          ttftMs,
          durationMs,
          outputTokens,
          outputChars: text.length,
          decodeTokensPerSecond: !hasFinalRoundPair
            ? null
            : (finalRoundOutputTokens / Math.max(1, finalRoundMs)) * 1000,
          decodeCharsPerSecond: text.length === 0
            ? null
            : (text.length / visibleDurationMs) * 1000,
        };
        return {
          metadata,
          checkpoint: stagedCheckpoint,
          sources: dedupeSources([...sourcesByUrl.values()]),
        };
      }
      case 'response.failed':
        throw new AgentChatError(
          event.code,
          event.retryable,
          event.message ?? '',
          resp.status,
          requestId,
        );
    }
  };

  while (true) {
    if (opts.signal?.aborted) {
      throw new AgentChatError('aborted', false, 'Agent turn aborted', 0, requestId);
    }
    let result: AgentTurnResult | undefined;
    let value: Uint8Array | undefined;
    let done = false;
    try {
      ({ value, done } = await reader.read());
    } catch (error) {
      throw mapFetchError(error, requestId);
    }
    if (done) break;
    if (!value) break;
    const events = parser.push(decoder.decode(value, { stream: true }));
    for (const event of events) {
      result = handleEvent(event);
      if (result) return result;
    }
  }

  for (const event of parser.flush()) {
    const result = handleEvent(event);
    if (result) return result;
  }

  if (opts.signal?.aborted) {
    throw new AgentChatError('aborted', false, 'Agent turn aborted', 0, requestId);
  }
  throw new AgentChatError(
    'agent_runtime_unavailable',
    true,
    'Agent stream closed before a terminal event',
    resp.status, requestId,
  );
}
