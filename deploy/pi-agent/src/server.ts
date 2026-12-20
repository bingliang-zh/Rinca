import { createStandaloneSearchHandler } from './standaloneSearch.js';
/**
 * Internal HTTP-to-Pi-SDK bridge (spec 22 "Architecture and Failure Boundary",
 * "Turn Concurrency and Transient State", and "Stream").
 *
 * The bridge is a private per-instance sidecar owned by the Hub. It exposes
 * only `GET /health` (unauthenticated, lightweight) and `POST /turn`
 * (authenticated by the per-instance internal bearer secret). The Hub resolves
 * the endpoint and credential and sends an internal bridge request; the
 * browser never connects here.
 *
 * Transient turn state covers per-key serialization, turn_id idempotency,
 * active/queue admission, abort, and terminal-event bookkeeping. It is never
 * read as model context by a later turn.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  AGENT_REQUEST_BODY_LIMIT_BYTES,
  type AgentTurnResult,
  type AgentUsage,
  type TurnEvent,
  isTerminalEvent,
} from './contract.js';
import { PI_AGENT_MAX_ACTIVE_PER_PRINCIPAL } from './config.js';
import type { BridgeConfig } from './config.js';
import { capabilityProfileForModel } from './budget.js';
import { computePolicyDigest, SearchPolicySession, SEARCH_TOOL_NAME } from './policy.js';
import { parseAgentBridgeRequest } from './validation.js';
import { DEFAULT_SEARCH_MAX_RETRIES, searchSearxng } from './searxng.js';
import {
  runAgentTurn,
  type CompactionExecutor,
  type ModelExecutor,
  type RuntimeEndpoint,
  type SearxngService,
} from './turnDriver.js';
import {
  PI_AGENT_BRIDGE_VERSION,
  PI_CODING_AGENT_VERSION,
  PI_WEB_ACCESS_VERSION,
} from './versions.js';
import { redactMessage } from './redact.js';

/** Terminal turn_id records expire after 10 minutes (spec "Turn Concurrency"). */
const TURN_RECORD_TTL_MS = 10 * 60 * 1000;
/** Hard bound on retained terminal turn_id records; oldest is evicted. */
const MAX_TERMINAL_RECORDS = 1024;
/** Max accepted length of an arbitrary client header the bridge echoes back. */
const MAX_HEADER_VALUE_BYTES = 256;

/**
 * Per-response marker for the last-resort route error observer: a terminal SSE
 * event has already been written to this response. `handleUnexpectedRouteError`
 * consults it so an already-terminated stream never receives a second terminal
 * event (spec 22 "Turn Concurrency and Transient State": exactly one).
 */
const TERMINAL_EVENT_EMITTED = Symbol('terminal-event-emitted');

function markTerminalEventEmitted(res: ServerResponse): void {
  (res as unknown as Record<symbol, boolean>)[TERMINAL_EVENT_EMITTED] = true;
}

function hasEmittedTerminalEvent(res: ServerResponse): boolean {
  return (res as unknown as Record<symbol, boolean>)[TERMINAL_EVENT_EMITTED] === true;
}

export interface AgentBridgeDependencies {
  /**
   * Build one request-scoped `ModelExecutor` per accepted turn. Each turn gets
   * a fresh Pi runtime/provider so concurrent turns can never cross endpoint
   * or API-key state (review item #2). Called only after the turn is granted a
   * slot, so queued/aborted turns never materialize a runtime.
   */
  createExecutor: (perTurn: { policy: SearchPolicySession }) => ModelExecutor | Promise<ModelExecutor>;
  /**
   * Build a fresh `CompactionExecutor` per accepted turn. Like the turn
   * executor, each compactor gets an independent Pi runtime so a long-lived
   * shared compactor can never hold onto one endpoint's base URL/API-key
   * registration across turns.
   */
  createCompactor: () => CompactionExecutor | Promise<CompactionExecutor>;
  searxng: SearxngService;
  /**
   * Optional startup SDK probe result (see `createPiSdkProbe`). Served on
   * /health so the Hub preflight can tell whether the bridge really
   * initialized and disposed a Pi AgentSession with pi-web-access.
   */
  sdkProbe?: { ok: boolean; tools: readonly string[] };
  /**
   * Optional dynamic tool allowlist reader. Defaults to web_search only; the
   * production entrypoint wires this to the real SDK probe so /health reports
   * the actual registration result rather than a hard-coded sibling constant.
   */
  getToolAllowlist?: () => readonly string[];
  /**
   * Optional per-model SDK probe: build and dispose a REAL `AgentSession` for
   * the given endpoint without ever prompting the model. Used by the Hub
   * preflight SDK node so it proves the SELECTED eligible Agent model can
   * construct and dispose an AgentSession (review round 3, finding #4), not
   * just the startup loopback placeholder. When absent the route fails closed.
   */
  probeSession?: (endpoint: {
    apiEndpoint?: import('./contract.js').AgentApiEndpoint;
    baseUrl: string;
    model: string;
    apiKey: string;
    supportsImages: boolean;
  }) => Promise<{
    ok: boolean;
    tools: readonly string[];
    registeredTools: readonly string[];
    error?: string;
  }>;
  /** Injectable clock (ms epoch) for deterministic tests; defaults to Date.now. */
  now?: () => number;
}

