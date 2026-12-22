/**
 * Real Pi `AgentSession` runtime (review item #1: replace the hand-written
 * tool loop with a genuine `AgentSession` + pi-web-access).
 *
 * Each accepted turn builds one request-scoped in-memory session:
 *
 *  1. a fresh `SessionManager.inMemory()` seeded from the driver's canonical
 *     messages plus the replacement checkpoint (`seedPiSession`);
 *  2. a `DefaultResourceLoader` that loads only pi-web-access (the pinned
 *     `web_search` provider) plus the Hub-owned fail-closed policy extension;
 *  3. a Pi `AgentSession` whose strict effective tool allowlist is exactly
 *     `web_search`; and
 *  4. one `prompt()` call that runs the whole bounded tool loop inside Pi
 *     (pi-web-access executes the real SearXNG search and feeds the native
 *     tool-result back to the model), then disposes the session in `finally`.
 *
 * The driver never executes its own search path here: `streamRound` returns no
 * `toolCalls`, so `runAgentTurn`'s hand-written SearXNG loop stays dormant for
 * the real runtime (proved by tests with a "must not search" stub).
 *
 * Only mapped public events are forwarded: streaming text deltas, the bounded
 * safe-source union for each search, and a snake_case aggregate usage record.
 * Unknown Pi events are never forwarded raw.
 */

import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import {
  DefaultResourceLoader,
  SettingsManager,
  SessionManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import {
  AGENT_MAX_HISTORY_SOURCES,
  AGENT_MAX_SOURCE_FIELD_BYTES,
  type AgentContextCheckpoint,
  type AgentErrorCode,
  type AgentHistorySource,
  type AgentUsage,
  type AgentUserContent,
  type TurnEvent,
} from './contract.js';
import {
  createPiRuntimeAdapter,
  imagesFromContent,
  seedPiSession,
  textFromUserContent,
  type ModelRuntimeAdapter,
  type PiModelRef,
} from './piAdapter.js';
import { DEFAULT_SEARCH_LIMITS, SearchPolicySession, SEARCH_TOOL_NAME } from './policy.js';
import { createHubPolicyExtensionFactory, type HubPolicyExtensionHooks } from './policyExtension.js';
import { normalizeResultUrl, sourceIdForUrl } from './searxng.js';
import type { ModelExecutor, ModelRoundResult, RuntimeEndpoint, WebSearchToolDef } from './turnDriver.js';

const require = createRequire(import.meta.url);

/** Absolute path to the pinned pi-web-access package (works in the container tree). */
function piWebAccessPackagePath(): string {
  try {
    return dirname(require.resolve('pi-web-access/package.json'));
  } catch {
    // The workspace package's own node_modules is a fallback for out-of-image runs.
    return resolve(process.cwd(), 'node_modules/pi-web-access');
  }
}

/**
 * Per-turn runtime inputs. `runtime` is a fresh request-scoped
 * `ModelRuntimeAdapter` (review item #2: independent runtime/provider per
 * request), `policy` is the request-scoped `SearchPolicySession`.
 */
export interface AgentSessionRuntimeDeps {
  runtime: ModelRuntimeAdapter;
  policy: SearchPolicySession;
  /** Optional observability hooks (used by admin preflight). */
  hooks?: HubPolicyExtensionHooks;
}

/** Parse one pi-web-access `Source: Title (URL)` result line. */
function parseSourceLine(line: string): { title: string; url: string } | null {
  const match = /^Source:\s*(.*?)\s*\(([^)]+)\)\s*$/.exec(line.trim());
  if (!match) return null;
  const title = match[1].trim();
  const url = match[2].trim();
  if (!title || !url) return null;
  return { title, url };
}

interface SessionEvent {
  type?: string;
  /** Unique id of the tool call (paired on execution_end for approved searches). */
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  isError?: boolean;
  result?: { content?: Array<{ type?: string; text?: string }>; details?: unknown };
  message?: {
    role?: string;
    stopReason?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
    };
    content?: Array<{ type?: string; text?: string }>;
  };
  assistantMessageEvent?: { type?: string; text?: string; delta?: string; content?: string };
  [key: string]: unknown;
}

