/**
 * Public SSE turn orchestration (spec 22 "Stream", "Search Tool Policy", and
 * "Context-Window Policy").
 *
 * `runAgentTurn` is the reference driver shared by the real Pi adapter and the
 * fake acceptance driver. It owns the public event sequence, the
 * search/tool-loop budget, deterministic canonical-context construction, and
 * automatic no-tool compaction. A turn failure is never silently replayed and
 * only one terminal event is emitted.
 */

import type {
  AgentChatRequest,
  AgentContextCheckpoint,
  AgentErrorCode,
  AgentHistoryMessage,
  AgentHistorySource,
  AgentTurnResult,
  AgentUsage,
  AgentUserContent,
  TurnEvent,
} from './contract.js';
import {
  AGENT_MAX_HISTORY_MESSAGES,
  AGENT_MAX_HISTORY_SOURCES,
  AGENT_MAX_FIELD_BYTES,
  AGENT_MAX_COMPACTION_SUMMARY_TOKENS,
} from './contract.js';
import {
  SearchPolicySession,
  type SearchLimits,
  SEARCH_TOOL_NAME,
} from './policy.js';
import { buildCanonicalContext, contentForEstimate, contentText, type CanonicalContext } from './context.js';
import { capabilityProfileForModel, estimateContentTokenCounts, estimateTokenCounts, buildBudgetPlan } from './budget.js';
import { COMPACTION_INSTRUCTION, effectiveAgentSystemPrompt } from './prompts.js';
import { redactMessage as redactErrorMessage } from './redact.js';
import type { SearxngResult } from './searxng.js';

export interface RuntimeEndpoint {
  provider?: string;
  apiEndpoint?: import('./contract.js').AgentApiEndpoint;
  reasoningOffMode?: 'none' | 'deepseek' | 'omit' | 'anthropic-disabled' | 'anthropic-between-tools';
  baseUrl: string;
  model: string;
  /** Resolved credential, never logged or model-facing. */
  apiKey: string;
  /** Hub-resolved image capability for this exact model route. */
  supportsImages: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface SearxngService {
  search(opts: {
    query: string;
    maxResults: number;
    signal: AbortSignal;
    /** Optional domain allow/exclude scoping ('-example.com' = exclude). */
    domains?: string[];
    /** Optional freshness window in days (1/7/30/365). */
    recency?: number;
    /** Optional per-search deadline override (standalone budgets). */
    deadlineMs?: number;
  }): Promise<SearxngResult[]>;
}

export interface WebSearchToolDef {
  name: typeof SEARCH_TOOL_NAME;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const WEB_SEARCH_TOOL: WebSearchToolDef = {
  name: SEARCH_TOOL_NAME,
  description:
    'Search the web using the operator-configured SearXNG service. ' +
    'Pass one or a few short queries. Returns titles, URLs, and brief snippets.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Single search query' },
      queries: { type: 'array', items: { type: 'string' }, description: 'Up to two search queries' },
      numResults: { type: 'integer', minimum: 1, maximum: 5, description: 'Results per query (pi-web-access parameter)' },
    },
  },
};

export interface ModelRoundResult {
  status: 'ok' | 'aborted' | 'failed';
  textDelta?: string;
  toolCalls?: Array<{ id: string; args: unknown }>;
  usage?: AgentUsage;
  stopReason?: string;
  errorCode?: AgentErrorCode;
  /** Provider/runtime error detail; the driver redacts it into the terminal event. */
  errorMessage?: string;
}

/** One model/tool-loop round independent of the underlying runtime. */
export interface ModelExecutor {
  /** Release request-scoped SDK resources after the turn or a timeout. */
  dispose?: () => void | Promise<void>;
  streamRound(opts: {
    endpoint: RuntimeEndpoint;
    system: string;
    messages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }>;
    /** Final replacement checkpoint for this turn, when compaction ran. */
    checkpoint?: import('./contract.js').AgentContextCheckpoint;
    tool: WebSearchToolDef | null;
    reasoning?: string;
    signal: AbortSignal;
    /** Optional per-event observer (used by the real AgentSession runtime). */
    emit?: (event: TurnEvent) => void;
  }): Promise<ModelRoundResult>;
}

