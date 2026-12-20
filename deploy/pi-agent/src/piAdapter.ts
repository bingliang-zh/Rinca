/**
 * Real Pi-runtime adapter (spec 22 "Pi SDK and Model Contract").
 *
 * Implements the driver's `ModelExecutor` and `CompactionExecutor` seams over
 * the pinned Pi SDK. Deterministic session seeding is exercised against the
 * real `SessionManager`/`convertToLlm`; the only seam is `PiRuntime` (the real
 * `ModelRuntime` satisfies it structurally) so network-bound completion can be
 * stubbed in unit tests.
 *
 * The adapter never launches `pi --mode rpc`, opens a native session file, or
 * writes to the container filesystem: sessions are `SessionManager.inMemory()`.
 */

import { createHash } from 'node:crypto';
import {
  ModelRuntime,
  SessionManager,
  convertToLlm,
} from '@earendil-works/pi-coding-agent';
import type {
  CompactionExecutor,
  ModelExecutor,
  ModelRoundResult,
  RuntimeEndpoint,
  WebSearchToolDef,
} from './turnDriver.js';
import {
  AGENT_MAX_COMPACTION_SUMMARY_TOKENS,
  type AgentContextCheckpoint,
  type AgentImagePart,
  type AgentUsage,
  type AgentUserContent,
} from './contract.js';
import { SUMMARIZATION_SYSTEM_PROMPT } from './prompts.js';

// ---------------------------------------------------------------------------
// pi-ai concrete types are not directly resolvable from this workspace package
// under NodeNext, so derive the exact shapes structurally from the SDK.
// ---------------------------------------------------------------------------

type CompleteSimpleFn = ModelRuntime['completeSimple'];
/** Concrete `Model<Api>` as accepted by `completeSimple`. */
export type PiModel = Parameters<CompleteSimpleFn>[0];
/** Concrete `Context` (systemPrompt + messages + tools). */
export type PiContext = Parameters<CompleteSimpleFn>[1];
/** Concrete `ModelsSimpleStreamOptions`. */
export type PiCompleteOptions = Parameters<CompleteSimpleFn>[2];
/** Concrete `AssistantMessage` returned by a completion. */
export type PiAssistantMessage = Awaited<ReturnType<CompleteSimpleFn>>;
/** Concrete pi-ai `Usage`. */
export type PiUsage = PiAssistantMessage['usage'];
/** Union accepted by `SessionManager.appendMessage`. */
type PiMessage = Parameters<SessionManager['appendMessage']>[0];
type PiUserMessage = Extract<PiMessage, { role: 'user' }>;
type PiUserContentPart = Extract<NonNullable<PiUserMessage['content']>, Array<unknown>>[number];
/** Concrete LLM-friendly message produced by `convertToLlm`. */
type LlmMessage = ReturnType<typeof convertToLlm>[number];

/** Zero usage/cost for synthetic assistant history entries. */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies PiUsage;

/** Hub-side provider namespace for a resolved OpenAI-compatible endpoint. */
export const HUB_PROVIDER_ID = 'self-host';
/**
 * Hash length for per-endpoint provider ids. Each distinct upstream endpoint
 * (base URL + credential + model) is registered under its own provider id so
 * concurrent turns can never cross endpoint or API-key state (review item #2).
 */
const PROVIDER_ID_HASH_BYTES = 10;
const NATIVE_APIS = { '/chat/completions': 'openai-completions', '/responses': 'openai-responses', '/messages': 'anthropic-messages' } as const;
/**
 * Placeholder registered for credential-free self-host endpoints. pi-ai's
 * OpenAI-compatible client hard-requires a non-empty apiKey
 * (`getClientApiKey` in openai-completions throws `No API key for provider`
 * otherwise, even with `authHeader: false`). An empty resolved Hub key is
 * therefore registered under this fixed placeholder; `authHeader` stays false
 * for those endpoints so the placeholder is only ever emitted as the OpenAI
 * SDK's default `Authorization: Bearer <placeholder>` header, which
 * credential-free local vLLM servers ignore.
 */