interface SessionState {
  modelRounds: number;
  searchCalls: number;
  /**
   * Policy-approved searches that started but have not emitted their matching
   * execution-end. Kept as a toolCallId set (not a counter) so parallel
   * batches pair each end with its own approved call: a blocked call's end
   * (emitted for its error body) can no longer consume an approved slot or
   * emit a spurious `web_search.completed`.
   */
  approvedSearchIds: Set<string>;
  outDelta: string[];
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number };
  stopReason: string | undefined;
  /** First fatal error seen inside the Pi loop; the turn must explicitly fail. */
  failureCode: AgentErrorCode | null;
  /** Provider error text carried by the failing terminal assistant message. */
  failureMessage: string | null;
  /** Wall clock of the latest assistant `message_start`; null between rounds. */
  assistantStartAtMs: number | null;
  /** Bridge-measured wall duration (ms) of the last complete final-round pair. */
  finalRoundMs: number | null;
  /** `output` tokens reported with the last complete final-round pair. */
  finalRoundOutputTokens: number | null;
}

function createSessionState(): SessionState {
  return {
    modelRounds: 0,
    searchCalls: 0,
    approvedSearchIds: new Set(),
    outDelta: [],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
    stopReason: undefined,
    failureCode: null,
    failureMessage: null,
    assistantStartAtMs: null,
    finalRoundMs: null,
    finalRoundOutputTokens: null,
  };
}

let stateSeq = 0;
function sessionStateId(): string {
  stateSeq += 1;
  return `${Date.now().toString(36)}-${stateSeq.toString(36)}`;
}

/**
 * Extract the bounded first-seen union of safe public source URLs from a
 * pi-web-access result body. Only URLs that pass the Hub's own safety
 * predicate are kept (defense-in-depth against SSRF / private names); unsafe
 * entries are dropped and never reach the model or the browser.
 */
function extractSafeSources(text: string): AgentHistorySource[] {
  const sources: AgentHistorySource[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    if (sources.length >= AGENT_MAX_HISTORY_SOURCES) break;
    const parsed = parseSourceLine(line);
    if (!parsed) continue;
    const url = normalizeResultUrl(parsed.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    sources.push({
      id: sourceIdForUrl(url),
      title: truncateUtf8(parsed.title, AGENT_MAX_SOURCE_FIELD_BYTES),
      url: truncateUtf8(url, AGENT_MAX_SOURCE_FIELD_BYTES),
    });
  }
  return sources;
}

/** Truncate a field to a byte budget without splitting a UTF-8 sequence. */
function truncateUtf8(value: string, maxBytes: number): string {
  let end = value.length;
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > maxBytes) end -= 1;
  return value.slice(0, end);
}

/**
 * Real `ModelExecutor` over the Pi SDK `AgentSession` + pi-web-access. One
 * `streamRound` call is one complete browser turn: Pi runs the internal
 * tool loop (potentially several vLLM requests) and the runtime maps the
 * resulting events onto the public SSE surface.
 */
export class PiAgentSessionRuntime implements ModelExecutor {
  private disposed = false;

  constructor(private readonly deps: AgentSessionRuntimeDeps) {}