/** No-tool compaction summary executor. */
export interface CompactionExecutor {
  /** Release request-scoped SDK resources after compaction or a timeout. */
  dispose?: () => void | Promise<void>;
  summarize(opts: {
    endpoint: RuntimeEndpoint;
    instruction: string;
    input: string;
    signal: AbortSignal;
  }): Promise<{ ok: true; summary: string; usage: AgentUsage } | { ok: false; explanatory?: string }>;
}

export interface TurnDriverOptions {
  request: AgentChatRequest;
  endpoint: RuntimeEndpoint;
  policy: SearchPolicySession;
  searxng: SearxngService;
  onEvent: (event: TurnEvent) => void;
  signal: AbortSignal;
  requestId: string;
  startedAt: number;
}

export interface TurnDriverDeps {
  executor: ModelExecutor;
  compactor: CompactionExecutor;
}

export interface CompactionPlan {
  needsCompaction: boolean;
  /** Number of oldest history messages to cover (always an even count). */
  cutMessages: number;
  /** True when even a one-pair cut would leave no complete retained pair. */
  cannotFit: boolean;
}

/**
 * Deterministic compaction decision. Compaction is triggered when the predicted
 * next agent input exceeds 75% of the profile's usable input budget, or when a
 * successful current turn would make the uncompacted tail in the next request
 * exceed the 200-message request limit. Only an oldest prefix ending on a
 * complete user/assistant turn is compacted, keeping at least one complete
 * pair.
 */
export function planCompaction(request: AgentChatRequest, contextWindow?: number): CompactionPlan {
  const profile = capabilityProfileForModel(request.model, contextWindow);
  if (!profile) {
    throw new Error('agent_model_not_supported');
  }
  const canonical = buildCanonicalContext(request);
  const plan = buildBudgetPlan(profile, Math.floor(request.history.length / 2));
  const { tokens } = estimateContentTokenCounts(
    [effectiveAgentSystemPrompt(request.system), ...canonical.messages.flatMap((m) => contentForEstimate(m.content))],
  );
  const predictedOverBudget = tokens > plan.usableInputBudgetTokens * 0.75;
  const rollsOverMessageLimit = request.history.length + 2 > AGENT_MAX_HISTORY_MESSAGES;
  if ((!predictedOverBudget && !rollsOverMessageLimit) || request.history.length < 2) {
    return { needsCompaction: false, cutMessages: 0, cannotFit: false };
  }
  let retained = request.history;
  let cut = 0;
  while (retained.length - 2 >= 2) {
    const retainedTokens = estimateContentTokenCounts(
      retained.flatMap((m) => contentForEstimate(m.content)),
    ).tokens;
    if (retainedTokens <= plan.postCompactRetainedTokens) break;
    retained = retained.slice(2);
    cut += 2;
  }
  while (retained.length > plan.maxRetainedMessages && retained.length - 2 >= 2) {
    retained = retained.slice(2);
    cut += 2;
  }
  if (cut === 0) {
    retained = retained.slice(2);
    cut = 2;
  }
  if (retained.length < 2) {
    return { needsCompaction: true, cutMessages: request.history.length, cannotFit: true };
  }
  return { needsCompaction: true, cutMessages: cut, cannotFit: false };
}

/**
 * Run one accepted agent turn and emit the public SSE event sequence.
 * Returns the terminal outcome; the caller emits no further terminal event.
 */
