import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Agent, request as httpRequest } from 'node:http';
import {
  createAgentBridgeServer,
  createDisabledAgentBridgeServer,
  TurnCoordinator,
  authorizeBearer,
  type AgentBridgeDependencies,
} from '../src/server.js';
import type { BridgeConfig } from '../src/config.js';
import { AGENT_REQUEST_BODY_LIMIT_BYTES, type AgentBridgeRequest, type AgentChatRequest, type TurnEvent } from '../src/contract.js';
import {
  type CompactionExecutor,
  type ModelExecutor,
  type ModelRoundResult,
  type RuntimeEndpoint,
  type SearxngService,
} from '../src/turnDriver.js';
import type { SearxngResult } from '../src/searxng.js';
import { AGENT_SYSTEM_PROMPT } from '../src/prompts.js';

const BASE_TOKEN = 'test-internal-token-0123456789abcdef';
const SECRET_ENDPOINT_KEY = 'sk-secret-endpoint-key-1234567890';

const BASE_CONFIG: BridgeConfig = {
  port: 0,
  internalToken: BASE_TOKEN,
  searxngBaseUrl: 'http://127.0.0.1:8080',
  maxConcurrentTurns: 4,
  maxQueue: 16,
  requestTimeoutMs: 60_000,
  hardDeadlineGraceMs: 15_000,
  searchMaxRetries: 3,
};

type StreamOpts = Parameters<ModelExecutor['streamRound']>[0];

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeExecutor implements ModelExecutor {
  rounds = 0;
  constructor(private script: Array<ModelRoundResult | ((endpoint: RuntimeEndpoint) => ModelRoundResult)> = []) {}
  async streamRound(opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    const next = this.script.shift();
    if (typeof next === 'function') return next(opts.endpoint);
    return next ?? { status: 'ok', textDelta: 'fake answer', stopReason: 'stop' };
  }
}

class DisposableExecutor extends FakeExecutor {
  disposed = 0;
  dispose(): void {
    this.disposed += 1;
  }
}

/** A blocker whose run resolves to 'ok' on release or 'aborted' on signal abort. */
class BlockingExecutor implements ModelExecutor {
  rounds = 0;
  private gates: Array<(result: ModelRoundResult) => void> = [];
  async streamRound(opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>((resolve) => {
      let done = false;
      const settle = (result: ModelRoundResult): void => {
        if (done) return;
        done = true;
        this.gates = this.gates.filter((g) => g !== settle);
        resolve(result);
      };
      this.gates.push(settle);
      opts.signal.addEventListener('abort', () => settle({ status: 'aborted' }), { once: true });
    });
  }
  release(): void {
    const gate = this.gates.shift();
    if (gate) gate({ status: 'ok', textDelta: 'released', stopReason: 'stop' });
  }
}

class ThrowingExecutor implements ModelExecutor {
  async streamRound(opts: StreamOpts): Promise<ModelRoundResult> {
    throw new Error(`upstream exploded with key ${opts.endpoint.apiKey}`);
  }
}

/** A wedged executor: the round never settles, even after the signal aborts. */
class HangingExecutor implements ModelExecutor {
  rounds = 0;
  streamRound(_opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>(() => {});
  }
}