const CREDENTIAL_FREE_API_KEY = 'unused';

// ---------------------------------------------------------------------------
// Runtime seam
// ---------------------------------------------------------------------------

export interface PiRuntime {
  /** Resolve (and materialize) the Pi model for the resolved endpoint. */
  getModel(endpoint: RuntimeEndpoint): PiModel | undefined;
  completeSimple(
    model: PiModel,
    context: PiContext,
    options?: PiCompleteOptions,
  ): Promise<PiAssistantMessage>;
  /** Release providers registered in this request-scoped runtime. */
  dispose?: () => void | Promise<void>;
}

/**
 * Model identity copied into synthetic assistant history entries. `api`,
 * `provider`, and `model` come from the exact resolved model so Pi never treats
 * validator-owned history as output of a different model.
 */
export interface PiModelRef {
  api: PiModel['api'];
  provider: PiModel['provider'];
  modelId: PiModel['id'];
}

// ---------------------------------------------------------------------------
// Deterministic session seeding
// ---------------------------------------------------------------------------

export interface SeedPiSessionOptions {
  /** Flattened model messages: [checkpoint summary?, retained tail..., input]. */
  messages: Array<{ role: 'user' | 'assistant'; content: AgentUserContent }>;
  /** Replacement checkpoint when compaction ran this turn. */
  checkpoint?: AgentContextCheckpoint;
  model: PiModelRef;
  /**
   * Reuse an existing in-memory session instead of creating one. Used by the
   * AgentSession runtime so the seeded conversation and the AgentSession share
   * the same `SessionManager`.
   */
  sessionManager?: SessionManager;
  /**
   * When false, the final user input is not appended to the session; the caller
   * submits it through `AgentSession.prompt()` so the same input is not seeded
   * twice. Defaults to true (the `completeSimple` path seeds the full context
   * including the input).
   */
  includeInput?: boolean;
}

export interface SeededPiConversation {
  session: SessionManager;
  /** Deterministic, metadata-free LLM messages in exact model order. */
  llmMessages: LlmMessage[];
  /** First retained-tail session entry id used as the compaction anchor. */
  compactionFirstKeptEntryId: string | undefined;
}

function toPiUserContent(content: AgentUserContent): PiUserMessage['content'] {
  if (typeof content === 'string') return content;
  return content.map((part): PiUserContentPart => (
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image', data: part.data, mimeType: part.mediaType }
  ));
}

function syntheticUser(content: AgentUserContent, timestamp: number): PiContext['messages'][number] {
  return { role: 'user', content: toPiUserContent(content), timestamp };
}

export function imagesFromContent(content: AgentUserContent): AgentImagePart[] {
  if (typeof content === 'string') return [];
  return content
    .filter((part): part is AgentImagePart => part.type === 'image');
}