  /**
   * Release the request-scoped provider registry after the session ends. The
   * dispose is latched so a late or repeated call from route cleanup can never
   * double-dispose the shared runtime/provider registry (review item: repeated
   * cleanup must be harmless and must not hide the original model error).
   */
  dispose(): void | Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    return this.deps.runtime.dispose?.();
  }

  async streamRound(opts: {
    endpoint: RuntimeEndpoint;
    system: string;
    messages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }>;
    checkpoint?: AgentContextCheckpoint;
    tool: WebSearchToolDef | null;
    reasoning?: string;
    signal: AbortSignal;
    emit?: (event: TurnEvent) => void;
  }): Promise<ModelRoundResult> {
    const model = this.deps.runtime.getModel(opts.endpoint);
    if (!model) throw new Error('agent_model_not_supported');

    const modelRef: PiModelRef = { api: model.api, provider: model.provider, modelId: model.id };
    const emit = opts.emit ?? (() => undefined);

    // Fresh in-memory session for exactly this turn, sharing the deterministic
    // seed built from the driver's canonical context. The final input is left
    // for `AgentSession.prompt()` so it is never seeded twice.
    const sessionManager = SessionManager.inMemory('/');
    seedPiSession({
      messages: opts.messages,
      checkpoint: opts.checkpoint,
      model: modelRef,
      sessionManager,
      includeInput: false,
    });

    const state = createSessionState();

    // A request-scoped scratch dir on the writable tmpfs. The production image
    // points PI_CODING_AGENT_DIR at the same writable /tmp/pi-agent and the
    // Docker entrypoint materializes web-search.json there on container start.
    const scratchDir = join(tmpdir(), 'pi-agent', sessionStateId());
    mkdirSync(scratchDir, { recursive: true });

    let session: SessionLike | undefined;
    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      try {
        session?.dispose();
      } catch {
        // Disposal is best-effort.
      }
    };

    try {
      const settings = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const cwd = process.cwd();
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: scratchDir,
        settingsManager: settings,
        additionalExtensionPaths: [piWebAccessPackagePath()],
        extensionFactories: [
          createHubPolicyExtensionFactory(this.deps.policy, {
            system: opts.system,
            apiEndpoint: opts.endpoint.apiEndpoint,
            provider: opts.endpoint.provider,
            reasoning: opts.reasoning,
            reasoningOffMode: opts.endpoint.reasoningOffMode,
            ...(this.deps.hooks ?? {}),
            // web_search.started carries the policy-APPROVED query count: by
            // the time the tool_call hook runs the call is already evaluated
            // and the query list clamped, so public metadata never claims more
            // searches than will execute. The Pi loop emits
            // tool_execution_start BEFORE the approval hook, so the public
            // started event must originate here rather than at that loop event.
            onSearchStart: (opts) => {
              state.searchCalls += 1;
              state.approvedSearchIds.add(opts.toolCallId);
              emit({ type: 'web_search.started', query_count: opts.queryCount });
              this.deps.hooks?.onSearchStart?.(opts);
            },
          }),
        ],
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        noContextFiles: true,
        // Load ONLY the explicit pi-web-access path + the Hub policy extension;
        // never auto-discover project/user extensions (review item #7).
        noExtensions: true,
      });
      await loader.reload();

      const created = await createAgentSession({
        cwd,
        agentDir: scratchDir,
        modelRuntime: this.deps.runtime.runtime,
        model: model as never,
        thinkingLevel: 'off',
        noTools: 'all',
        tools: ['web_search'],
        resourceLoader: loader,
        sessionManager,
        settingsManager: settings,
      });
      session = created.session as SessionLike;

      const unsubscribe = session.subscribe((event: SessionEvent) => {
        handleEvent(this.deps, state, event, emit, () => {
          try {
            session?.abort();
          } catch {
            // Abort is best-effort; the prompt settles via rejection.
          }
        });
      });
      const onAbort = (): void => {
        try {
          session?.abort();
        } catch {
          // Abort is best-effort; the prompt settles via rejection.
        }
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });

      try {
        const input = opts.messages[opts.messages.length - 1]?.content ?? '';
        await session.prompt(textFromUserContent(input), {
          expandPromptTemplates: false,
          images: imagesFromContent(input).map((part) => ({
            type: 'image',
            data: part.data,
            mimeType: part.mediaType,
          })),
        });
        // A late success that settles right after the signal was aborted must
        // never report a green ok or emit usage/completion: abort wins over
        // any late model result (review item: no success after abort/deadline).
        if (opts.signal.aborted) return { status: 'aborted', usage: stateUsage(state) };
        const afterPrompt = terminalFailure(this.deps.policy, state);
        if (afterPrompt) {
          return { status: 'failed', errorCode: afterPrompt, errorMessage: state.failureMessage ?? undefined, usage: stateUsage(state) };
        }
        return {
          status: 'ok',
          textDelta: undefined,
          usage: stateUsage(state),
          stopReason: state.stopReason ?? 'stop',
        };
      } catch (err) {
        if (opts.signal.aborted) return { status: 'aborted', usage: stateUsage(state) };
        const afterThrow = terminalFailure(this.deps.policy, state);
        if (afterThrow) {
          return { status: 'failed', errorCode: afterThrow, errorMessage: state.failureMessage ?? undefined, usage: stateUsage(state) };
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        opts.signal.removeEventListener('abort', onAbort);
        unsubscribe();
        dispose();
      }
    } finally {
      dispose();
      // The request-scoped scratch dir never survives a turn (review item:
      // "temp dir not deleted" clean-up).
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on the bounded tmpfs.
      }
    }
  }
}