export async function runAgentTurn(
  options: TurnDriverOptions,
  deps: TurnDriverDeps,
): Promise<AgentTurnResult> {
  const { request, onEvent, signal } = options;
  const system = effectiveAgentSystemPrompt(request.system);
  emit(options, {
    type: 'turn.started',
    conversation_id: request.conversation_id,
    turn_id: request.turn_id,
    request_id: options.requestId,
    provider: request.provider,
    model: request.model,
  });

  // One aggregate usage record per browser turn; the compaction call's token
  // usage is merged here so it is billed in the same record (spec 22
  // "Observability and Usage").
  const aggregate: AgentUsage = { model_calls: 0, search_calls: 0 };

  let checkpoint = request.checkpoint;
  let retainedHistory = request.history;
  let needsCompaction = false;
  try {
    const plan = planCompaction(request, options.endpoint.contextWindow);
    needsCompaction = plan.needsCompaction;
    if (plan.needsCompaction) {
      if (plan.cannotFit) {
        emit(options, { type: 'response.failed', code: 'agent_context_too_large', retryable: false });
        return { stopReason: '', usage: aggregate };
      }
      emit(options, { type: 'context_compaction.started' });
      const coveredPrefix = request.history.slice(0, plan.cutMessages);
      retainedHistory = request.history.slice(plan.cutMessages);
      const previousSummary = request.checkpoint?.summary ?? '';
      const summarizeInput = [
        previousSummary ? `Previous summary:\n${previousSummary}` : '',
        coveredPrefix.map((m) => `${m.role}: ${contentText(m.content)}`).join('\n'),
      ].filter(Boolean).join('\n\n');
      const outcome = await deps.compactor.summarize({
        endpoint: options.endpoint,
        instruction: COMPACTION_INSTRUCTION,
        input: summarizeInput,
        signal,
      });
      // A late compaction settlement that lands after abort is discarded: no
      // stage completion, usage, or model round (spec 22 "Stream" boundary).
      if (signal.aborted) return { stopReason: '', usage: aggregate };
      if (!outcome.ok) {
        emit(options, { type: 'response.failed', code: 'agent_compaction_failed', retryable: true });
        return { stopReason: '', usage: aggregate };
      }
      checkpoint = {
        version: 1,
        summary: outcome.summary,
        covered_history_messages: (request.checkpoint?.covered_history_messages ?? 0) + plan.cutMessages,
      };
      // Cap the replacement checkpoint at 4096 tokens and 64 KiB per field;
      // an oversized summary is a compaction execution failure and must not be
      // announced to the client.
      const summaryTokens = estimateTokenCounts(outcome.summary).tokens;
      const summaryBytes = Buffer.byteLength(outcome.summary, 'utf8');
      if (summaryTokens > AGENT_MAX_COMPACTION_SUMMARY_TOKENS || summaryBytes > AGENT_MAX_FIELD_BYTES) {
        emit(options, { type: 'response.failed', code: 'agent_compaction_failed', retryable: true });
        return { stopReason: '', usage: aggregate };
      }
      mergeUsage(aggregate, outcome.usage);
      if (retainedHistory.length === 0) retainedHistory = request.history;
      emit(options, {
        type: 'context_compaction.completed',
        checkpoint,
        retained_history_messages: retainedHistory.length,
        covered_history_messages: checkpoint.covered_history_messages,
      });
    }
  } catch (err: unknown) {
    if (signal.aborted) return { stopReason: '', usage: aggregate };
    if (err instanceof Error && err.message === 'agent_model_not_supported') {
      emit(options, { type: 'response.failed', code: 'agent_model_not_supported', retryable: false });
      return { stopReason: '', usage: aggregate };
    }
    emit(options, { type: 'response.failed', code: 'agent_runtime_unavailable', retryable: true, message: redactErrorMessage(err) });
    return { stopReason: '', usage: aggregate };
  }

  // Rebuild the fresh seed context from the replacement checkpoint + retained
  // tail and rerun the exact budget check before starting the user turn.
  const seeded = buildCanonicalContext({ ...request, checkpoint, history: retainedHistory });
  const seedMessages = seeded.messages.slice(0, -1); // checkpoint + retained tail, no input
  const modelMessages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }> = [
    ...seedMessages,
    { role: 'user', content: request.input },
  ];
  const profile = capabilityProfileForModel(request.model, options.endpoint.contextWindow);
  const plan = profile
    ? buildBudgetPlan(profile, Math.floor(retainedHistory.length / 2))
    : null;
  if (plan) {
    const totalTokens = estimateContentTokenCounts(
      [system, ...modelMessages.flatMap((m) => contentForEstimate(m.content))],
    ).tokens;
    if (totalTokens > plan.usableInputBudgetTokens) {
      emit(options, { type: 'response.failed', code: 'agent_context_too_large', retryable: false });
      return { stopReason: '', usage: aggregate };
    }
  }

  const limits: SearchLimits = options.policy.limits;
  for (let round = 0; round < limits.maxToolRounds; round += 1) {
    if (signal.aborted) return { stopReason: '', usage: aggregate };
    const roundGate = options.policy.pushToolRound();
    if (roundGate && !roundGate.ok) {
      emit(options, { type: 'response.failed', code: roundGate.code, retryable: false });
      return { stopReason: '', usage: aggregate };
    }
    let result;
    try {
      result = await deps.executor.streamRound({
        endpoint: options.endpoint,
        system,
        messages: modelMessages,
        checkpoint,
        tool: WEB_SEARCH_TOOL,
        reasoning: request.reasoning_effort,
        signal,
        emit: options.onEvent,
      });
    } catch (err: unknown) {
      if (signal.aborted) return { stopReason: '', usage: aggregate };
      emit(options, {
        type: 'response.failed',
        code: 'agent_runtime_unavailable',
        retryable: true,
        message: redactMessage(err),
      });
      return { stopReason: '', usage: aggregate };
    }
    // A late round settlement that lands after abort is discarded: no
    // usage, output, terminal event, or further rounds (spec 22 "Stream").
    if (signal.aborted) return { stopReason: '', usage: aggregate };
    if (result.status === 'aborted') {
      return { stopReason: '', usage: aggregate };
    }
    if (result.status === 'failed') {
      emit(options, {
        type: 'response.failed',
        code: result.errorCode ?? 'agent_runtime_unavailable',
        retryable: true,
        message: redactErrorMessage(result.errorMessage ?? result.errorCode ?? 'agent turn failed'),
      });
      return { stopReason: '', usage: aggregate };
    }
    if (result.usage) mergeUsage(aggregate, result.usage);
    // An executor that self-reports its internal completion count (e.g. the Pi
    // AgentSession runtime runs several vLLM calls inside one streamRound) is
    // the source of truth for model_calls; otherwise the driver counts one
    // model call per completed round so the fake and real paths agree.
    if (!result.usage?.model_calls) aggregate.model_calls += 1;
    if (result.textDelta) {
      emit(options, { type: 'output_text.delta', text: result.textDelta });
      modelMessages.push({ role: 'assistant', content: result.textDelta });
    }
    if (result.toolCalls && result.toolCalls.length > 0) {
      for (const call of result.toolCalls) {
        const searched = await runSearchCall(options, call.args, modelMessages, aggregate);
        if (searched.kind === 'failed') {
          emit(options, {
            type: 'response.failed',
            code: searched.code,
            retryable: searched.retryable,
          });
          return { stopReason: '', usage: aggregate };
        }
        if (searched.kind === 'aborted') {
          return { stopReason: '', usage: aggregate };
        }
      }
      // The model must see one more round to incorporate the tool results.
      continue;
    }
    // The usage event carries the final round's own output_tokens plus its
    // bridge-measured wall time so clients compute decode speed over a window
    // comparable to the server's per-request generation throughput (spec 22
    // "Stream"). Executor self-reported values win: the Pi runtime runs many
    // vLLM calls inside one streamRound, so its own output_tokens is the
    // whole-turn aggregate, not the final round.
    const finalRoundOutputTokens = typeof result.usage?.final_call_output_tokens === 'number'
      ? result.usage.final_call_output_tokens
      : undefined;
    const finalRoundDurationMs = typeof result.usage?.final_call_duration_ms === 'number'
      ? result.usage.final_call_duration_ms
      : undefined;
    const hasFinalRoundPair = finalRoundOutputTokens !== undefined && finalRoundDurationMs !== undefined;
    emit(options, {
      type: 'usage',
      ...aggregate,
      ...(hasFinalRoundPair
        ? { final_call_output_tokens: finalRoundOutputTokens, final_call_duration_ms: finalRoundDurationMs }
        : {}),
    });
    emit(options, {
      type: 'response.completed',
      elapsed_ms: Date.now() - options.startedAt,
      stop_reason: result.stopReason ?? 'stop',
    });
    return { stopReason: result.stopReason ?? 'stop', usage: aggregate };
  }
  emit(options, { type: 'response.failed', code: 'agent_timeout', retryable: false });
  return { stopReason: '', usage: aggregate };
}