/** Settles on abort, but its cleanup never resolves (non-cooperative dispose). */
class StuckDisposeExecutor implements ModelExecutor {
  rounds = 0;
  streamRound(opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>((resolve) => {
      const onAbort = (): void => resolve({ status: 'ok', textDelta: 'settled after abort', stopReason: 'stop' });
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  dispose(): Promise<void> {
    return new Promise<void>(() => {});
  }
}

/** Wedged like HangingExecutor but records dispose calls (hard-deadline dispose coverage). */
class HangingDisposableExecutor implements ModelExecutor {
  rounds = 0;
  disposed = 0;
  streamRound(_opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>(() => {});
  }
  dispose(): void {
    this.disposed += 1;
  }
}

/** Ignores abort and settles only after the hard deadline has already fired. */
class LateHangingExecutor implements ModelExecutor {
  rounds = 0;
  disposed = 0;
  streamRound(_opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>((resolve) => {
      setTimeout(() => resolve({ status: 'ok', textDelta: 'late settle', stopReason: 'stop' }), 260);
    });
  }
  dispose(): void {
    this.disposed += 1;
  }
}

class FakeCompactor implements CompactionExecutor {
  async summarize(): Promise<{ ok: true; summary: string; usage: { model_calls: number; search_calls: number } }> {
    return { ok: true, summary: 'compacted earlier context', usage: { model_calls: 0, search_calls: 0 } };
  }
}

class DisposableCompactor extends FakeCompactor {
  disposed = 0;
  dispose(): void {
    this.disposed += 1;
  }
}

/** Round that only settles a few ms AFTER its signal aborts (late deadline settlement). */
class LateSuccessExecutor implements ModelExecutor {
  rounds = 0;
  disposed = 0;
  streamRound(opts: StreamOpts): Promise<ModelRoundResult> {
    this.rounds += 1;
    return new Promise<ModelRoundResult>((resolve) => {
      const onAbort = (): void => {
        setTimeout(() => resolve({ status: 'ok', textDelta: 'late success', stopReason: 'stop' }), 5);
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  dispose(): void {
    this.disposed += 1;
  }
}

class FakeSearxng implements SearxngService {
  calls: Array<{ query: string; maxResults: number }> = [];
  constructor(private results: SearxngResult[] = [{ id: 's-1', title: 'Example', url: 'https://example.com/a', snippet: 'sample snippet' }]) {}
  async search(opts: { query: string; maxResults: number; signal: AbortSignal }): Promise<SearxngResult[]> {
    this.calls.push({ query: opts.query, maxResults: opts.maxResults });
    return this.results;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface TestBridge {
  baseUrl: string;
  deps: AgentBridgeDependencies;
  executor: ModelExecutor;
  config: BridgeConfig;
  close: () => Promise<void>;
}

async function startBridge(
  configOverrides: Partial<BridgeConfig> = {},
  depsOverrides: Partial<AgentBridgeDependencies> = {},
): Promise<TestBridge> {
  const executor = depsOverrides.executor ?? new FakeExecutor();
  const deps: AgentBridgeDependencies = {
    createExecutor: depsOverrides.createExecutor ?? (() => executor),
    createCompactor: depsOverrides.createCompactor ?? (() => new FakeCompactor()),
    searxng: depsOverrides.searxng ?? new FakeSearxng(),
    ...(depsOverrides.sdkProbe !== undefined ? { sdkProbe: depsOverrides.sdkProbe } : {}),
    ...(depsOverrides.getToolAllowlist !== undefined ? { getToolAllowlist: depsOverrides.getToolAllowlist } : {}),
    ...(depsOverrides.now !== undefined ? { now: depsOverrides.now } : {}),
    ...(depsOverrides.probeSession !== undefined ? { probeSession: depsOverrides.probeSession } : {}),
  };
  const config: BridgeConfig = { ...BASE_CONFIG, ...configOverrides };
  const server = createAgentBridgeServer(config, deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    deps,
    executor,
    config,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

function postTurn(
  baseUrl: string,
  body: unknown,
  opts: { token?: string; signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: `Bearer ${opts.token ?? BASE_TOKEN}`,
    ...opts.headers,
  };
  return fetch(`${baseUrl}/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: opts.signal,
  });
}

interface RawHttpResponse {
  status: number;
  body: string;
  socket: object | null;
}

function rawHttpRequest(
  baseUrl: string,
  pathname: string,
  opts: { method?: string; headers?: Record<string, string>; chunks?: string[]; agent?: Agent } = {},
): Promise<RawHttpResponse> {
  const url = new URL(pathname, baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        headers: opts.headers,
        agent: opts.agent,
      },
      (response) => {
        const chunks: Buffer[] = [];
        const socket = response.socket;
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            socket,
          });
        });
      },
    );
    request.on('error', reject);
    for (const chunk of opts.chunks ?? []) request.write(chunk);
    request.end();
  });
}

async function* sseEvents(resp: Response): AsyncGenerator<TurnEvent> {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const match = /^event: agent\ndata: (.+?)$/m.exec(block);
      if (match) yield JSON.parse(match[1]) as TurnEvent;
      index = buffer.indexOf('\n\n');
    }
  }
}

async function readAllSse(resp: Response): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for await (const event of sseEvents(resp)) events.push(event);
  return events;
}

async function firstEvent(resp: Response): Promise<TurnEvent> {
  const generator = sseEvents(resp);
  const { value } = await generator.next();
  if (!value) throw new Error('expected at least one SSE event');
  return value;
}


/**
 * Wrap a fetch SSE response with a single long-lived reader so a test can
 * consume events across multiple awaits without locking the stream twice.
 * `next()` resolves the next event, or null once the stream ends.
 */
function readableFrom(resp: Response): {
  next(): Promise<TurnEvent | null>;
} {
  const reader = resp.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let queue: TurnEvent[] = [];
  let ended = false;
  let waiter: ((e: TurnEvent | null) => void) | null = null;

  void (async () => {
    for (;;) {
      try {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const match = /^event: agent\ndata: (.+?)$/m.exec(block);
          if (match) {
            const event = JSON.parse(match[1]) as TurnEvent;
            if (waiter) {
              const w = waiter;
              waiter = null;
              w(event);
            } else {
              queue.push(event);
            }
          }
          index = buffer.indexOf('\n\n');
        }
      } catch {
        break;
      }
    }
    ended = true;
    if (waiter) {
      const w = waiter;
      waiter = null;
      w(null);
    }
  })();

  return {
    next(): Promise<TurnEvent | null> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise<TurnEvent | null>((resolve) => {
        waiter = resolve;
      });
    },
  };
}

async function readAllFrom(stream: ReturnType<typeof readableFrom>): Promise<TurnEvent[]> {
  const events: TurnEvent[] = [];
  for (;;) {
    const event = await stream.next();
    if (event === null) break;
    events.push(event);
  }
  return events;
}

function bridgeRequest(overrides: Partial<AgentBridgeRequest> = {}): AgentBridgeRequest {
  return {
    conversation_id: '11111111-1111-1111-1111-111111111111',
    turn_id: '22222222-2222-2222-2222-222222222222',
    provider: 'self-host',
    model: 'qwen3.8-27b-fp8',
    history: [],
    input: 'Hello there',
    endpoint: {
      baseUrl: 'http://vllm.internal:8000/v1',
      apiKey: SECRET_ENDPOINT_KEY,
      supportsImages: true,
    },
    ...overrides,
  };
}

function convoId(n: number): string {
  return `${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;
}

function turnIdOf(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

describe('GET /health', () => {
  it('reports versions, policy digest, counts, readiness, and no secrets', async () => {
    const bridge = await startBridge();
    try {
      const resp = await fetch(`${bridge.baseUrl}/health`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.service).toBe('pi-agent');
      expect(typeof body.policy_digest).toBe('string');
      expect((body.policy_digest as string).length).toBe(64);
      expect(body.tool_allowlist).toEqual(['web_search']);
      const sdkProbe = body.sdk_probe as Record<string, unknown> | undefined;
      expect(sdkProbe).toBeTruthy();
      expect(sdkProbe?.ok).toBe(true);
      expect(sdkProbe?.tools).toEqual(['web_search']);
      const versions = body.versions as Record<string, unknown>;
      expect(typeof versions.bridge).toBe('string');
      expect(typeof versions.pi).toBe('string');
      expect((versions as { 'pi-web-access': unknown })['pi-web-access']).toBe('0.24.1');
      expect(body.active_turns).toBe(0);
      expect(body.queue_depth).toBe(0);
      expect(body.ready).toBe(true);
      expect(JSON.stringify(body)).not.toContain(BASE_TOKEN);
    } finally {
      await bridge.close();
    }
  });

  it('serves the injected dynamic tool allowlist and SDK probe on /health', async () => {
    const bridge = await startBridge({}, {
      sdkProbe: { ok: true, tools: ['web_search'] },
      getToolAllowlist: () => ['web_search', 'source_check'],
    });
    try {
      const resp = await fetch(`${bridge.baseUrl}/health`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as Record<string, unknown>;
      // The allowlist reflects the injected ResourceLoader registration result,
      // not a hard-coded sibling constant (review item #6).
      expect(body.tool_allowlist).toEqual(['web_search', 'source_check']);
      expect(body.sdk_probe).toEqual({ ok: true, tools: ['web_search'] });
    } finally {
      await bridge.close();
    }
  });

  it('does not require the internal bearer token', async () => {
    const bridge = await startBridge();
    try {
      const resp = await fetch(`${bridge.baseUrl}/health`, { headers: {} });
      expect(resp.status).toBe(200);
    } finally {
      await bridge.close();
    }
  });

  it('fails closed (503 / ready:false) when the startup SDK probe failed', async () => {
    const bridge = await startBridge({}, {
      sdkProbe: { ok: false, tools: [] },
      getToolAllowlist: () => [],
    });
    try {
      const resp = await fetch(`${bridge.baseUrl}/health`);
      expect(resp.status).toBe(503);
      const body = (await resp.json()) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(body.ready).toBe(false);
      expect(body.reason).toBe('sdk_probe_failed');
      expect(body.sdk_probe).toEqual({ ok: false, tools: [] });
    } finally {
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

describe('POST /turn authentication', () => {
  it('rejects requests without a bearer token', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest(), { token: undefined, headers: { authorization: '' } });
      expect(resp.status).toBe(401);
    } finally {
      await bridge.close();
    }
  });

  it('rejects a wrong internal token', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest(), { token: 'wrong-token-wrong-token-wrong-token-123456' });
      expect(resp.status).toBe(401);
    } finally {
      await bridge.close();
    }
  });

  it('accepts the correct internal token', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest());
      expect(resp.status).toBe(200);
      expect(resp.headers.get('content-type')).toContain('text/event-stream');
      const events = await readAllSse(resp);
      expect(events.length).toBeGreaterThan(0);
      expect(events[0].type).toBe('turn.started');
    } finally {
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Request shape
// ---------------------------------------------------------------------------

describe('POST /turn request shape', () => {
  it('rejects a non-JSON content type with 415', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, 'nope', { headers: { 'content-type': 'text/plain' } });
      expect(resp.status).toBe(415);
    } finally {
      await bridge.close();
    }
  });

  it('rejects an Accept header that forbids text/event-stream with 406', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest(), { headers: { accept: 'application/json' } });
      expect(resp.status).toBe(406);
    } finally {
      await bridge.close();
    }
  });

  it('rejects malformed JSON with 400 agent_invalid_request', async () => {
    const bridge = await startBridge();
    try {
      const resp = await fetch(`${bridge.baseUrl}/turn`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', authorization: `Bearer ${BASE_TOKEN}` },
        body: '{not json',
      });
      expect(resp.status).toBe(400);
      const body = (await resp.json()) as { error: { code: string } };
      expect(body.error.code).toBe('agent_invalid_request');
    } finally {
      await bridge.close();
    }
  });

  it('rejects unknown request fields with 400', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, { ...bridgeRequest(), extra_thing: 1 });
      expect(resp.status).toBe(400);
      const body = (await resp.json()) as { error: { code: string } };
      expect(body.error.code).toBe('agent_invalid_request');
    } finally {
      await bridge.close();
    }
  });

  it('rejects a request without an endpoint descriptor with 400', async () => {
    const bridge = await startBridge();
    try {
      const raw = bridgeRequest();
      const { endpoint: _endpoint, ...withoutEndpoint } = raw;
      const resp = await postTurn(bridge.baseUrl, withoutEndpoint as unknown);
      expect(resp.status).toBe(400);
    } finally {
      await bridge.close();
    }
  });

  it('rejects an endpoint baseUrl containing credentials with 400', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({
        endpoint: { baseUrl: 'http://user:pass@vllm.internal:8000/v1', apiKey: 'k', supportsImages: false },
      }));
      expect(resp.status).toBe(400);
    } finally {
      await bridge.close();
    }
  });

  it('accepts a credential-free endpoint (empty apiKey) and records the empty credential', async () => {
    const seen = new Array<RuntimeEndpoint>();
    const executor = new FakeExecutor([
      (endpoint: RuntimeEndpoint) => {
        seen.push(endpoint);
        return { status: 'ok', textDelta: 'ok (no auth)', stopReason: 'stop' };
      },
    ]);
    const bridge = await startBridge({}, { executor });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({
        endpoint: { baseUrl: 'http://vllm.internal:8000/v1', apiKey: '', supportsImages: false },
      }));
      expect(resp.status).toBe(200);
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0].type).toBe('response.completed');
      expect(seen).toHaveLength(1);
      expect(seen[0].apiKey).toBe('');
      expect(seen[0].supportsImages).toBe(false);
    } finally {
      await bridge.close();
    }
  });