/**
 * First fatal failure for the turn. The policy extension records the most
 * precise code (e.g. `agent_invalid_request` for a blocked/unknown tool call),
 * while the loop boundary records generic loop/transport codes. Prefer the
 * policy code so a precise rejection is never masked by a later generic
 * `agent_search_failed`/`agent_timeout` observation of the same turn.
 */
function terminalFailure(policy: SearchPolicySession, state: SessionState): AgentErrorCode | null {
  return policy.failureCode ?? state.failureCode;
}

/** Structural subset of the Pi AgentSession surface used by the runtime. */
interface SessionLike {
  subscribe(listener: (event: SessionEvent) => void): () => void;
  prompt(
    text: string,
    options?: { expandPromptTemplates?: boolean; images?: Array<Record<string, unknown>> },
  ): Promise<unknown>;
  abort(): void;
  dispose(): void;
}

function handleEvent(
  deps: AgentSessionRuntimeDeps,
  state: SessionState,
  event: SessionEvent,
  emit: (e: TurnEvent) => void,
  abort: () => void,
): void {
  if (event.type === 'message_start' && event.message?.role === 'assistant') {
    // Round start for the decode window (spec 22 "Stream"): the SDK fires one
    // message_start per assistant model round at its first streamed event,
    // even when the round only asks for tool calls. Measuring start → end
    // bridge-side captures any non-visible reasoning inside that round.
    state.assistantStartAtMs = Date.now();
    return;
  }
  if (event.type === 'message_update') {
    const update = event.assistantMessageEvent;
    // pi-ai streams text chunks as `text_delta` with the fragment on `delta`.
    if (update && update.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
      state.outDelta.push(update.delta);
      emit({ type: 'output_text.delta', text: update.delta });
    }
    return;
  }
  if (event.type === 'message_end' && event.message?.role === 'assistant') {
    state.modelRounds += 1;
    // Enforce the per-turn model/tool round cap INSIDE the Pi internal loop
    // (review item #3): one AgentSession.prompt() runs many internal vLLM
    // rounds, so counting driver streamRound() calls alone cannot cap it.
    if (state.modelRounds > deps.policy.limits.maxToolRounds && state.failureCode === null) {
      state.failureCode = 'agent_timeout';
      abort();
    }
    const usage = event.message.usage;
    if (usage) {
      state.usage.input_tokens = (state.usage.input_tokens ?? 0) + (usage.input ?? 0);
      state.usage.output_tokens = (state.usage.output_tokens ?? 0) + (usage.output ?? 0);
      state.usage.cache_read_tokens = (state.usage.cache_read_tokens ?? 0) + (usage.cacheRead ?? 0);
      state.usage.cache_write_tokens = (state.usage.cache_write_tokens ?? 0) + (usage.cacheWrite ?? 0);
    }
    // pi-agent-core supplies EMPTY_USAGE when the provider emitted no usage
    // chunk. A zero output count is therefore not evidence of per-call usage;
    // clear both fields so a previous round can never be paired with this
    // round's timing window (spec 22/48).
    const perCallOutput = usage?.output;
    const hasPerCallUsage = typeof perCallOutput === 'number' && perCallOutput > 0;
    if (hasPerCallUsage && state.assistantStartAtMs !== null) {
      state.finalRoundMs = Math.max(0, Date.now() - state.assistantStartAtMs);
      state.finalRoundOutputTokens = perCallOutput;
    } else {
      state.finalRoundMs = null;
      state.finalRoundOutputTokens = null;
    }
    state.assistantStartAtMs = null;
    if (event.message.stopReason) state.stopReason = event.message.stopReason;
    // Pi resolves prompt() after many provider/API errors instead of throwing.
    // A native error message must not become an empty successful Chat turn.
    if (event.message.stopReason === 'error' && state.failureCode === null) {
      state.failureCode = 'agent_runtime_unavailable';
      // pi-ai surfaces the provider error text on the terminal message; keep
      // it so the driver's response.failed can carry the real reason.
      const providerError = (event.message as { errorMessage?: unknown }).errorMessage;
      if (typeof providerError === 'string' && providerError.length > 0) {
        state.failureMessage = providerError;
      }
    }
    // Fallback for providers that deliver the whole answer in the terminal
    // message instead of streaming text deltas: still surface the final text.
    if (
      event.message.stopReason === 'stop' &&
      state.outDelta.length === 0 &&
      Array.isArray(event.message.content)
    ) {
      const finalText = event.message.content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
      if (finalText) {
        state.outDelta.push(finalText);
        emit({ type: 'output_text.delta', text: finalText });
      }
    }
    return;
  }
  if (event.type === 'tool_execution_start' && event.toolName === 'web_search') {
    // Enforce the round cap BEFORE the NEXT model request fires (review round
    // 3, finding #2): at tool_execution_start the model has just finished its
    // `modelRounds`-th round and is asking to run another web_search. If we
    // are AT the cap, executing this tool would inevitably force a follow-up
    // model request beyond the cap; abort right here so the model never sees
    // request N+1 (the message_end backstop below stays as defense in depth).
    if (state.modelRounds >= deps.policy.limits.maxToolRounds && state.failureCode === null) {
      state.failureCode = 'agent_timeout';
      abort();
    }
    return;
  }
  if (event.type === 'tool_execution_end' && event.toolName === 'web_search') {
    // Pi emits a raw execution-end event for EVERY tool call in a batch,
    // including calls the Hub policy blocked before execution -- and in
    // parallel batches a blocked call's end lands right in the middle of the
    // approved calls' ends. Only an end carrying a policy-approved
    // toolCallId may be paired with public completion/accounting; any other
    // id (blocked, unknown, missing) must emit nothing, because the policy
    // already recorded the precise failure code for the blocked call.
    const searchId = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
    if (!searchId || !state.approvedSearchIds.has(searchId)) return;
    state.approvedSearchIds.delete(searchId);
    const text = resultText(event.result);
    const details = event.result?.details as
      | { successfulQueries?: number; queryCount?: number }
      | undefined;
    // Fail closed on transport certainty (review round 3, finding #1): ANY
    // attempted query that did not fully succeed fails the turn -- including a
    // partial failure where one query returned results and another hit a
    // transport error. Missing/anomalous metadata is also treated as a failure
    // so a masked, truncated, or masquerading result body can never turn green.
    const hasSearchMetadata =
      typeof details?.queryCount === 'number' &&
      details.queryCount > 0 &&
      typeof details?.successfulQueries === 'number';
    const transportFailed = hasSearchMetadata
      ? details!.successfulQueries !== details!.queryCount
      : true;
    const contentFailed = text.trim().startsWith('Error:');
    // The SDK's ToolExecutionEnd result may carry `isError` set by the
    // tool_result hook (the structural subset above only types content/details).
    const resultIsError = (event.result as { isError?: boolean } | undefined)?.isError === true;
    const markedError = event.isError === true || resultIsError;
    if (
      (markedError || transportFailed || contentFailed) &&
      state.failureCode === null &&
      deps.policy.failureCode === null
    ) {
      // A search was attempted but the transport/deadline path failed: the
      // turn must explicitly fail, never return a green ok (review #2). A
      // policy-level failure already recorded the more precise code, so do not
      // replace it with the generic transport code.
      state.failureCode = 'agent_search_failed';
    }
    const sources = extractSafeSources(text);
    emit({
      type: 'web_search.completed',
      result_count: sources.length,
      sources,
    });
    deps.hooks?.onSearchResult?.({ resultCount: sources.length, sources });
  }
}