type AdmitResult =
  | { kind: 'duplicate' }
  | { kind: 'in_progress' }
  | { kind: 'busy' }
  | { kind: 'slot'; slot: TurnSlot };

interface SlotState {
  id: number;
  principal: string;
  key: string;
  turnId: string;
  signal: AbortSignal;
  queued: boolean;
  granted: boolean;
  done: boolean;
  resolve: ((granted: boolean) => void) | null;
  abortHandler: (() => void) | null;
}

/** A per-turn admission handle returned by {@link TurnCoordinator#tryAdmit}. */
export class TurnSlot {
  constructor(
    readonly id: number,
    private readonly coordinator: TurnCoordinator,
  ) {}

  /** Resolve true once granted a slot, or false if aborted while queued. */
  wait(): Promise<boolean> {
    return this.coordinator.awaitSlot(this.id);
  }

  /**
   * Release the slot after the turn ends. `terminalEmitted` decides whether a
   * terminal duplicate record is kept for the turn_id. Aborted turns that
   * never reached a terminal event emit no record, so a user-intended retry
   * with the same turn_id is not rejected as a duplicate.
   */
  finish(terminalEmitted: boolean): void {
    this.coordinator.finishSlot(this.id, terminalEmitted);
  }
}

/**
 * In-memory transient turn admission. Enforces:
 * - at most one turn per (principal, conversation_id) key at once;
 * - instance-wide active-turn cap with a bounded FIFO queue;
 * - per-principal active-turn cap; and
 * - short-lived best-effort turn_id idempotency.
 */
export class TurnCoordinator {
  private slots = new Map<number, SlotState>();
  private seq = 0;
  private running = 0;
  private waitQueue: number[] = [];
  private pendingKeys = new Set<string>();
  private runningPerPrincipal = new Map<string, number>();
  private terminal = new Map<string, number>();
  private terminalOrder: string[] = [];

  constructor(
    private readonly maxActive: number,
    private readonly maxQueue: number,
    private readonly maxPerPrincipal: number,
    private readonly now: () => number,
  ) {}

  get active(): number {
    return this.running;
  }

  get queueDepth(): number {
    return this.waitQueue.length;
  }

  /** Attempt to admit a turn; returns a slot or a pre-stream rejection code. */
  tryAdmit(opts: { principal: string; key: string; turnId: string; signal: AbortSignal }): AdmitResult {
    const nowMs = this.now();
    if (this.isTerminalFresh(opts.turnId, nowMs)) return { kind: 'duplicate' };
    if (this.pendingKeys.has(opts.key)) return { kind: 'in_progress' };
    const principalCount = this.runningPerPrincipal.get(opts.principal) ?? 0;
    if (principalCount >= this.maxPerPrincipal) return { kind: 'busy' };
    if (this.running >= this.maxActive) {
      if (this.waitQueue.length >= this.maxQueue) return { kind: 'busy' };
      const id = this.createSlot(opts, true);
      this.waitQueue.push(id);
      this.pendingKeys.add(opts.key);
      return { kind: 'slot', slot: new TurnSlot(id, this) };
    }
    const id = this.createSlot(opts, false);
    this.startSlot(id);
    return { kind: 'slot', slot: new TurnSlot(id, this) };
  }

