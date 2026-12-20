/** Fake OpenAI-compatible vLLM server for spec 22 verification and TDD. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface FakeVllmOptions {
  /** Serve a native Chat-only catalog for full Hub integration tests. */
  advertiseModel?: boolean;
  model: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  finalText: string;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  failOnRound?: number;
  /**
   * Keep emitting tool calls for this many consecutive rounds (even after a
   * tool result is already in context). Lets tests drive Pi past its internal
   * per-turn model/tool round cap.
   */
  loopToolRounds?: number;
  /**
   * When set, the FIRST tool round emits this explicit PARALLEL batch of tool
   * calls (each with its own id) in one assistant message instead of the
   * single default call. Lets tests drive interleaved/parallel tool calls
   * through the genuine SDK loop.
   */
  toolCallBatch?: Array<{ id: string; name?: string; arguments: string }>;
  /**
   * Usage reported on the FINAL text round instead of the default. Lets
   * timing tests model a final round whose server-side token count differs
   * from earlier rounds (e.g. non-visible reasoning inflates it).
   */
  finalUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Optional usage reported on each tool-call round. */
  toolUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** Omit the terminal usage chunk on the final text round. */
  omitFinalUsage?: boolean;
  /** Reply with final text when no tools are supplied (e.g. native compact). */
  textWithoutTools?: boolean;
  /**
   * Sleep this many ms before every SSE write of the final text round so
   * timing tests can measure that round's wall-clock duration bridge-side.
   */
  finalRoundStaggerMs?: number;
}

export interface FakeVllmRequest {
  round: number;
  toolResultSeen: boolean;
  /** Authorization header exactly as received (proves endpoint/credential isolation). */
  auth: string;
  body: unknown;
}

export interface FakeVllmHandle {
  server: Server;
  port: number;
  baseUrl: string;
  requests: FakeVllmRequest[];
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sse(res: ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * pi-ai parses the OpenAI-style usage envelope with `prompt_tokens` /
 * `completion_tokens`; the older `input_tokens`/`output_tokens` aliases are
 * silently ignored, which would zero out billed usage in tests.
 */
function usageChunk(usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
  return {
    prompt_tokens: usage.input,
    completion_tokens: usage.output,
    prompt_tokens_details: { cached_tokens: usage.cacheRead },
    completion_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.input + usage.output,
  };
}

export async function createFakeVllm(options: FakeVllmOptions): Promise<FakeVllmHandle> {
  const requests: FakeVllmRequest[] = [];
  let round = 0;
  let toolRound = 0;
  const server = createServer(async (req, res) => {
    if (options.advertiseModel && req.method === 'GET') {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/models') { res.end(JSON.stringify({ object: 'list', data: [{ id: options.model, object: 'model', max_model_len: 32768, capabilities: { supports: { input_images: true } } }] })); return; }
      if (req.url === '/openapi.json') { res.end(JSON.stringify({ openapi: '3.1.0', paths: { '/v1/chat/completions': {} } })); return; }
    }
    if (req.method !== 'POST' || !/chat\/completions$/.test(req.url ?? '')) {
      res.writeHead(404).end();
      return;
    }
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : {};
    round += 1;
    const last = (body.messages ?? []).at(-1) ?? {};
    const toolResultSeen =
      last.role === 'tool' ||
      (Array.isArray(last.content) && last.content.some((p: { type?: string }) => p.type === 'toolResult'));
    requests.push({ round, toolResultSeen, auth: req.headers.authorization ?? '', body });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });

    if (options.failOnRound === round) {
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
      });
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [], usage: usageChunk(options.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const keepLooping = options.loopToolRounds !== undefined && round <= options.loopToolRounds;
    if ((keepLooping || !toolResultSeen) && !(options.textWithoutTools && !body.tools?.length)) {
      // First chunk declares every call header (id + name, empty arguments);
      // the second carries the full arguments per call. pi-ai pairs streamed
      // tool-call chunks by the `index` field, mirroring OpenAI's protocol.
      const batch = toolRound === 0 && options.toolCallBatch && options.toolCallBatch.length > 0
        ? options.toolCallBatch
        : [{ id: 'call_1', name: options.toolName, arguments: JSON.stringify(options.toolArgs) }];
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant', content: '',
            tool_calls: batch.map((call, i) => ({
              index: i, id: call.id, type: 'function',
              function: { name: call.name ?? options.toolName, arguments: '' },
            })),
          },
          finish_reason: null,
        }],
      });
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [{
          index: 0,
          delta: {
            tool_calls: batch.map((call, i) => ({ index: i, function: { arguments: call.arguments } })),
          },
          finish_reason: null,
        }],
      });
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      });
      if (options.toolUsage) {
        sse(res, {
          id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
          choices: [], usage: usageChunk(options.toolUsage),
        });
      }
      res.write('data: [DONE]\n\n');
      res.end();
      toolRound += 1;
      return;
    }
    const text = options.finalText;
    const half = Math.ceil(text.length / 2);
    const staggerMs = options.finalRoundStaggerMs;
    for (const part of [text.slice(0, half), text.slice(half)]) {
      if (staggerMs !== undefined) await sleep(staggerMs);
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
      });
    }
    if (staggerMs !== undefined) await sleep(staggerMs);
    sse(res, {
      id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    if (!options.omitFinalUsage) {
      if (staggerMs !== undefined) await sleep(staggerMs);
      sse(res, {
        id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: options.model,
        choices: [], usage: usageChunk(options.finalUsage ?? options.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    server, port, baseUrl: `http://127.0.0.1:${port}/v1`, requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface FakeSearxngOptions {
  results: Array<{ url: string; title: string; snippet: string }>;
  fail?: boolean;
  /** Query strings that should return an HTTP 500 (partial transport failure). */
  failQueries?: string[];
}

export interface FakeSearxngHandle {
  server: Server;
  port: number;
  queries: string[];
  close(): Promise<void>;
}

/** Minimal SearXNG JSON backend (spec 22 "Hub-owned policy extension"). */
export async function createFakeSearxng(options: FakeSearxngOptions): Promise<FakeSearxngHandle> {
  const queries: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://searxng.test');
    if (url.pathname !== '/search') {
      res.writeHead(404).end();
      return;
    }
    const q = url.searchParams.get('q') ?? '';
    queries.push(q);
    if (options.fail || options.failQueries?.includes(q)) {
      // A genuine transport failure (HTTP 500) like a real SearXNG outage.
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'backend unavailable' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: options.results }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, port, queries, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