/** Join all text parts of a tool result body. */
function resultText(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)
    ?.content;
  return (content ?? [])
    .filter((part): part is { type: string; text: string } => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function stateUsage(state: SessionState): AgentUsage {
  return {
    ...state.usage,
    model_calls: state.modelRounds,
    search_calls: state.searchCalls,
    ...(state.finalRoundOutputTokens !== null && state.finalRoundMs !== null
      ? {
          final_call_output_tokens: state.finalRoundOutputTokens,
          final_call_duration_ms: state.finalRoundMs,
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// SDK probe (bridge startup + per-model admin preflight; review #6 / round 3)
// ---------------------------------------------------------------------------

export interface PiSdkProbeResult {
  /** True when a real AgentSession could be created and disposed. */
  ok: boolean;
  /**
   * Effective tool allowlist the bridge actually exposes. Read back from the
   * constructed session via `getActiveToolNames()`, never a hard-coded sibling
   * constant (review round 3, finding #3), so /health reflects the real
   * pi-web-access + Hub policy registration.
   */
  tools: readonly string[];
  /** Every tool pi-web-access registered on the resource loader (diagnostic). */
  registeredTools: readonly string[];
  error?: string;
}

/** One concrete Agent endpoint to build/dispose a probe session against. */
export interface PiSdkProbeEndpoint {
  apiEndpoint?: import('./contract.js').AgentApiEndpoint;
  baseUrl: string;
  model: string;
  apiKey: string;
  supportsImages: boolean;
}

/** Low-level probe options; the extension-path list is a fail-closed test seam. */
interface PiSdkProbeRunOptions {
  endpoint: RuntimeEndpoint;
  /** Extension source paths to load ([] loads none; the allowlist must still be web_search). */
  extensionPaths: string[];
  /** Provider the probe's policy session pins to (defaults to searxng). */
  searchProvider?: string;
}

/**
 * Build and dispose a real `AgentSession` for an arbitrary endpoint without
 * ever prompting the model, then dispose it. Construction registers the
 * endpoint's credential on a fresh request-scoped runtime exactly like a
 * per-turn session; no `prompt()` is ever called, so no model request fires.
 *
 * Fail-closed contract (review round 3, finding #3):
 *  - any extension load error fails the probe;
 *  - the effective allowlist must be exactly `['web_search']`; an empty or
 *    divergent allowlist (e.g. pi-web-access not registered) fails the probe.
 */
async function probePiSession(opts: PiSdkProbeRunOptions): Promise<PiSdkProbeResult> {
  const probeScratch = join(tmpdir(), 'pi-agent', `probe-${sessionStateId()}`);
  mkdirSync(probeScratch, { recursive: true });
  let runtime: ModelRuntimeAdapter | undefined;
  let session: SessionLike | undefined;
  try {
    runtime = await createPiRuntimeAdapter();
    const probeModel = runtime.getModel(opts.endpoint);
    if (!probeModel) {
      return { ok: false, tools: [], registeredTools: [], error: 'sdk probe could not resolve the Agent model' };
    }
    const sessionManager = SessionManager.inMemory('/');
    seedPiSession({
      messages: [{ role: 'user', content: 'probe' }],
      model: { api: probeModel.api, provider: probeModel.provider, modelId: probeModel.id },
      sessionManager,
      includeInput: false,
    });
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: probeScratch,
      settingsManager: settings,
      additionalExtensionPaths: opts.extensionPaths,
      extensionFactories: [
        createHubPolicyExtensionFactory(new SearchPolicySession(DEFAULT_SEARCH_LIMITS, opts.searchProvider ?? 'searxng')),
      ],
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      // Load ONLY the explicit pi-web-access path(s) + the Hub policy
      // extension; never auto-discover project/user extensions (review #7).
      noExtensions: true,
    });
    await loader.reload();
    const loadResult = loader.getExtensions();
    const registeredTools = [
      ...new Set(loadResult.extensions.flatMap((extension) => [...extension.tools.keys()])),
    ];
    // Fail closed on extension load errors instead of silently continuing with
    // a partial tool set (review round 3, finding #3).
    if (loadResult.errors.length > 0) {
      return {
        ok: false,
        tools: [],
        registeredTools,
        error: `extension load failed: ${loadResult.errors.map((e) => e.error).join('; ')}`,
      };
    }
    const created = await createAgentSession({
      cwd: process.cwd(),
      agentDir: probeScratch,
      modelRuntime: runtime.runtime,
      model: probeModel as never,
      thinkingLevel: 'off',
      noTools: 'all',
      tools: [SEARCH_TOOL_NAME],
      resourceLoader: loader,
      sessionManager,
      settingsManager: settings,
    });
    session = created.session as SessionLike;
    // The REAL effective allowlist, read back from the constructed session
    // (review round 3, finding #3): `setActiveToolsByName` drops any name that
    // is not in the tool registry, so with pi-web-access missing this comes
    // back empty and the probe fails closed.
    const activeTools = [...created.session.getActiveToolNames()];
    const healthy = activeTools.length === 1 && activeTools[0] === SEARCH_TOOL_NAME;
    if (!healthy) {
      return {
        ok: false,
        tools: activeTools,
        registeredTools,
        error: `effective tool allowlist must be exactly ['${SEARCH_TOOL_NAME}']; got ${JSON.stringify(activeTools)}`,
      };
    }
    return { ok: true, tools: activeTools, registeredTools };
  } catch (error) {
    return {
      ok: false,
      tools: [],
      registeredTools: [],
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      session?.dispose();
    } catch {
      // Best-effort cleanup if session construction completed partially.
    }
    try {
      runtime?.dispose();
    } catch {
      // Best-effort cleanup; probe failures must not leak provider state.
    }
    // The probe's request-scoped scratch dir never survives.
    try {
      rmSync(probeScratch, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on the bounded tmpfs.
    }
  }
}

/**
 * Probe one concrete Agent endpoint: builds and disposes a real
 * `AgentSession` that resolves the SELECTED model on a fresh request-scoped
 * runtime, with no `prompt()` so no model request is ever sent. Used by the
 * Hub preflight SDK node (review round 3, finding #4: prove the selected
 * eligible Agent model can construct/dispose an AgentSession, not the
 * placeholder startup endpoint).
 */
export async function probePiSdkWith(
  endpoint: PiSdkProbeEndpoint,
  probeOptions: { searchProvider?: string } = {},
): Promise<PiSdkProbeResult> {
  return probePiSession({
    endpoint: {
      baseUrl: endpoint.baseUrl,
      apiEndpoint: endpoint.apiEndpoint,
      model: endpoint.model,
      apiKey: endpoint.apiKey,
      supportsImages: endpoint.supportsImages,
    },
    extensionPaths: [piWebAccessPackagePath()],
    searchProvider: probeOptions.searchProvider,
  });
}

/**
 * Low-level probe over an explicit extension-path set (fail-closed test seam).
 */
export async function runPiSdkProbe(opts: {
  endpoint: RuntimeEndpoint;
  extensionPaths: string[];
}): Promise<PiSdkProbeResult> {
  return probePiSession(opts);
}

/**
 * Prove at bridge startup that the pinned SDK can actually build and dispose a
 * real `AgentSession` with pi-web-access + the Hub policy extension (review
 * item #6: the old preflight only picked a catalog model). A placeholder
 * loopback endpoint is registered in a fresh discarded runtime so model
 * resolution is exercised synchronously; the session is never prompted, so no
 * network I/O happens here. The per-turn and per-model Hub probe paths are the
 * real enforcement; this probe only makes the SDK/loader/session lifecycle
 * observable to the Hub on /health.
 */
export async function createPiSdkProbe(probeOptions: { searchProvider?: string } = {}): Promise<PiSdkProbeResult> {
  return probePiSession({
    endpoint: {
      baseUrl: 'http://127.0.0.1:1',
      model: 'sdk-probe-model',
      apiKey: 'sdk-probe-key',
      supportsImages: false,
    },
    extensionPaths: [piWebAccessPackagePath()],
    searchProvider: probeOptions.searchProvider,
  });
}