  awaitSlot(id: number): Promise<boolean> {
    const state = this.slots.get(id);
    if (!state) return Promise.resolve(false);
    if (state.granted) return Promise.resolve(true);
    if (state.signal.aborted) {
      this.dropWaiting(id);
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      state.resolve = resolve;
      state.abortHandler = () => {
        if (!state.granted && !state.done) {
          this.dropWaiting(id);
          if (state.resolve) {
            const r = state.resolve;
            state.resolve = null;
            r(false);
          }
        }
      };
      state.signal.addEventListener('abort', state.abortHandler, { once: true });
    });
  }

  private createSlot(opts: { principal: string; key: string; turnId: string; signal: AbortSignal; }, queued: boolean): number {
    const id = ++this.seq;
    const state: SlotState = {
      id,
      principal: opts.principal,
      key: opts.key,
      turnId: opts.turnId,
      signal: opts.signal,
      queued,
      granted: false,
      done: false,
      resolve: null,
      abortHandler: null,
    };
    this.slots.set(id, state);
    return id;
  }

  private startSlot(id: number): void {
    const state = this.slots.get(id);
    if (!state || state.done || state.granted) return;
    state.granted = true;
    state.queued = false;
    this.running += 1;
    this.pendingKeys.add(state.key);
    this.runningPerPrincipal.set(state.principal, (this.runningPerPrincipal.get(state.principal) ?? 0) + 1);
    this.removeAbortHandler(state);
    if (state.resolve) {
      const r = state.resolve;
      state.resolve = null;
      r(true);
    }
  }

  /** Drop a queued (not yet granted) slot after abort or client disconnect. */
  private dropWaiting(id: number): void {
    const idx = this.waitQueue.indexOf(id);
    if (idx !== -1) this.waitQueue.splice(idx, 1);
    const state = this.slots.get(id);
    if (state) {
      // Retire the slot before releasing its key. A late finish() from the
      // aborted request must be a no-op and must not clear a replacement
      // request's pending key.
      state.done = true;
      this.slots.delete(id);
      this.pendingKeys.delete(state.key);
      this.removeAbortHandler(state);
    }
  }

  private removeAbortHandler(state: SlotState): void {
    if (state.abortHandler) {
      state.signal.removeEventListener('abort', state.abortHandler);
      state.abortHandler = null;
    }
  }

  finishSlot(id: number, terminalEmitted: boolean): void {
    const state = this.slots.get(id);
    if (!state || state.done) return;
    state.done = true;
    this.slots.delete(id);
    this.removeAbortHandler(state);
    if (state.granted) {
      this.running -= 1;
      const principalCount = this.runningPerPrincipal.get(state.principal) ?? 0;
      if (principalCount <= 1) this.runningPerPrincipal.delete(state.principal);
      else this.runningPerPrincipal.set(state.principal, principalCount - 1);
    }
    this.pendingKeys.delete(state.key);
    if (state.granted && terminalEmitted) this.recordTerminal(state.turnId);
    this.pump();
  }

  /** Grant queued slots in FIFO order, skipping principals at their cap. */
  private pump(): void {
    let i = 0;
    while (this.running < this.maxActive && i < this.waitQueue.length) {
      const id = this.waitQueue[i];
      const state = this.slots.get(id);
      if (!state || state.done) {
        this.waitQueue.splice(i, 1);
        continue;
      }
      if (state.signal.aborted) {
        this.waitQueue.splice(i, 1);
        this.pendingKeys.delete(state.key);
        this.removeAbortHandler(state);
        state.done = true;
        this.slots.delete(id);
        if (state.resolve) {
          const r = state.resolve;
          state.resolve = null;
          r(false);
        }
        continue;
      }
      const principalCount = this.runningPerPrincipal.get(state.principal) ?? 0;
      if (principalCount >= this.maxPerPrincipal) {
        i += 1;
        continue;
      }
      this.waitQueue.splice(i, 1);
      this.startSlot(id);
    }
  }

  private isTerminalFresh(turnId: string, nowMs: number): boolean {
    const ts = this.terminal.get(turnId);
    if (ts === undefined) return false;
    if (nowMs - ts >= TURN_RECORD_TTL_MS) {
      this.terminal.delete(turnId);
      const idx = this.terminalOrder.indexOf(turnId);
      if (idx !== -1) this.terminalOrder.splice(idx, 1);
      return false;
    }
    return true;
  }

  private recordTerminal(turnId: string): void {
    this.terminal.set(turnId, this.now());
    this.terminalOrder.push(turnId);
    if (this.terminalOrder.length > MAX_TERMINAL_RECORDS) {
      const oldest = this.terminalOrder.shift();
      if (oldest !== undefined) this.terminal.delete(oldest);
    }
  }
}

/**
 * Create the bridge HTTP server. It never listens on a public interface by
 * itself (the caller binds it); private-network binding is an operator choice.
 */