/** Text-only form used by compaction summaries and legacy callers. */
export function textFromUserContent(content: AgentUserContent): string {
  if (typeof content === 'string') return content;
  return content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function syntheticAssistant(content: string, timestamp: number, model: PiModelRef): PiContext['messages'][number] {
  return {
    role: 'assistant',
    content: content ? [{ type: 'text', text: content }] : [],
    api: model.api,
    provider: model.provider,
    model: model.modelId,
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp,
  };
}

/**
 * Build a fresh in-memory Pi session for one model round from the flattened
 * canonical messages. With a checkpoint, the summary is seeded through Pi's
 * compaction-summary message path (rendered as an earlier-conversation summary
 * before the retained tail); without one, messages are plain user/assistant
 * entries. All synthetic timestamps are deterministic monotonic ordinals, never
 * wall-clock time. The session is ephemeral and discarded after the round.
 */
export function seedPiSession(opts: SeedPiSessionOptions): SeededPiConversation {
  const { messages, checkpoint, model } = opts;
  if (messages.length < 1) throw new Error('agent_invalid_request');
  const input = messages[messages.length - 1];
  if (input.role !== 'user') throw new Error('agent_invalid_request');

  let tailStart = 0;
  if (checkpoint) {
    // A replacement checkpoint requires the summary to be the first message.
    if (messages.length < 2 || messages[0].role !== 'assistant') {
      throw new Error('agent_invalid_request');
    }
    tailStart = 1;
  }
  // The tail always excludes the final input message: the default path appends
  // it as the closing user entry, and `includeInput:false` leaves it for the
  // caller to submit via `AgentSession.prompt()`.
  const tail = messages.slice(tailStart, -1);

  const session = opts.sessionManager ?? SessionManager.inMemory('/');
  const appendedIds: string[] = [];
  let ordinal = 0;
  for (const message of tail) {
    const entry =
      message.role === 'user'
        ? syntheticUser(message.content, ordinal)
        : syntheticAssistant(textFromUserContent(message.content), ordinal, model);
    appendedIds.push(session.appendMessage(entry));
    ordinal += 1;
  }

  let compactionFirstKeptEntryId: string | undefined;
  if (checkpoint && appendedIds.length > 0) {
    compactionFirstKeptEntryId = appendedIds[0];
    session.appendCompaction(checkpoint.summary, compactionFirstKeptEntryId, 0);
  } else if (checkpoint) {
    // Degenerate (unreachable from the driver): no retained tail, so seed the
    // summary as a plain assistant message before the input.
    session.appendMessage(syntheticAssistant(checkpoint.summary, -1, model));
  }

  if (opts.includeInput !== false) {
    session.appendMessage(syntheticUser(input.content, ordinal));
  }
  const llmMessages = convertToLlm(session.buildSessionContext().messages);
  return { session, llmMessages, compactionFirstKeptEntryId };
}

// ---------------------------------------------------------------------------
// Tool mapping
// ---------------------------------------------------------------------------

function toPiTool(tool: WebSearchToolDef): NonNullable<PiContext['tools']>[number] {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as NonNullable<PiContext['tools']>[number]['parameters'],
  };
}

// ---------------------------------------------------------------------------
// Assistant-message -> driver round mapping
// ---------------------------------------------------------------------------

function extractText(content: PiAssistantMessage['content']): string {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') parts.push(part.text);
  }
  return parts.join('');
}

export function usageFrom(usage: PiUsage): AgentUsage {
  // Wire usage is snake_case; map the pi-ai fields at this boundary.
  return {
    input_tokens: usage.input,
    output_tokens: usage.output,
    cache_read_tokens: usage.cacheRead,
    cache_write_tokens: usage.cacheWrite,
    model_calls: 0,
    search_calls: 0,
  };
}

function mapAssistantToRound(message: PiAssistantMessage): ModelRoundResult {
  if (message.stopReason === 'aborted') {
    return { status: 'aborted', usage: usageFrom(message.usage) };
  }
  if (message.stopReason === 'error') {
    return {
      status: 'failed',
      errorCode: 'agent_runtime_unavailable',
      // pi-ai keeps the provider's error text here (HTTP status + message);
      // forward it so the client can tell "model overloaded" from a bug.
      ...(typeof message.errorMessage === 'string' && message.errorMessage.length > 0
        ? { errorMessage: message.errorMessage }
        : {}),
      usage: usageFrom(message.usage),
    };
  }
  const toolCalls = message.content
    .filter((part) => part.type === 'toolCall')
    .map((part) => ({
      id: part.id,
      args: part.arguments as unknown,
    }));
  return {
    status: 'ok',
    textDelta: extractText(message.content) || undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage: usageFrom(message.usage),
    stopReason: message.stopReason === 'toolUse' ? 'tool_use' : message.stopReason,
  };
}

// ---------------------------------------------------------------------------
// Driver seams
// ---------------------------------------------------------------------------

export interface PiAdapterDeps {
  runtime: PiRuntime;
  providerId: string;
  modelId: string;
}

/**
 * Real `ModelExecutor` over the Pi SDK: seeds a fresh in-memory session from
 * the driver's canonical messages plus the replacement checkpoint, then calls
 * `ModelRuntime.completeSimple` with the pinned tool allowlist.
 */