function emit(options: TurnDriverOptions, event: TurnEvent): void {
  options.onEvent(event);
}

function mergeUsage(target: AgentUsage, next: AgentUsage): void {
  // Wire usage is snake_case (see contract.ts); aggregation merges per field.
  target.model_calls = (target.model_calls ?? 0) + (next.model_calls ?? 0);
  target.search_calls = (target.search_calls ?? 0) + (next.search_calls ?? 0);
  target.input_tokens = (target.input_tokens ?? 0) + (next.input_tokens ?? 0);
  target.output_tokens = (target.output_tokens ?? 0) + (next.output_tokens ?? 0);
  target.cache_read_tokens = (target.cache_read_tokens ?? 0) + (next.cache_read_tokens ?? 0);
  target.cache_write_tokens = (target.cache_write_tokens ?? 0) + (next.cache_write_tokens ?? 0);
}

async function runSearchCall(
  options: TurnDriverOptions,
  rawArgs: unknown,
  modelMessages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }>,
  aggregate: AgentUsage,
): Promise<
  | { kind: 'ok' }
  | { kind: 'failed'; code: AgentErrorCode; retryable: boolean }
  | { kind: 'aborted' }
> {
  const verdict = options.policy.evaluate(rawArgs);
  if (!verdict.ok) {
    return { kind: 'failed', code: verdict.code, retryable: false };
  }
  aggregate.search_calls += 1;
  emit(options, { type: 'web_search.started', query_count: verdict.queries.length });
  const allResults: SearxngResult[] = [];
  const seen = new Set<string>();
  let searchFailed = false;
  for (const query of verdict.queries) {
    if (options.signal.aborted) return { kind: 'aborted' };
    try {
      const results = await options.searxng.search({
        query,
        maxResults: verdict.maxResults,
        signal: options.signal,
      });
      // Late search results that land after abort are discarded: no
      // web_search.completed, no tool result, no extra model round.
      if (options.signal.aborted) return { kind: 'aborted' };
      for (const result of results) {
        if (seen.has(result.url)) continue;
        seen.add(result.url);
        allResults.push(result);
      }
    } catch {
      if (options.signal.aborted) return { kind: 'aborted' };
      searchFailed = true;
      break;
    }
  }
  if (searchFailed) {
    return { kind: 'failed', code: 'agent_search_failed', retryable: true };
  }
  const sources: AgentHistorySource[] = allResults
    .slice(0, AGENT_MAX_HISTORY_SOURCES)
    .map((result) => ({ id: result.id, title: result.title, url: result.url }));
  const outputBytes = Buffer.byteLength(
    allResults.map((r) => `${r.title}\n${r.url}\n${r.snippet}`).join('\n'),
    'utf8',
  );
  if (!options.policy.recordOutputBytes(outputBytes)) {
    return { kind: 'failed', code: 'agent_search_failed', retryable: false };
  }
  emit(options, { type: 'web_search.completed', result_count: sources.length, sources });
  const toolResultText = allResults.length === 0
    ? 'Search returned no results.'
    : allResults.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`).join('\n\n');
  modelMessages.push({ role: 'assistant', content: `\`\`\`web_search\n${toolResultText}\n\`\`\`` });
  return { kind: 'ok' };
}

function redactMessage(err: unknown): string {
  // Delegate to the central log/error redaction so provider errors that embed
  // raw credentials (`key sk-secret-...`) can never leak to the wire.
  return redactErrorMessage(err);
}

// Re-export for callers that need the canonical type name.
export type { CanonicalContext };