export function createAgentBridgeServer(config: BridgeConfig, deps: AgentBridgeDependencies): Server {
  const now = deps.now ?? Date.now;
  const coordinator = new TurnCoordinator(
    config.maxConcurrentTurns,
    config.maxQueue,
    PI_AGENT_MAX_ACTIVE_PER_PRINCIPAL,
    now,
  );
  const policyDigest = computePolicyDigest();

  const standaloneSearch = createStandaloneSearchHandler(config);
  const server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://bridge.internal').pathname;
    } catch {
      pathname = '/';
    }
    if (method === 'GET' && pathname === '/health') {
      handleHealth(res, coordinator, policyDigest, deps);
      return;
    }
    if (method === 'GET' && pathname === '/search/health') {
      sendJson(res, config.searxngBaseUrl ? 200 : 503, { ready: !!config.searxngBaseUrl, service: 'codex-standalone-search' });
      return;
    }
    if (method === 'POST' && pathname === '/search') {
      void standaloneSearch(req, res).catch(() => sendError(res, 502, 'agent_search_failed', 'Search failed'));
      return;
    }
    if (method === 'POST' && pathname === '/probe-session') {
      void handleProbeSession(req, res, { config, deps, now }).catch((error: unknown) => {
        handleUnexpectedRouteError(res, error);
      });
      return;
    }
    if (method === 'POST' && pathname === '/turn') {
      void handleTurn(req, res, { config, deps, coordinator, now }).catch((error: unknown) => {
        handleUnexpectedRouteError(res, error);
      });
      return;
    }
    sendError(res, 404, 'agent_invalid_request', 'Not found');
  });
  return server;
}

/**
 * Minimal bridge for instances without a configured SearXNG endpoint
 * (deploy/SPEC.md Pi contract). The process stays up so Compose supervision
 * never crash-loops it: `/health` answers 503 so the Hub's readiness check
 * (`ok && ready`) reports the agent unavailable, and agent routes answer 503
 * without ever performing authentication work. A failed health check alone
 * does not restart the container.
 */
export function createDisabledAgentBridgeServer(): Server {
  const server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://bridge.internal').pathname;
    } catch {
      pathname = '/';
    }
    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 503, {
        ok: false,
        service: 'pi-agent',
        ready: false,
        disabled: true,
        reason: 'web_search_not_configured',
        versions: {
          bridge: PI_AGENT_BRIDGE_VERSION,
          pi: PI_CODING_AGENT_VERSION,
          'pi-web-access': PI_WEB_ACCESS_VERSION,
        },
      });
      return;
    }
    if ((method === 'POST' && (pathname === '/turn' || pathname === '/probe-session' || pathname === '/search')) || (method === 'GET' && pathname === '/search/health')) {
      sendError(res, 503, 'agent_not_configured', 'Web search agent is not configured on this instance');
      return;
    }
    sendError(res, 404, 'agent_invalid_request', 'Not found');
  });
  return server;
}

function handleHealth(
  res: ServerResponse,
  coordinator: TurnCoordinator,
  policyDigest: string,
  deps: AgentBridgeDependencies,
): void {
  const toolAllowlist = deps.getToolAllowlist?.() ?? [SEARCH_TOOL_NAME];
  const sdkProbe = deps.sdkProbe ?? { ok: true, tools: [SEARCH_TOOL_NAME] };
  // Fail closed (review P2): a failed startup SDK probe means every real
  // turn would fail, so /health must report the bridge not ready. The Hub's
  // readiness check (ok && ready) then stops offering agent mode instead of
  // relaying turns that are guaranteed to fail.
  const ready = sdkProbe.ok === true;
  sendJson(res, ready ? 200 : 503, {
    ok: ready,
    service: 'pi-agent',
    versions: {
      bridge: PI_AGENT_BRIDGE_VERSION,
      pi: PI_CODING_AGENT_VERSION,
      'pi-web-access': PI_WEB_ACCESS_VERSION,
    },
    policy_digest: policyDigest,
    tool_allowlist: [...toolAllowlist],
    sdk_probe: sdkProbe,
    active_turns: coordinator.active,
    queue_depth: coordinator.queueDepth,
    ready,
    ...(ready ? {} : { reason: 'sdk_probe_failed' }),
  });
}

interface ProbeSessionRouteContext {
  config: BridgeConfig;
  deps: AgentBridgeDependencies;
  now: () => number;
}

/** Bounded SDK-probe request parsed from the authenticated /probe-session body. */
interface ProbeSessionRequest {
  apiEndpoint?: import('./contract.js').AgentApiEndpoint;
  baseUrl: string;
  model: string;
  apiKey: string;
  supportsImages: boolean;
}