export class PiModelExecutor implements ModelExecutor {
  constructor(private readonly deps: PiAdapterDeps) {}

  dispose(): void | Promise<void> {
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
  }): Promise<ModelRoundResult> {
    const model = this.deps.runtime.getModel(opts.endpoint);
    if (!model) throw new Error('agent_model_not_supported');

    const seeded = seedPiSession({
      messages: opts.messages,
      checkpoint: opts.checkpoint,
      model: { api: model.api, provider: model.provider, modelId: model.id },
    });

    const context: PiContext = {
      systemPrompt: opts.system,
      messages: seeded.llmMessages,
      tools: opts.tool ? [toPiTool(opts.tool)] : undefined,
    };
    const options = {
      signal: opts.signal,
      ...(opts.reasoning && opts.reasoning !== 'off' ? { reasoning: opts.reasoning as never } : {}),
    } as PiCompleteOptions;

    let message: PiAssistantMessage;
    try {
      message = await this.deps.runtime.completeSimple(model, context, options);
    } catch (err) {
      if (opts.signal.aborted) return { status: 'aborted' };
      throw err;
    }
    return mapAssistantToRound(message);
  }
}

/**
 * Real `CompactionExecutor` over the Pi SDK: a no-tool summarization call that
 * turns the driver's covered-prefix text into a replacement checkpoint summary.
 */
export class PiCompactor implements CompactionExecutor {
  constructor(private readonly deps: PiAdapterDeps) {}

  dispose(): void | Promise<void> {
    return this.deps.runtime.dispose?.();
  }

  async summarize(opts: {
    endpoint: RuntimeEndpoint;
    instruction: string;
    input: string;
    signal: AbortSignal;
  }): Promise<{ ok: true; summary: string; usage: AgentUsage } | { ok: false; explanatory?: string }> {
    const model = this.deps.runtime.getModel(opts.endpoint);
    if (!model) {
      return { ok: false, explanatory: 'model unavailable' };
    }
    const context: PiContext = {
      systemPrompt: [SUMMARIZATION_SYSTEM_PROMPT, opts.instruction].join('\n\n'),
      messages: [syntheticUser(opts.input, 0)],
    };
    try {
      const message = await this.deps.runtime.completeSimple(model, context, {
        signal: opts.signal,
        // Cap the generated checkpoint summary at 4096 tokens (spec 22).
        maxTokens: AGENT_MAX_COMPACTION_SUMMARY_TOKENS,
      });
      if (message.stopReason === 'error') {
        return { ok: false, explanatory: 'summarization failed' };
      }
      return { ok: true, summary: extractText(message.content), usage: usageFrom(message.usage) };
    } catch {
      return { ok: false, explanatory: 'summarization failed' };
    }
  }
}

// ---------------------------------------------------------------------------
// Real runtime factory (thin glue over ModelRuntime)
// ---------------------------------------------------------------------------

/**
 * Wrap a `ModelRuntime` so one bridge process serves every resolved Hub
 * endpoint. Each distinct endpoint (base URL/credential/model) is registered
 * under the single Hub provider id on first use; keys/secrets are kept only in
 * the in-process provider registry and never logged or persisted.
 */
export async function createPiRuntime(): Promise<PiRuntime> {
  return createPiRuntimeAdapter();
}

/**
 * Fresh request-scoped runtime wrapper (review item #2): every accepted turn
 * gets its own `ModelRuntime` + provider registry so concurrent turns can never
 * cross endpoint or API-key state. The returned adapter also exposes the real
 * SDK `ModelRuntime` so the AgentSession runtime can build an `AgentSession`.
 */
export async function createPiRuntimeAdapter(): Promise<ModelRuntimeAdapter> {
  const runtime = await ModelRuntime.create({
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  return new ModelRuntimeAdapter(runtime, HUB_PROVIDER_ID);
}

function providerIdKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, PROVIDER_ID_HASH_BYTES * 2);
}