  it('accepts a model with the generic catalog capability profile', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ model: 'llama-3.1-70b' }));
      expect(resp.status).toBe(200);
      const events = await readAllSse(resp);
      expect(events.some((event) => event.type === 'response.completed')).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('rejects an oversized Content-Length body with 413', async () => {
    const bridge = await startBridge();
    try {
      const huge = bridgeRequest({ input: 'x'.repeat(AGENT_REQUEST_BODY_LIMIT_BYTES + 1) });
      const resp = await postTurn(bridge.baseUrl, huge);
      expect(resp.status).toBe(413);
      const body = (await resp.json()) as { error: { code: string } };
      expect(body.error.code).toBe('agent_context_too_large');
    } finally {
      await bridge.close();
    }
  });

  it('drains an oversized chunked body so the keep-alive connection is reusable', async () => {
    const bridge = await startBridge();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const oversized = await rawHttpRequest(bridge.baseUrl, '/turn', {
        method: 'POST',
        agent,
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${BASE_TOKEN}`,
          connection: 'keep-alive',
          'content-type': 'application/json',
        },
        chunks: ['x'.repeat(AGENT_REQUEST_BODY_LIMIT_BYTES + 1)],
      });
      expect(oversized.status).toBe(413);
      expect(JSON.parse(oversized.body)).toMatchObject({ error: { code: 'agent_context_too_large' } });

      const health = await rawHttpRequest(bridge.baseUrl, '/health', {
        agent,
        headers: { connection: 'keep-alive' },
      });
      expect(health.status).toBe(200);
      expect(health.socket).toBe(oversized.socket);
    } finally {
      agent.destroy();
      await bridge.close();
    }
  });

  it('drains an oversized Content-Length body so the keep-alive connection is reusable', async () => {
    const bridge = await startBridge();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const oversizedBytes = AGENT_REQUEST_BODY_LIMIT_BYTES + 1024;
      const oversized = await rawHttpRequest(bridge.baseUrl, '/turn', {
        method: 'POST',
        agent,
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${BASE_TOKEN}`,
          connection: 'keep-alive',
          'content-type': 'application/json',
          'content-length': String(oversizedBytes),
        },
        chunks: ['x'.repeat(oversizedBytes)],
      });
      expect(oversized.status).toBe(413);
      expect(JSON.parse(oversized.body)).toMatchObject({ error: { code: 'agent_context_too_large' } });

      const health = await rawHttpRequest(bridge.baseUrl, '/health', {
        agent,
        headers: { connection: 'keep-alive' },
      });
      expect(health.status).toBe(200);
      expect(health.socket).toBe(oversized.socket);
    } finally {
      agent.destroy();
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Valid turn / SSE serialization
// ---------------------------------------------------------------------------

describe('POST /turn valid stream', () => {
  it('accepts a user system prompt and installs the search policy exactly once', async () => {
    const streamRound = vi.fn<ModelExecutor['streamRound']>().mockResolvedValue({
      status: 'ok', textDelta: 'answer', stopReason: 'stop',
    });
    const bridge = await startBridge({}, { executor: { streamRound } });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ system: 'Be concise.' }));
      expect(resp.status).toBe(200);
      const events = await readAllSse(resp);
      expect(events.at(-1)?.type).toBe('response.completed');
      expect(streamRound).toHaveBeenCalledTimes(1);
      expect(streamRound.mock.calls[0][0].system).toBe(`Be concise.\n\n${AGENT_SYSTEM_PROMPT}`);
    } finally {
      await bridge.close();
    }
  });

  it('emits the public SSE sequence with exactly one terminal event', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest(), { headers: { 'x-request-id': 'req-abc-123' } });
      expect(resp.status).toBe(200);
      expect(resp.headers.get('content-type')).toContain('text/event-stream');
      const events = await readAllSse(resp);
      const start = events[0];
      expect(start.type).toBe('turn.started');
      if (start.type !== 'turn.started') throw new Error('unreachable');
      expect(start.conversation_id).toBe('11111111-1111-1111-1111-111111111111');
      expect(start.turn_id).toBe('22222222-2222-2222-2222-222222222222');
      expect(start.provider).toBe('self-host');
      expect(start.model).toBe('qwen3.8-27b-fp8');
      expect(start.request_id).toBe('req-abc-123');
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0].type).toBe('response.completed');
      expect(events[events.length - 1]).toBe(terminals[0]);
      expect(events.some((e) => e.type === 'usage')).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('serializes records as event: agent with a JSON data line', async () => {
    const bridge = await startBridge();
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest());
      const text = await resp.text();
      expect(text).toContain('event: agent\ndata: {');
      expect(text).toMatch(/\n\n/);
      // The endpoint credential and internal token never appear on the wire.
      expect(text).not.toContain(SECRET_ENDPOINT_KEY);
      expect(text).not.toContain(BASE_TOKEN);
    } finally {
      await bridge.close();
    }
  });

  it('runs a web_search cycle and streams search lifecycle events', async () => {
    const executor = new FakeExecutor([
      { status: 'ok', textDelta: 'Let me look that up.', toolCalls: [{ id: 'c1', args: { query: 'tokyo weather' } }], stopReason: 'tool_use' },
      { status: 'ok', textDelta: 'Found it: warm.', stopReason: 'stop' },
    ]);
    const searxng = new FakeSearxng();
    const bridge = await startBridge({}, { executor, searxng });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest());
      const events = await readAllSse(resp);
      const types = events.map((e) => e.type);
      expect(types).toContain('web_search.started');
      expect(types).toContain('web_search.completed');
      expect(searxng.calls).toHaveLength(1);
      expect(searxng.calls[0].query).toBe('tokyo weather');
      const completed = events.filter((e) => e.type === 'response.completed');
      expect(completed).toHaveLength(1);
      const searchEvent = events.find((e) => e.type === 'web_search.completed');
      if (searchEvent && searchEvent.type === 'web_search.completed') {
        expect(searchEvent.result_count).toBe(1);
        expect(searchEvent.sources[0].url).toBe('https://example.com/a');
      }
    } finally {
      await bridge.close();
    }
  });

  it('disposes request-scoped executor and compactor after a successful turn', async () => {
    const executor = new DisposableExecutor();
    const compactor = new DisposableCompactor();
    const bridge = await startBridge({}, {
      executor,
      createCompactor: () => compactor,
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest());
      expect(response.status).toBe(200);
      await readAllSse(response);
      expect(executor.disposed).toBe(1);
      expect(compactor.disposed).toBe(1);
    } finally {
      await bridge.close();
    }
  });

  it('builds a fresh compactor via the factory for each turn (no shared long-lived runtime)', async () => {
    let createCompactorCalls = 0;
    const bridge = await startBridge({}, {
      createCompactor: () => {
        createCompactorCalls += 1;
        return new FakeCompactor();
      },
    });
    try {
      // 200 completed history messages force the deterministic rollover
      // compaction path (AGENT_MAX_HISTORY_MESSAGES is 200).
      const history = Array.from({ length: 200 }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `history message ${i}`,
      }));
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ history }));
      const events = await readAllSse(resp);
      expect(events.some((e) => e.type === 'context_compaction.started')).toBe(true);
      expect(events.some((e) => e.type === 'context_compaction.completed')).toBe(true);
      expect(createCompactorCalls).toBe(1);
    } finally {
      await bridge.close();
    }
  });

  it('turns an executor factory rejection into one redacted SSE failure and releases state', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const bridge = await startBridge({}, {
      createExecutor: async () => {
        throw new Error(`executor construction failed with ${SECRET_ENDPOINT_KEY}`);
      },
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(30) }));
      expect(response.status).toBe(200);
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_runtime_unavailable' });
      expect(events.some((event) => event.type === 'response.completed')).toBe(false);
      expect(JSON.stringify(events)).not.toContain(SECRET_ENDPOINT_KEY);
      await delay(0);
      expect(unhandled).toHaveLength(0);

      const health = await fetch(`${bridge.baseUrl}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody.active_turns).toBe(0);

      const retry = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(30) }));
      expect(retry.status).toBe(409);
      expect((await retry.json()).error.code).toBe('duplicate_turn');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('turns a compactor factory rejection into one redacted SSE failure and releases state', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const bridge = await startBridge({}, {
      createCompactor: async () => {
        throw new Error(`compactor construction failed with ${SECRET_ENDPOINT_KEY}`);
      },
    });
    try {
      const history = Array.from({ length: 200 }, (_, i) => ({
        role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
        content: `history message ${i}`,
      }));
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ history, turn_id: turnIdOf(31) }));
      expect(response.status).toBe(200);
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_runtime_unavailable' });
      expect(events.some((event) => event.type === 'response.completed')).toBe(false);
      expect(JSON.stringify(events)).not.toContain(SECRET_ENDPOINT_KEY);
      await delay(0);
      expect(unhandled).toHaveLength(0);

      const health = await fetch(`${bridge.baseUrl}/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody.active_turns).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('times out a pending executor factory and observes its late rejection', async () => {
    const pending = deferred<ModelExecutor>();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const bridge = await startBridge({ requestTimeoutMs: 30 }, {
      createExecutor: () => pending.promise,
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(32) }));
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        type: 'response.failed',
        code: 'agent_timeout',
        retryable: false,
      });
      const health = await fetch(`${bridge.baseUrl}/health`);
      expect((await health.json()).active_turns).toBe(0);

      pending.reject(new Error(`late executor failure with ${SECRET_ENDPOINT_KEY}`));
      await delay(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      pending.reject(new Error('cleanup'));
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('times out a pending compactor factory and observes its late rejection', async () => {
    const pending = deferred<CompactionExecutor>();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const history = Array.from({ length: 200 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `history message ${i}`,
    }));
    const bridge = await startBridge({ requestTimeoutMs: 30 }, {
      createCompactor: () => pending.promise,
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ history, turn_id: turnIdOf(33) }));
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        type: 'response.failed',
        code: 'agent_timeout',
        retryable: false,
      });
      const health = await fetch(`${bridge.baseUrl}/health`);
      expect((await health.json()).active_turns).toBe(0);

      pending.reject(new Error(`late compactor failure with ${SECRET_ENDPOINT_KEY}`));
      await delay(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      pending.reject(new Error('cleanup'));
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('disposes an executor that resolves after the timeout', async () => {
    const pending = deferred<ModelExecutor>();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const dispose = vi.fn(async () => {
      throw new Error('late executor disposal failed');
    });
    const lateExecutor: ModelExecutor = {
      streamRound: async () => ({ status: 'ok', textDelta: 'late', stopReason: 'stop' }),
      dispose,
    };
    process.on('unhandledRejection', onUnhandled);
    const bridge = await startBridge({ requestTimeoutMs: 30 }, {
      createExecutor: () => pending.promise,
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(34) }));
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        type: 'response.failed',
        code: 'agent_timeout',
        retryable: false,
      });

      pending.resolve(lateExecutor);
      await delay(0);
      await delay(0);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      pending.resolve(lateExecutor);
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('disposes a compactor that resolves after the timeout', async () => {
    const pending = deferred<CompactionExecutor>();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const dispose = vi.fn(async () => {
      throw new Error('late compactor disposal failed');
    });
    const lateCompactor: CompactionExecutor = {
      summarize: async () => ({ ok: true, summary: 'late', usage: { model_calls: 0, search_calls: 0 } }),
      dispose,
    };
    const history = Array.from({ length: 200 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `history message ${i}`,
    }));
    process.on('unhandledRejection', onUnhandled);
    const bridge = await startBridge({ requestTimeoutMs: 30 }, {
      createCompactor: () => pending.promise,
    });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({
        history,
        turn_id: turnIdOf(35),
      }));
      const events = await readAllSse(response);
      const terminals = events.filter((event) => event.type === 'response.completed' || event.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({
        type: 'response.failed',
        code: 'agent_timeout',
        retryable: false,
      });

      pending.resolve(lateCompactor);
      await delay(0);
      await delay(0);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(unhandled).toHaveLength(0);
    } finally {
      pending.resolve(lateCompactor);
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('discards a model round that settles after the deadline: one terminal, no usage, no late output', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const executor = new LateSuccessExecutor();
    const bridge = await startBridge({ requestTimeoutMs: 50 }, { executor });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(40) }));
      const events = await readAllSse(response);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout', retryable: false });
      expect(events[0].type).toBe('turn.started');
      // The late settlement must not produce usage, output, or another round.
      expect(events.some((e) => e.type === 'usage')).toBe(false);
      expect(JSON.stringify(events)).not.toContain('late success');
      await delay(20);
      expect(executor.rounds).toBe(1);
      expect(executor.disposed).toBe(1);
      const health = await fetch(`${bridge.baseUrl}/health`);
      expect((await health.json()).active_turns).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('discards a compaction summary that settles after the deadline: one terminal, no stage completion', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let compactorDisposed = 0;
    const compactor: CompactionExecutor = {
      summarize: (opts) =>
        new Promise<{ ok: true; summary: string; usage: { model_calls: number; search_calls: number } }>((resolve) => {
          const onAbort = (): void => {
            // A late compaction settlement landing after the deadline.
            setTimeout(
              () => resolve({ ok: true, summary: 'late summary', usage: { model_calls: 0, search_calls: 0 } }),
              5,
            );
          };
          if (opts.signal.aborted) onAbort();
          else opts.signal.addEventListener('abort', onAbort, { once: true });
        }),
      dispose: (): void => {
        compactorDisposed += 1;
      },
    };
    const executor = new FakeExecutor();
    const history = Array.from({ length: 200 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: `history message ${i}`,
    }));
    const bridge = await startBridge({ requestTimeoutMs: 50 }, { executor, createCompactor: () => compactor });
    try {
      const response = await postTurn(bridge.baseUrl, bridgeRequest({ history, turn_id: turnIdOf(41) }));
      const events = await readAllSse(response);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout', retryable: false });
      expect(events.map((e) => e.type)).toEqual(['turn.started', 'context_compaction.started', 'response.failed']);
      expect(JSON.stringify(events)).not.toContain('late summary');
      await delay(20);
      expect(executor.rounds).toBe(0);
      expect(compactorDisposed).toBe(1);
      const health = await fetch(`${bridge.baseUrl}/health`);
      expect((await health.json()).active_turns).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await bridge.close();
    }
  });

  it('redacts a provider error message that embeds the credential', async () => {
    const bridge = await startBridge({}, { executor: new ThrowingExecutor() });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest());
      const events = await readAllSse(resp);
      const terminal = events.find((e) => e.type === 'response.failed');
      expect(terminal && terminal.type === 'response.failed').toBe(true);
      if (terminal && terminal.type === 'response.failed') {
        expect(terminal.code).toBe('agent_runtime_unavailable');
        const message = terminal.message ?? '';
        expect(message).not.toContain(SECRET_ENDPOINT_KEY);
      }
      const text = JSON.stringify(events);
      expect(text).not.toContain(SECRET_ENDPOINT_KEY);
      expect(text).not.toContain(BASE_TOKEN);
    } finally {
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Concurrency, queue, idempotency
// ---------------------------------------------------------------------------

describe('turn coordination', () => {
  it('rejects a second turn for the same conversation while one is active', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({}, { executor });
    try {
      const first = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(1) }));
      const started = await firstEvent(first);
      expect(started.type).toBe('turn.started');
      const second = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(2) }));
      expect(second.status).toBe(409);
      const body = (await second.json()) as { error: { code: string } };
      expect(body.error.code).toBe('turn_in_progress');
      executor.release();
    } finally {
      await bridge.close();
    }
  });

  it('rejects an immediate duplicate turn_id after completion with 409 duplicate_turn', async () => {
    const bridge = await startBridge();
    try {
      const first = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(7) }));
      await readAllSse(first);
      const duplicate = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(7) }));
      expect(duplicate.status).toBe(409);
      const body = (await duplicate.json()) as { error: { code: string } };
      expect(body.error.code).toBe('duplicate_turn');
      // A brand-new turn_id for the same conversation is allowed.
      const fresh = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(8) }));
      expect(fresh.status).toBe(200);
      const events = await readAllSse(fresh);
      expect(events[events.length - 1].type).toBe('response.completed');
    } finally {
      await bridge.close();
    }
  });

  it('lets a duplicate turn_id become acceptable after the terminal TTL expires', async () => {
    let fakeNow = 1_700_000_000_000;
    const now = () => fakeNow;
    const bridge = await startBridge({ requestTimeoutMs: 5000 }, { now });
    try {
      const first = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(9) }));
      await readAllSse(first);
      const duplicate = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(9) }));
      expect(duplicate.status).toBe(409);
      fakeNow += 10 * 60 * 1000 + 1;
      const afterTtl = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(9) }));
      expect(afterTtl.status).toBe(200);
      await readAllSse(afterTtl);
    } finally {
      await bridge.close();
    }
  });

  it('queues a second turn when the instance is at capacity and starts it after release', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({ maxConcurrentTurns: 1 }, { executor });
    try {
      const first = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(10) }));
      await firstEvent(first);
      expect(executor.rounds).toBe(1);
      const second = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(2), turn_id: turnIdOf(11) }));
      expect(second.status).toBe(200); // SSE headers are streamed immediately
      await delay(30);
      expect(executor.rounds).toBe(1); // still queued behind the active turn
      executor.release(); // let the first turn finish
      const stream = readableFrom(second);
      const secondStart = await stream.next();
      expect(secondStart?.type).toBe('turn.started');
      expect(executor.rounds).toBe(2); // queued turn was granted and started
      executor.release(); // let the granted turn finish
      const rest = await readAllFrom(stream);
      expect(rest[rest.length - 1].type).toBe('response.completed');
    } finally {
      await bridge.close();
    }
  });

  it('returns 429 agent_busy when the queue is full', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({ maxConcurrentTurns: 1, maxQueue: 0 }, { executor });
    try {
      const first = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(12) }));
      await firstEvent(first);
      const second = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(3), turn_id: turnIdOf(13) }));
      expect(second.status).toBe(429);
      const body = (await second.json()) as { error: { code: string } };
      expect(body.error.code).toBe('agent_busy');
      executor.release();
    } finally {
      await bridge.close();
    }
  });

  it('enforces the per-principal active-turn limit using x-principal-id', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({}, { executor });
    const headers = { 'x-principal-id': 'principal-alice' };
    try {
      const a = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(4), turn_id: turnIdOf(14) }), { headers });
      await firstEvent(a);
      const b = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(5), turn_id: turnIdOf(15) }), { headers });
      await firstEvent(b);
      const c = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(6), turn_id: turnIdOf(16) }), { headers });
      expect(c.status).toBe(429);
      const body = (await c.json()) as { error: { code: string } };
      expect(body.error.code).toBe('agent_busy');
      executor.release();
      executor.release();
    } finally {
      await bridge.close();
    }
  });

  it('rejects a principal at its active cap before consuming global queue capacity', async () => {
    let fakeNow = 1_700_000_000_000;
    const coordinator = new TurnCoordinator(1, 2, 1, () => fakeNow);
    const active = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(30)}`,
      turnId: turnIdOf(30),
      signal: new AbortController().signal,
    });
    expect(active.kind).toBe('slot');
    if (active.kind !== 'slot') throw new Error('expected active slot');

    const atCap = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(31)}`,
      turnId: turnIdOf(31),
      signal: new AbortController().signal,
    });
    expect(atCap.kind).toBe('busy');
    expect(coordinator.active).toBe(1);
    expect(coordinator.queueDepth).toBe(0);

    const otherPrincipal = coordinator.tryAdmit({
      principal: 'principal-bob',
      key: `principal-bob\u0000${convoId(32)}`,
      turnId: turnIdOf(32),
      signal: new AbortController().signal,
    });
    expect(otherPrincipal.kind).toBe('slot');
    expect(coordinator.queueDepth).toBe(1);

    active.slot.finish(false);
    expect(coordinator.queueDepth).toBe(0);
    if (otherPrincipal.kind !== 'slot') throw new Error('expected queued slot');
    await expect(otherPrincipal.slot.wait()).resolves.toBe(true);
    otherPrincipal.slot.finish(false);
    expect(coordinator.active).toBe(0);
    fakeNow += 1;
  });

  it('retires an aborted queued slot before admitting the same conversation again', async () => {
    const coordinator = new TurnCoordinator(1, 1, 2, () => 1_700_000_000_000);
    const active = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(33)}`,
      turnId: turnIdOf(33),
      signal: new AbortController().signal,
    });
    expect(active.kind).toBe('slot');
    if (active.kind !== 'slot') throw new Error('expected active slot');

    const queuedController = new AbortController();
    const queued = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(34)}`,
      turnId: turnIdOf(34),
      signal: queuedController.signal,
    });
    expect(queued.kind).toBe('slot');
    if (queued.kind !== 'slot') throw new Error('expected queued slot');
    expect(coordinator.queueDepth).toBe(1);

    const waiting = queued.slot.wait();
    queuedController.abort();
    await expect(waiting).resolves.toBe(false);
    expect(coordinator.queueDepth).toBe(0);

    // A new request with the same conversation key is allowed to wait again.
    const replacement = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(34)}`,
      turnId: turnIdOf(35),
      signal: new AbortController().signal,
    });
    expect(replacement.kind).toBe('slot');
    if (replacement.kind !== 'slot') throw new Error('expected replacement slot');
    expect(coordinator.queueDepth).toBe(1);

    // Cleanup from the retired slot must not clear the replacement's key.
    queued.slot.finish(false);
    const duplicateConversation = coordinator.tryAdmit({
      principal: 'principal-alice',
      key: `principal-alice\u0000${convoId(34)}`,
      turnId: turnIdOf(36),
      signal: new AbortController().signal,
    });
    expect(duplicateConversation.kind).toBe('in_progress');

    active.slot.finish(false);
    await expect(replacement.slot.wait()).resolves.toBe(true);
    replacement.slot.finish(false);
    expect(coordinator.active).toBe(0);
    expect(coordinator.queueDepth).toBe(0);
  });

  it('allows different principals to run in parallel', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({}, { executor });
    try {
      const a = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(7), turn_id: turnIdOf(17) }), { headers: { 'x-principal-id': 'p-a' } });
      const b = await postTurn(bridge.baseUrl, bridgeRequest({ conversation_id: convoId(8), turn_id: turnIdOf(18) }), { headers: { 'x-principal-id': 'p-b' } });
      expect((await firstEvent(a)).type).toBe('turn.started');
      expect((await firstEvent(b)).type).toBe('turn.started');
      executor.release();
      executor.release();
    } finally {
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Abort and timeout
// ---------------------------------------------------------------------------

describe('abort and timeout', () => {
  it('releases the slot with no terminal event when the client disconnects', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({}, { executor });
    try {
      const controller = new AbortController();
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(20) }), { signal: controller.signal });
      await firstEvent(resp);
      controller.abort();
      await delay(50);
      // Slot is released: a new turn for the same conversation can start.
      const retry = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(21) }));
      expect(retry.status).toBe(200); // slot was released by the aborted turn
      const stream = readableFrom(retry);
      expect((await stream.next())?.type).toBe('turn.started');
      executor.release(); // let the retried turn finish
      const events = await readAllFrom(stream);
      expect(events[events.length - 1].type).toBe('response.completed');
    } finally {
      await bridge.close();
    }
  });

  it('emits response.failed agent_timeout when the deadline expires', async () => {
    const executor = new BlockingExecutor();
    const bridge = await startBridge({ requestTimeoutMs: 60 }, { executor });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(22) }));
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout' });
      expect(events[0].type).toBe('turn.started');
    } finally {
      await bridge.close();
    }
  });

  it('force-releases the slot with one terminal when the executor never settles after the deadline abort (hard deadline)', async () => {
    const executor = new HangingExecutor();
    const bridge = await startBridge({ requestTimeoutMs: 60, hardDeadlineGraceMs: 250 }, { executor });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(40) }));
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout', retryable: false });
      // The hard deadline released the admission slot: a new turn for the
      // same conversation is admitted (409 turn_in_progress) instead of
      // waiting forever behind the wedged turn.
      const ctrl = new AbortController();
      const retry = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(41) }), { signal: ctrl.signal });
      expect(retry.status).toBe(200);
      const stream = readableFrom(retry);
      expect((await stream.next())?.type).toBe('turn.started');
      ctrl.abort();
      await bridge.close();
    } finally {
      await bridge.close();
    }
  });

  it('disposes the request-scoped executor and compactor when the hard-deadline backstop settles a wedged turn', async () => {
    const executor = new HangingDisposableExecutor();
    const compactor = new DisposableCompactor();
    const bridge = await startBridge(
      { requestTimeoutMs: 40, hardDeadlineGraceMs: 120 },
      { executor, createCompactor: () => compactor },
    );
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(44) }));
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout' });
      // The turn's finally is stranded (the wedged round never settles), so the
      // hard-deadline backstop itself must dispose both resources exactly once.
      expect(executor.disposed).toBe(1);
      expect(compactor.disposed).toBe(1);
      await new Promise((r) => setTimeout(r, 30));
      expect(executor.disposed).toBe(1);
      expect(compactor.disposed).toBe(1);
    } finally {
      await bridge.close();
    }
  });

  it('disposes at most once when a late round settles after the hard-deadline backstop already ran', async () => {
    const executor = new LateHangingExecutor();
    const compactor = new DisposableCompactor();
    const bridge = await startBridge(
      { requestTimeoutMs: 40, hardDeadlineGraceMs: 120 },
      { executor, createCompactor: () => compactor },
    );
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(45) }));
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout' });
      // The backstop disposed once...
      expect(executor.disposed).toBe(1);
      expect(compactor.disposed).toBe(1);
      // ...and the round's finally running afterwards must not dispose again.
      await new Promise((r) => setTimeout(r, 350));
      expect(executor.disposed).toBe(1);
      expect(compactor.disposed).toBe(1);
    } finally {
      await bridge.close();
    }
  });

  it('releases the slot and one terminal even when the turn completes but dispose never settles (hard deadline)', async () => {
    const executor = new StuckDisposeExecutor();
    const bridge = await startBridge({ requestTimeoutMs: 60, hardDeadlineGraceMs: 150 }, { executor });
    try {
      const resp = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(42) }));
      const events = await readAllSse(resp);
      const terminals = events.filter((e) => e.type === 'response.completed' || e.type === 'response.failed');
      expect(terminals).toHaveLength(1);
      expect(terminals[0]).toMatchObject({ type: 'response.failed', code: 'agent_timeout', retryable: false });
      const ctrl = new AbortController();
      const retry = await postTurn(bridge.baseUrl, bridgeRequest({ turn_id: turnIdOf(43) }), { signal: ctrl.signal });
      expect(retry.status).toBe(200);
      ctrl.abort();
      await bridge.close();
    } finally {
      await bridge.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Auth helper and coordinator internals
// ---------------------------------------------------------------------------

describe('POST /probe-session', () => {
  it('rejects requests without a bearer token with 401', async () => {
    const bridge = await startBridge({}, { probeSession: async () => ({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }) });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'vllm-secret-key',
          supportsImages: false,
        }),
      });
      expect(response.status).toBe(401);
    } finally {
      await bridge.close();
    }
  });

  it('rejects a missing or malformed request body with 400', async () => {
    const bridge = await startBridge({}, { probeSession: async () => ({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }) });
    try {
      const badBodies: unknown[] = [
        'not json',
        { baseUrl: 'http://vllm.local:8000/v1', model: 'qwen3.8-27b-fp8' },
        {},
      ];
      for (const body of badBodies) {
        const response = await fetch(`${bridge.baseUrl}/probe-session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        });
        expect(response.status).toBe(400);
        const payload: any = await response.json().catch(() => null);
        expect(payload?.error?.code).toBe('agent_invalid_request');
      }
    } finally {
      await bridge.close();
    }
  });

  it('accepts a credential-free endpoint for the per-model SDK probe', async () => {
    let received: { baseUrl: string; model: string; apiKey: string; supportsImages: boolean } | null = null;
    const bridge = await startBridge({}, {
      probeSession: async (endpoint) => {
        received = endpoint;
        return { ok: true, tools: ['web_search'], registeredTools: ['web_search'] };
      },
    });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
        body: JSON.stringify({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: '',
          supportsImages: false,
        }),
      });
      expect(response.status).toBe(200);
      expect(received).toEqual({
        baseUrl: 'http://vllm.local:8000/v1',
        model: 'qwen3.8-27b-fp8',
        apiKey: '',
        supportsImages: false,
      });
      expect(await response.json()).toEqual({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] });
    } finally {
      await bridge.close();
    }
  });

  it('rejects a non-JSON content type with 415', async () => {
    const bridge = await startBridge({}, { probeSession: async () => ({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] }) });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', authorization: `Bearer ${BASE_TOKEN}` },
        body: 'plain',
      });
      expect(response.status).toBe(415);
    } finally {
      await bridge.close();
    }
  });

  it('proxies the selected endpoint to the dep and reports its ok/tools back', async () => {
    let received: { baseUrl: string; model: string; apiKey: string; supportsImages: boolean } | null = null;
    const bridge = await startBridge({}, {
      probeSession: async (endpoint) => {
        received = endpoint;
        return { ok: true, tools: ['web_search'], registeredTools: ['web_search'] };
      },
    });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
        body: JSON.stringify({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'vllm-secret-key',
          supportsImages: true,
          apiEndpoint: '/responses',
        }),
      });
      expect(response.status).toBe(200);
      expect(received).toEqual({
        baseUrl: 'http://vllm.local:8000/v1',
        model: 'qwen3.8-27b-fp8',
        apiKey: 'vllm-secret-key',
        supportsImages: true,
        apiEndpoint: '/responses',
      });
      const payload = await response.json();
      expect(payload).toEqual({ ok: true, tools: ['web_search'], registeredTools: ['web_search'] });
    } finally {
      await bridge.close();
    }
  });

  it('relays a probe failure as a JSON 200 with ok:false and the error string', async () => {
    const bridge = await startBridge({}, {
      probeSession: async () => ({ ok: false, tools: [], registeredTools: [], error: 'session construction exploded' }),
    });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
        body: JSON.stringify({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'vllm-secret-key',
          supportsImages: false,
        }),
      });
      expect(response.status).toBe(200);
      const payload: any = await response.json();
      expect(payload.ok).toBe(false);
      expect(payload.error).toBe('session construction exploded');
    } finally {
      await bridge.close();
    }
  });

  it('returns a terminating structured 502 when the probe dependency rejects', async () => {
    const bridge = await startBridge({}, {
      probeSession: async () => {
        throw new Error(`probe construction failed with ${SECRET_ENDPOINT_KEY}`);
      },
    });
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
        body: JSON.stringify({
          baseUrl: 'http://vllm.local:8000/v1',
          model: 'qwen3.8-27b-fp8',
          apiKey: 'vllm-secret-key',
          supportsImages: false,
        }),
      });
      expect(response.status).toBe(502);
      const payload = (await response.json()) as { error: { code: string; message?: string } };
      expect(payload.error.code).toBe('agent_runtime_unavailable');
      expect(JSON.stringify(payload)).not.toContain(SECRET_ENDPOINT_KEY);
    } finally {
      await bridge.close();
    }
  });

  it('fails closed with 501 when the probeSession dep is not wired', async () => {
    const bridge = await startBridge({});
    try {
      const response = await fetch(`${bridge.baseUrl}/probe-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
        body: JSON.stringify({ baseUrl: 'http://vllm.local:8000/v1', model: 'qwen3.8-27b-fp8', apiKey: 'vllm-secret-key' }),
      });
      expect(response.status).toBe(501);
      const payload: any = await response.json();
      expect(payload?.error?.code).toBe('agent_runtime_unavailable');
    } finally {
      await bridge.close();
    }
  });
});

describe('authorizeBearer', () => {
  it('accepts the exact token and rejects mismatches and non-Bearer schemes', () => {
    expect(authorizeBearer(`Bearer ${BASE_TOKEN}`, BASE_TOKEN)).toBe(true);
    expect(authorizeBearer(`Bearer ${BASE_TOKEN}`, 'other-token-other-token-other-token-123456')).toBe(false);
    expect(authorizeBearer(`bearer ${BASE_TOKEN}`, BASE_TOKEN)).toBe(true);
    expect(authorizeBearer(`Basic ${BASE_TOKEN}`, BASE_TOKEN)).toBe(false);
    expect(authorizeBearer(undefined, BASE_TOKEN)).toBe(false);
  });
});

describe('TurnCoordinator terminal-record eviction', () => {
  it('evicts the oldest terminal record when the 1024-record bound is reached', () => {
    let fakeNow = 1_700_000_000_000;
    const coordinator = new TurnCoordinator(4, 16, 2, () => fakeNow);
    for (let i = 0; i <= 1024; i += 1) {
      const key = `p\u0000${convoId(i)}`;
      const admitted = coordinator.tryAdmit({
        principal: 'p',
        key,
        turnId: turnIdOf(i),
        signal: new AbortController().signal,
      });
      if (admitted.kind !== 'slot') throw new Error('should admit');
      admitted.slot.finish(true); // terminal record
    }
    // The oldest turn_id was evicted, so it is no longer a duplicate.
    const replayedOld = coordinator.tryAdmit({
      principal: 'p',
      key: `p\u0000${convoId(0)}`,
      turnId: turnIdOf(0),
      signal: new AbortController().signal,
    });
    expect(replayedOld.kind).not.toBe('duplicate');
    if (replayedOld.kind === 'slot') replayedOld.slot.finish(true);
    // The most recent turn_id is still a terminal duplicate.
    const replayedNew = coordinator.tryAdmit({
      principal: 'p',
      key: `p\u0000${convoId(1023)}`,
      turnId: turnIdOf(1023),
      signal: new AbortController().signal,
    });
    expect(replayedNew.kind).toBe('duplicate');
  });
});

describe('createDisabledAgentBridgeServer', () => {
  let server: ReturnType<typeof createDisabledAgentBridgeServer>;
  let baseUrl: string;

  beforeEach(async () => {
    server = createDisabledAgentBridgeServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  it('reports 503 with ok=false and ready=false so the Hub disables the agent', async () => {
    const resp = await fetch(`${baseUrl}/health`);
    expect(resp.status).toBe(503);
    const body = await resp.json();
    expect(body.ok).toBe(false);
    expect(body.ready).toBe(false);
    expect(body.disabled).toBe(true);
    expect(body.reason).toBe('web_search_not_configured');
    expect(body.service).toBe('pi-agent');
  });

  it('never performs turn or probe work, even with a bearer header', async () => {
    const turn = await fetch(`${baseUrl}/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${BASE_TOKEN}` },
      body: JSON.stringify({}),
    });
    expect(turn.status).toBe(503);
    const probe = await fetch(`${baseUrl}/probe-session`, { method: 'POST' });
    expect(probe.status).toBe(503);
  });

  it('404s unknown routes', async () => {
    const resp = await fetch(`${baseUrl}/nope`);
    expect(resp.status).toBe(404);
  });
});