function parseProbeSessionRequest(value: unknown): ProbeSessionRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const baseUrl = typeof record.baseUrl === 'string' ? record.baseUrl.trim() : '';
  const model = typeof record.model === 'string' ? record.model.trim() : '';
  // Keep this contract aligned with validateEndpoint(): an empty apiKey is a
  // valid credential-free self-host endpoint. The Pi adapter registers its
  // internal placeholder for that case and suppresses the Authorization
  // header, so rejecting it here makes /probe-session stricter than the real
  // /turn path and produces a false preflight failure.
  if (typeof record.apiKey !== 'string') return null;
  const apiKey = record.apiKey.trim();
  if (!baseUrl || !model) return null;
  if (typeof record.supportsImages !== 'boolean') return null;
  if (record.apiEndpoint !== undefined && !['/chat/completions', '/responses', '/messages'].includes(record.apiEndpoint as string)) return null;
  return { baseUrl, model, apiKey, supportsImages: record.supportsImages,
    ...(record.apiEndpoint ? { apiEndpoint: record.apiEndpoint as import('./contract.js').AgentApiEndpoint } : {}),
  };
}

/**
 * Authenticated per-model SDK probe. Builds and disposes a real `AgentSession`
 * for the requested Agent endpoint; it never prompts the model, so no
 * tokens are spent and no search happens. Used by the Hub preflight SDK node to
 * prove the SELECTED eligible model actually constructs/disposes an
 * AgentSession (review round 3, finding #4).
 */