/**
 * Wraps one process-wide `ModelRuntime` so every resolved Hub endpoint is
 * registered under its own provider id (`self-host:<hash>`). The full
 * endpoint key (base URL + serialized API key + model) selects the provider,
 * so two concurrent turns for different endpoints can never read each other's
 * base URL or credential. Keys/secrets exist only in the in-process provider
 * registry and are never logged or persisted.
 */
export class ModelRuntimeAdapter implements PiRuntime {
  private readonly providerByEndpoint = new Map<string, string>();
  private disposed = false;

  constructor(
    readonly runtime: ModelRuntime,
    private readonly namespace: string,
  ) {}

  getModel(endpoint: RuntimeEndpoint): PiModel | undefined {
    if (this.disposed) return undefined;
    const api = NATIVE_APIS[endpoint.apiEndpoint ?? '/chat/completions'];
    if (!api) throw new Error('agent_model_not_supported');
    const key = `${api}\u0000${endpoint.provider ?? ''}\u0000${endpoint.baseUrl}\u0000${endpoint.apiKey}\u0000${endpoint.model}\u0000${endpoint.supportsImages ? 'image' : 'text'}\u0000${endpoint.contextWindow ?? ''}\u0000${endpoint.maxTokens ?? ''}`;
    let providerId = this.providerByEndpoint.get(key);
    if (providerId === undefined) {
      providerId = `${this.namespace}:${providerIdKey(key)}`;
      this.runtime.registerProvider(providerId, {
        baseUrl: api === 'anthropic-messages' ? endpoint.baseUrl.replace(/\/v1\/?$/, '') : endpoint.baseUrl,
        // An empty resolved apiKey means a credential-free upstream: register a
        // fixed placeholder so pi-ai can build its OpenAI client, while
        // `authHeader: false` below keeps the placeholder out of the
        // Pi-injected `Authorization: Bearer <key>` path (real keys are
        // registered verbatim and keep their normal authHeader wiring).
        apiKey: endpoint.apiKey.length > 0 ? endpoint.apiKey : CREDENTIAL_FREE_API_KEY,
        api,
        // An empty resolved apiKey means a credential-free upstream, so no
        // Authorization header may be requested (Pi's authHeader wiring throws
        // on an empty key).
        authHeader: endpoint.apiKey.length > 0,
        models: [
          {
            id: endpoint.model,
            name: endpoint.model,
            reasoning: endpoint.provider === 'deepseek' || endpoint.reasoningOffMode !== undefined,
            ...(endpoint.reasoningOffMode === 'none' ? { thinkingLevelMap: { off: 'none' } } : {}),
            ...(endpoint.provider === 'deepseek' && api === 'openai-completions' ? { compat: { thinkingFormat: 'deepseek' as const, supportsDeveloperRole: false, maxTokensField: 'max_tokens' as const } } : {}),
            input: endpoint.supportsImages ? ['text', 'image'] : ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: endpoint.contextWindow ?? 131072,
            maxTokens: Math.min(endpoint.maxTokens ?? (endpoint.contextWindow ? Math.max(1, Math.floor(endpoint.contextWindow / 2)) : 65536), endpoint.contextWindow ?? Number.MAX_SAFE_INTEGER),
          },
        ],
      });
      this.providerByEndpoint.set(key, providerId);
    }
    return this.runtime.getModel(providerId, endpoint.model) ?? undefined;
  }

  completeSimple(
    model: PiModel,
    context: PiContext,
    options?: PiCompleteOptions,
  ): Promise<PiAssistantMessage> {
    return this.runtime.completeSimple(model, context, options);
  }

  /**
   * Unregister every provider owned by this request-scoped adapter. Clearing
   * the map and latching disposal first makes repeated cleanup harmless, while
   * still attempting every unregister if one SDK call unexpectedly throws.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const providerIds = [...this.providerByEndpoint.values()];
    this.providerByEndpoint.clear();
    let firstError: unknown;
    for (const providerId of providerIds) {
      try {
        this.runtime.unregisterProvider(providerId);
      } catch (error: unknown) {
        firstError ??= error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }
}