async function handleProbeSession(req: IncomingMessage, res: ServerResponse, ctx: ProbeSessionRouteContext): Promise<void> {
  const { config, deps } = ctx;

  // Same internal-bearer gate as /turn: every non-health route is private.
  if (!authorizeBearer(req.headers.authorization, config.internalToken)) {
    sendError(res, 401, 'unauthorized', 'Missing or invalid internal bearer token');
    return;
  }
  const probeSession = deps.probeSession;
  if (!probeSession) {
    // Fail closed: a bridge that cannot prove per-model session construction
    // must not claim the Hub preflight SDK node as healthy.
    sendError(res, 501, 'agent_runtime_unavailable', 'SDK probe route is not wired');
    return;
  }
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendError(res, 415, 'agent_invalid_request', 'Content-Type must be application/json');
    return;
  }
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > AGENT_REQUEST_BODY_LIMIT_BYTES) {
    rejectOversizedBody(req, res);
    return;
  }
  const bodyText = await readBodyWithLimit(req, AGENT_REQUEST_BODY_LIMIT_BYTES);
  if (bodyText === null) {
    sendError(res, 413, 'agent_context_too_large', `Request body exceeds ${AGENT_REQUEST_BODY_LIMIT_BYTES} bytes`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    sendError(res, 400, 'agent_invalid_request', 'Request body must be valid JSON');
    return;
  }
  const endpoint = parseProbeSessionRequest(parsed);
  if (!endpoint) {
    sendError(res, 400, 'agent_invalid_request', 'Invalid probe session body: baseUrl and model are required; apiKey must be a string; supportsImages must be a boolean');
    return;
  }
  try {
    const result = await probeSession(endpoint);
    sendJson(res, 200, {
      ok: result.ok,
      tools: [...result.tools],
      registeredTools: [...result.registeredTools],
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
  } catch (error: unknown) {
    sendError(res, 502, 'agent_runtime_unavailable', redactMessage(error));
  }
}

interface TurnRouteContext {
  config: BridgeConfig;
  deps: AgentBridgeDependencies;
  coordinator: TurnCoordinator;
  now: () => number;
}

class TurnAbortedError extends Error {
  constructor() {
    super('Agent turn aborted');
    this.name = 'AbortError';
  }
}

/** Dispose request-scoped resources without allowing cleanup to mask the turn. */
function disposeQuietly(value: { dispose?: () => void | Promise<void> } | undefined): Promise<void> {
  try {
    return Promise.resolve(value?.dispose?.()).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

/**
 * Wait for a request-scoped operation without letting an uncooperative
 * factory hold the SSE request past its deadline. The operation is always
 * given rejection handlers before the signal is inspected, so a factory that
 * rejects after the request has timed out cannot become an unhandled rejection.
 */
function awaitWithAbort<T>(
  operation: PromiseLike<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void | Promise<void>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new TurnAbortedError());
    };

    Promise.resolve(operation).then(
      (value) => {
        if (settled) {
          // A factory may finish after the request deadline. The caller no
          // longer needs the value, but it still owns any resources created by
          // that late value. Always observe asynchronous cleanup failures.
          if (onLateResolve) {
            void Promise.resolve()
              .then(() => onLateResolve(value))
              .catch(() => undefined);
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );

    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function handleTurn(req: IncomingMessage, res: ServerResponse, ctx: TurnRouteContext): Promise<void> {
  const { config, deps, coordinator, now } = ctx;

  // Authentication before any body work: every non-health request requires the
  // per-instance internal bearer secret.
  if (!authorizeBearer(req.headers.authorization, config.internalToken)) {
    sendError(res, 401, 'unauthorized', 'Missing or invalid internal bearer token');
    return;
  }

  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    sendError(res, 415, 'agent_invalid_request', 'Content-Type must be application/json');
    return;
  }
  const accept = req.headers.accept ?? '';
  if (accept && !accept.includes('text/event-stream') && !accept.includes('*/*')) {
    sendError(res, 406, 'agent_invalid_request', 'Accept must allow text/event-stream');
    return;
  }

  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > AGENT_REQUEST_BODY_LIMIT_BYTES) {
    rejectOversizedBody(req, res);
    return;
  }
  const bodyText = await readBodyWithLimit(req, AGENT_REQUEST_BODY_LIMIT_BYTES);
  if (bodyText === null) {
    sendError(res, 413, 'agent_context_too_large', `Request body exceeds ${AGENT_REQUEST_BODY_LIMIT_BYTES} bytes`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    sendError(res, 400, 'agent_invalid_request', 'Request body must be valid JSON');
    return;
  }
  const request = parseAgentBridgeRequest(parsed);
  if (!request) {
    sendError(res, 400, 'agent_invalid_request', 'Invalid agent request');
    return;
  }
  if (!capabilityProfileForModel(request.model)) {
    sendError(res, 400, 'agent_model_not_supported', 'Model is not eligible for this agent');
    return;
  }

  const principal = principalFor(req, config.internalToken);
  const key = `${principal}\u0000${request.conversation_id}`;
  const requestId = requestIdFor(req);
  const controller = new AbortController();

  const admitted = coordinator.tryAdmit({
    principal,
    key,
    turnId: request.turn_id,
    signal: controller.signal,
  });
  if (admitted.kind === 'duplicate') {
    sendError(res, 409, 'duplicate_turn', 'This turn was already completed');
    return;
  }
  if (admitted.kind === 'in_progress') {
    sendError(res, 409, 'turn_in_progress', 'A turn for this conversation is already running');
    return;
  }
  if (admitted.kind === 'busy') {
    sendError(res, 429, 'agent_busy', 'Agent capacity limit reached; try again shortly');
    return;
  }

  const slot = admitted.slot;
  const policy = new SearchPolicySession();
  const startedAt = now();
  let terminalEmitted = false;
  let timedOut = false;
  let slotReleased = false;
  let hardDeadlineRan = false;
  const releaseSlot = (terminal: boolean): void => {
    if (!slotReleased) {
      slotReleased = true;
      slot.finish(terminal);
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.requestTimeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const onAbort = () => controller.abort();
  let executor: ModelExecutor | undefined;
  let compactor: CompactionExecutor | undefined;
  // The normal `finally` below and the hard-deadline backstop may each try to
  // dispose the request-scoped resources (whichever runs first); this guard
  // keeps dispose at-most-once even when the finally is stranded by a wedged
  // turn and the backstop has already cleaned up.
  let resourcesDisposed = false;
  const disposeRequestResources = (): void => {
    if (resourcesDisposed) return;
    resourcesDisposed = true;
    void Promise.all([disposeQuietly(compactor), disposeQuietly(executor)]);
  };

  // Hard deadline (review P2): the abort above is only soft — it assumes the
  // executor, compactor, and SDK actually settle once aborted. If any of
  // them never settle, this backstop force-emits the single terminal SSE
  // event, releases the admitted slot, and disposes the request-scoped
  // resources unconditionally, so a wedged turn can never hold capacity,
  // resources, or the response open forever. `endSafely` here never
  // double-ends and resource dispose is guarded at-most-once (above).
  const hardTimer = setTimeout(() => {
    hardDeadlineRan = true;
    timedOut = true;
    if (!terminalEmitted && !req.aborted && !res.destroyed && !res.writableEnded) {
      terminalEmitted = true;
      markTerminalEventEmitted(res);
      writeSse(res, {
        type: 'response.failed',
        code: 'agent_timeout',
        retryable: false,
        message: 'Agent turn exceeded its total deadline',
      });
    }
    releaseSlot(terminalEmitted);
    endSafely(res);
    // This backstop may be the only cleanup that ever runs: clear the
    // already-armed soft timer and dispose the request-scoped executor and
    // compactor here, sharing the at-most-once guard with the finally path.
    clearTimeout(timer);
    disposeRequestResources();
  }, config.requestTimeoutMs + config.hardDeadlineGraceMs);
  if (typeof hardTimer.unref === 'function') hardTimer.unref();

  const emitTimeout = (): void => {
    if (
      !timedOut
      || terminalEmitted
      || req.aborted
      || res.destroyed
      || res.writableEnded
    ) return;
    terminalEmitted = true;
    markTerminalEventEmitted(res);
    writeSse(res, {
      type: 'response.failed',
      code: 'agent_timeout',
      retryable: false,
      message: 'Agent turn exceeded its total deadline',
    });
  };

  try {
    req.on('aborted', onAbort);
    res.on('close', onAbort);
    startSse(res);
    const onEvent = (event: TurnEvent): void => {
      if (controller.signal.aborted || req.aborted || res.destroyed || res.writableEnded) return;
      if (isTerminalEvent(event)) {
        terminalEmitted = true;
        markTerminalEventEmitted(res);
      }
      writeSse(res, event);
    };

    const started = await slot.wait();
    if (started) {
      if (controller.signal.aborted) throw new TurnAbortedError();
      // Bind the settled factory values to fresh consts: an inline
      // `Promise.resolve().then(...)` on the assignment right-hand side drops
      // the let bindings' non-undefined narrowing at the object literal below,
      // so the consts carry the non-undefined type (type-only change).
      const readyExecutor: ModelExecutor = await awaitWithAbort(
        Promise.resolve().then(() => deps.createExecutor({ policy })),
        controller.signal,
        (lateExecutor) => disposeQuietly(lateExecutor),
      );
      if (controller.signal.aborted) throw new TurnAbortedError();
      const readyCompactor: CompactionExecutor = await awaitWithAbort(
        Promise.resolve().then(() => deps.createCompactor()),
        controller.signal,
        (lateCompactor) => disposeQuietly(lateCompactor),
      );
      executor = readyExecutor;
      compactor = readyCompactor;
      await runAgentTurn(
        {
          request,
          endpoint: {
            provider: request.provider,
            baseUrl: request.endpoint.baseUrl,
            apiEndpoint: request.endpoint.apiEndpoint,
            model: request.model,
            apiKey: request.endpoint.apiKey,
            supportsImages: request.endpoint.supportsImages,
            contextWindow: request.endpoint.contextWindow,
            maxTokens: request.endpoint.maxTokens,
          },
          policy,
          searxng: deps.searxng,
          onEvent,
          signal: controller.signal,
          requestId,
          startedAt,
        },
        { executor: readyExecutor, compactor: readyCompactor },
      );
    }
    emitTimeout();
  } catch (error: unknown) {
    // A pending factory rejects through awaitWithAbort when the deadline
    // aborts the request, so the normal fall-through below is skipped.
    emitTimeout();
    if (
      !terminalEmitted &&
      !controller.signal.aborted &&
      !req.aborted &&
      !res.destroyed &&
      !res.writableEnded
    ) {
      terminalEmitted = true;
      markTerminalEventEmitted(res);
      writeSse(res, {
        type: 'response.failed',
        code: 'agent_runtime_unavailable',
        retryable: true,
        message: redactMessage(error),
      });
    }
  } finally {
    clearTimeout(timer);
    if (!hardDeadlineRan) clearTimeout(hardTimer);
    req.removeListener('aborted', onAbort);
    res.removeListener('close', onAbort);
    if (!controller.signal.aborted) controller.abort();
    // Release the admission slot and close the response BEFORE awaiting
    // request-scoped cleanup: a non-cooperative dispose must not hold the
    // slot open (the hard deadline backstop already covers the case where
    // this finally block itself is stranded).
    releaseSlot(terminalEmitted);
    endSafely(res);
    disposeRequestResources();
  }
}

/** Constant-time internal-bearer check based on sha256 digests. */
export function authorizeBearer(header: string | undefined, expected: string): boolean {
  if (header === undefined) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return false;
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(match[1]).digest();
  return timingSafeEqual(a, b);
}

/** Principal identity: the Hub-owned `x-principal-id`, else a hash fallback. */
function principalFor(req: IncomingMessage, internalToken: string): string {
  const header = req.headers['x-principal-id'];
  if (typeof header === 'string' && header.trim().length > 0) {
    return header.trim().slice(0, MAX_HEADER_VALUE_BYTES);
  }
  return `bridge:${createHash('sha256').update(internalToken).digest('hex').slice(0, 24)}`;
}

/** Request id: Hub-owned `x-request-id` if present and bounded, else random. */
function requestIdFor(req: IncomingMessage): string {
  const header = req.headers['x-request-id'];
  if (typeof header === 'string' && header.trim().length > 0) {
    return header.trim().slice(0, MAX_HEADER_VALUE_BYTES);
  }
  return randomUUID();
}

/** Read the full request body, failing (null) when it exceeds `limit` bytes. */
function readBodyWithLimit(req: IncomingMessage, limit: number): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const onData = (chunk: Buffer): void => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        done = true;
        cleanup();
        drainRequest(req);
        resolve(null);
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => finish(Buffer.concat(chunks).toString('utf8'));
    const onError = (): void => finish(null);
    const onAborted = (): void => finish(null);
    const onClose = (): void => finish(null);
    const cleanup = (): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.removeListener('close', onClose);
    };
    const finish = (result: string | null): void => {
      if (done) return;
      done = true;
      cleanup();
      resolve(result);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

/** Reject an oversized body while continuing to consume it for keep-alive. */
function rejectOversizedBody(req: IncomingMessage, res: ServerResponse): void {
  drainRequest(req);
  sendError(res, 413, 'agent_context_too_large', `Request body exceeds ${AGENT_REQUEST_BODY_LIMIT_BYTES} bytes`);
}

/**
 * Consume the rest of a request without retaining it. Only listeners owned by
 * this helper are removed, so it cannot interfere with unrelated request
 * lifecycle observers.
 */
function drainRequest(req: IncomingMessage): void {
  const cleanup = (): void => {
    req.removeListener('end', onEnd);
    req.removeListener('error', onError);
    req.removeListener('aborted', onAborted);
    req.removeListener('close', onClose);
  };
  const onEnd = (): void => cleanup();
  const onError = (): void => cleanup();
  const onAborted = (): void => cleanup();
  const onClose = (): void => cleanup();

  if (req.readableEnded || req.destroyed) return;
  req.once('end', onEnd);
  req.once('error', onError);
  req.once('aborted', onAborted);
  req.once('close', onClose);
  req.resume();
}

function startSse(res: ServerResponse): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}

function writeSse(res: ServerResponse, event: TurnEvent): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: agent\ndata: ${JSON.stringify(event)}\n\n`);
  } catch {
    // The client disconnected; nothing useful to write.
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, code: string, message?: string): void {
  sendJson(res, status, { error: { code, ...(message !== undefined ? { message } : {}) } });
}

/**
 * Last-resort observer for asynchronous route handlers. The dispatcher must
 * never leave a rejected promise unobserved; once an SSE response has started,
 * its failure is represented on the stream rather than by a second HTTP
 * response.
 */
function handleUnexpectedRouteError(res: ServerResponse, error: unknown): void {
  if (!res.headersSent) {
    sendError(res, 502, 'agent_runtime_unavailable', redactMessage(error));
    return;
  }
  if (hasEmittedTerminalEvent(res)) {
    // A terminal SSE event already honors this stream's one-terminal-event
    // contract; the last-resort observer only closes the stream.
    endSafely(res);
    return;
  }
  const contentType = res.getHeader('content-type');
  if (typeof contentType === 'string' && contentType.toLowerCase().includes('text/event-stream')) {
    markTerminalEventEmitted(res);
    writeSse(res, {
      type: 'response.failed',
      code: 'agent_runtime_unavailable',
      retryable: true,
      message: redactMessage(error),
    });
  }
  endSafely(res);
}

function endSafely(res: ServerResponse): void {
  try {
    if (!res.writableEnded) res.end();
  } catch {
    // Client already gone.
  }
}

/** Build the single SearXNG service used by every turn for a bridge instance. */
export function createSearxngService(
  baseUrl: string,
  deadlineMs: number,
  maxRetries: number = DEFAULT_SEARCH_MAX_RETRIES,
): SearxngService {
  return {
    search: (opts) =>
      searchSearxng({
        baseUrl,
        query: opts.query,
        maxResults: opts.maxResults,
        deadlineMs,
        maxRetries,
        signal: opts.signal,
      }),
  };
}

export type { RuntimeEndpoint, AgentTurnResult, AgentUsage };
