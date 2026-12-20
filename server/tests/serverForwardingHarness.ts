import { mkdtempSync, rmSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, vi } from 'vitest';
import { getCopilotModelCatalog } from '../src/copilotModels';
import { isNativeToolOutputContent } from '../src/openaiResponsesToolOutputShim';
import { getOpenAiCodexRequestHeaders, hasOpenAiCodexCredentials } from '../src/openaiCodexAuth';

vi.mock('../src/copilotModels', () => ({
  getCopilotModelCatalog: vi.fn(),
}));

vi.mock('../src/openaiCodexAuth', () => ({
  get OPENAI_CODEX_BASE_URL() { return `${upstreamBaseUrl}/v1`; },
  getOpenAiCodexRequestHeaders: vi.fn(),
  hasOpenAiCodexCredentials: vi.fn(),
}));

vi.mock('../src/openaiCodexModels', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/openaiCodexModels')>(),
  resolveCodexClientVersion: vi.fn(async () => '0.162.1'),
}));

let dataDir: string;
let appServer: Server | null = null;
let upstreamServer: Server | null = null;
let appBaseUrl = '';
let upstreamBaseUrl = '';
let lastUpstreamBody: any = null;
let lastUpstreamPath = '';
let lastUpstreamAuthorization = '';
let lastUpstreamHeaders: Record<string, string | undefined> = {};
let mockCapacityResponse = false;
let mockStreamFailureResponse = false;
let mockDelayedStreamResponse = false;
let mockDelayedCodexNonStreamingResponse = false;
let codexNonStreamingPrefillBarrier: {
  notifyUpstreamHeadersSent: () => void;
  waitForBodyRelease: Promise<void>;
  releaseBody: () => void;
} | null = null;
let mockDelayedAnthropicStreamResponse = false;
let mockNonStreamingFailureResponse = false;
let mockOrphanCodexErrorResponse = false;
let mockAnthropicStreamFailureResponse = false;
let mockCompressedResponses = false;
let lastUpstreamCodexHeaders: {
  originator?: string;
  userAgent?: string;
  sessionId?: string;
  threadId?: string;
  clientRequestId?: string;
  turnState?: string;
} = {};
const realFetch = globalThis.fetch.bind(globalThis);

async function readJson(req: IncomingMessage): Promise<any> {
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  return raw ? JSON.parse(raw) : null;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startUpstream(): Promise<void> {
  upstreamServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    lastUpstreamPath = req.url ?? '';
    lastUpstreamAuthorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    lastUpstreamHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value]),
    );
    lastUpstreamCodexHeaders = {
      originator: typeof req.headers.originator === 'string' ? req.headers.originator : undefined,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      sessionId: typeof req.headers['session-id'] === 'string' ? req.headers['session-id'] : undefined,
      threadId: typeof req.headers['thread-id'] === 'string' ? req.headers['thread-id'] : undefined,
      clientRequestId: typeof req.headers['x-client-request-id'] === 'string' ? req.headers['x-client-request-id'] : undefined,
      turnState: typeof req.headers['x-codex-turn-state'] === 'string' ? req.headers['x-codex-turn-state'] : undefined,
    };
    if (req.method === 'GET' && req.url === '/openai/v1/models/gpt-6-luna') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'gpt-6-luna-2026-09-22', object: 'model', max_model_len: 8192 }));
      return;
    }
    if (req.method === 'GET' && (req.url?.startsWith('/v1/models') || req.url === '/models' || req.url === '/openai/v1/models')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'gemma-3', object: 'model', max_model_len: 8192 },
          { id: 'gpt-6-luna', object: 'model', max_model_len: 8192 },
          { id: 'gpt-5.4', object: 'model', max_model_len: 400000 },
          {
            id: 'gpt-5.4-lite',
            object: 'model',
            max_model_len: 400000,
            use_responses_lite: true,
            support_verbosity: true,
            default_verbosity: 'low',
            default_reasoning_level: 'high',
          },
          { id: 'gpt-5.4-error', object: 'model', max_model_len: 400000 },
        ],
      }));
      return;
    }
    if (req.method === 'GET' && req.url === '/openapi.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        openapi: '3.1.0',
        paths: {
          '/v1/messages': {},
          '/v1/chat/completions': {},
          '/v1/responses': {},
        },
      }));
      return;
    }
    if (req.method === 'POST' && (req.url === '/v1/chat/completions' || req.url === '/chat/completions')) {
      lastUpstreamBody = await readJson(req);
      if (lastUpstreamBody.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write('data: {"id":"chatcmpl_stream","choices":[{"delta":{"content":"ok"}}]}\n\n');
        if (req.url === '/chat/completions') res.end('data: [DONE]\n\n');
        return;
      }
      res.setHeader('content-type', 'application/json');
      const body: any = {
        id: 'chatcmpl_test',
        object: 'chat.completion',
        model: lastUpstreamBody.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      };
      if (!lastUpstreamBody.omit_usage) body.usage = { prompt_tokens: 3, completion_tokens: 2 };
      res.end(JSON.stringify(body));
      return;
    }
    if (req.method === 'POST' && (req.url === '/v1/responses' || req.url === '/openai/v1/responses' || req.url === '/responses')) {
      lastUpstreamBody = await readJson(req);
      if (mockCompressedResponses && lastUpstreamBody.stream) {
        const frame = 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_encoding","status":"completed","output":[]}}\n\n';
        res.setHeader('content-type', 'text/event-stream');
        if (req.headers['accept-encoding'] !== 'identity') {
          res.setHeader('content-encoding', 'gzip');
          res.end(gzipSync(frame));
        } else res.end(frame);
        return;
      }
      // Model the strict OpenAI/Codex input schema for routed gpt models:
      // reasoning input items may not carry a non-empty `content` (payload
      // is sealed in encrypted_content instead), and function_call_output
      // `output` accepts strings or native text/image/file content arrays.
      // Only legacy self-host output shapes need normalization.
      if (
        typeof lastUpstreamBody.model === 'string'
        && lastUpstreamBody.model.startsWith('gpt-')
        && Array.isArray(lastUpstreamBody.input)
      ) {
        for (let index = 0; index < lastUpstreamBody.input.length; index += 1) {
          const item = lastUpstreamBody.input[index];
          if (
            item?.type === 'reasoning'
            && ((Array.isArray(item.content) && item.content.length > 0)
              || (Array.isArray(item.pending_content) && item.pending_content.length > 0))
          ) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              error: {
                message: `Invalid 'input[${index}].content': array too long. Expected an array with maximum length 0, but got an array with length ${Array.isArray(item.content) ? item.content.length : item.pending_content.length} instead.`,
                type: 'invalid_request_error',
                param: `input[${index}].content`,
                code: 'array_above_max_length',
              },
            }));
            return;
          }
          if (item?.type === 'function_call_output' && item.output !== undefined
            && !isNativeToolOutputContent(item.output)) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              error: {
                message: `Invalid 'input[${index}].output': Input should be a string or native content array`,
                type: 'invalid_request_error',
                param: `input[${index}].output`,
                code: 'string_type',
              },
            }));
            return;
          }
        }
      }
      // Model the deployed self-host adapter (vLLM v0.29.0): it rejects
      // Responses message items that still use Codex's developer role; it
      // accepts reasoning input items only in the narrow summary-only shape
      // (bare items and items carrying encrypted_content/content fail
      // Pydantic validation with a 400); and Codex custom tool items crash
      // its chat-mapping path with the "'role'" 500. The OpenAI Codex mock
      // remains permissive because that provider natively accepts all of it.
      if (
        lastUpstreamBody.model === 'gemma-3'
        && Array.isArray(lastUpstreamBody.input)
      ) {
        if (lastUpstreamBody.input.some((item: any) => item?.role === 'developer')) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unexpected message role.', type: 'upstream_error' } }));
          return;
        }
        if (
          lastUpstreamBody.input.some(
            (item: any) => item?.type === 'custom_tool_call' || item?.type === 'custom_tool_call_output',
          )
        ) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: "'role'" } }));
          return;
        }
        if (
          lastUpstreamBody.input.some((item: any) =>
            item?.type === 'reasoning'
            && (!Array.isArray(item.summary)
              || item.summary.length === 0
              || 'encrypted_content' in item
              || 'content' in item))
        ) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: "Pydantic validation: 'input' contains an unsupported reasoning item.", type: 'upstream_error' } }));
          return;
        }
      }
      if (mockCapacityResponse) {
        res.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '7',
          'x-request-id': 'upstream-capacity-test',
          'x-ratelimit-remaining-requests': '0',
        });
        res.end(JSON.stringify({
          error: {
            message: 'Selected model is at capacity. Please try a different model.',
            type: 'rate_limit_error',
            param: null,
            code: 'model_at_capacity',
          },
        }));
        return;
      }
      if (lastUpstreamBody.model === 'gpt-5.4-error') {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'invalid Codex request' } }));
        return;
      }
      if (mockStreamFailureResponse && lastUpstreamBody.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          'x-codex-turn-state': 'turn-state-from-upstream',
        });
        res.write('event: response.created\n');
        res.write('data: {"type":"response.created","response":{"id":"resp_failed","model":"gpt-5.4"}}\n\n');
        res.write('event: response.failed\n');
        res.write('data: {"type":"response.failed","response":{"id":"resp_failed","status":"failed","error":{"message":"Selected model is at capacity. Please try a different model.","type":"server_overloaded","code":"model_at_capacity"}}}\n\n');
        res.end();
        return;
      }
      if (mockNonStreamingFailureResponse && lastUpstreamBody.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write('event: response.created\n');
        res.write('data: {"type":"response.created","response":{"id":"resp_failed","status":"in_progress","output":[]}}\n\n');
        res.write('event: error\n');
        res.write('data: {"type":"error","error":{"message":"Selected model is at capacity.","type":"server_overloaded","code":"model_at_capacity"}}\n\n');
        res.write('event: response.failed\n');
        res.write('data: {"type":"response.failed","response":{"id":"resp_failed","status":"failed","error":{"message":"Selected model is at capacity.","type":"server_overloaded","code":"model_at_capacity"}}}\n\n');
        res.end();
        return;
      }
      if (mockOrphanCodexErrorResponse && lastUpstreamBody.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.write('event: error\n');
        res.write('data: {"type":"error","error":{"message":"Codex transport failed.","type":"server_error","code":"transport_failed"}}\n\n');
        res.end();
        return;
      }
      if (lastUpstreamBody.stream) {
        res.writeHead(200, {
          // The real ChatGPT/Codex endpoint can omit Content-Type even though
          // the body is SSE. Compatibility must follow the forced transport,
          // not this optional response header.
          'cache-control': 'no-cache',
        });
        if (mockDelayedCodexNonStreamingResponse) {
          res.flushHeaders();
          const barrier = codexNonStreamingPrefillBarrier;
          barrier?.notifyUpstreamHeadersSent();
          await barrier?.waitForBodyRelease;
          if (res.destroyed) return;
          res.write('event: response.created\n');
          res.write('data: {"type":"response.created","response":{"id":"resp_delayed","model":"gpt-5.4"}}\n\n');
          res.write('event: response.completed\n');
          res.write('data: {"type":"response.completed","response":{"id":"resp_delayed","model":"gpt-5.4","status":"completed","output":[],"usage":{"input_tokens":4,"output_tokens":3}}}\n\n');
          res.end();
          return;
        }
        if (mockDelayedStreamResponse) {
          setTimeout(() => {
            res.write('event: response.created\n');
            res.write('data: {"type":"response.created","response":{"id":"resp_delayed","model":"gpt-5.4"}}\n\n');
            setTimeout(() => {
              res.write('event: response.completed\n');
              res.write('data: {"type":"response.completed","response":{"id":"resp_delayed","model":"gpt-5.4","usage":{"input_tokens":4,"output_tokens":3}}}\n\n');
              res.end();
            }, 25);
          }, 25);
          return;
        }
        res.write('event: response.created\n');
        res.write('data: {"type":"response.created","response":{"id":"resp_stream","model":"gpt-5.4","created":123}}\n\n');
        res.write('event: response.output_text.delta\n');
        res.write('data: {"type":"response.output_text.delta","delta":"ok"}\n\n');
        res.write('event: response.completed\n');
        res.write('data: {"type":"response.completed","response":{"id":"resp_stream","model":"gpt-5.4","created":123,"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":4,"output_tokens":3}}}\n\n');
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'resp_test',
        object: 'response',
        model: lastUpstreamBody.model,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 4, output_tokens: 3 },
      }));
      return;
    }
    if (req.method === 'POST' && (req.url === '/v1/messages' || req.url === '/anthropic/v1/messages')) {
      lastUpstreamBody = await readJson(req);
      if (lastUpstreamBody.stream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        if (mockAnthropicStreamFailureResponse) {
          res.write('event: error\n');
          res.write('data: {"type":"error","error":{"type":"overloaded_error","message":"Anthropic transport failed."}}\n\n');
          res.end();
          return;
        }
        const sendAnthropicStream = () => {
          if (res.destroyed) return;
          res.write('event: message_start\n');
          res.write('data: {"type":"message_start","message":{"id":"msg_stream","type":"message","role":"assistant","model":"gemma-3","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}\n\n');
          res.write('event: content_block_start\n');
          res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
          res.write('event: content_block_delta\n');
          res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n');
          res.write('event: message_delta\n');
          res.write('data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}\n\n');
          res.write('event: message_stop\n');
          res.write('data: {"type":"message_stop"}\n\n');
          res.end();
        };
        if (mockDelayedAnthropicStreamResponse) {
          setTimeout(sendAnthropicStream, 500);
        } else {
          sendAnthropicStream();
        }
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.setHeader('x-future-upstream-header', 'retained');
      res.end(JSON.stringify({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: lastUpstreamBody.model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2 },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  upstreamBaseUrl = await listen(upstreamServer);
  (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl: `${upstreamBaseUrl}/v1` });
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  appServer = createServer(createApp());
  appBaseUrl = await listen(appServer);
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-forward-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.CODEX_CLIENT_VERSION = '0.145.0';
  vi.resetModules();
  vi.mocked(getCopilotModelCatalog).mockResolvedValue({
    object: 'list',
    data: [{ id: 'claude-sonnet-4.6', object: 'model', supported_endpoints: ['/v1/messages'] }],
  });
  vi.mocked(hasOpenAiCodexCredentials).mockReturnValue(false);
  vi.mocked(getOpenAiCodexRequestHeaders).mockResolvedValue({});
  await startUpstream();
  lastUpstreamBody = null;
  lastUpstreamPath = '';
  lastUpstreamHeaders = {};
  mockCapacityResponse = false;
  mockStreamFailureResponse = false;
  mockDelayedStreamResponse = false;
  mockDelayedCodexNonStreamingResponse = false;
  mockDelayedAnthropicStreamResponse = false;
  mockNonStreamingFailureResponse = false;
  mockOrphanCodexErrorResponse = false;
  mockAnthropicStreamFailureResponse = false;
  mockCompressedResponses = false;
  lastUpstreamCodexHeaders = {};
});

afterEach(async () => {
  codexNonStreamingPrefillBarrier?.releaseBody();
  codexNonStreamingPrefillBarrier = null;
  if (appServer) await new Promise<void>((resolve) => appServer!.close(() => resolve()));
  if (upstreamServer) await new Promise<void>((resolve) => upstreamServer!.close(() => resolve()));
  appServer = null;
  upstreamServer = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.SELF_HOST_BASE_URL;
  delete process.env.OPENAI_CODEX_BASE_URL;
  delete process.env.AZURE_OPENAI_ENDPOINT;
  delete process.env.AZURE_OPENAI_API_KEY;
  delete process.env.CODEX_CLIENT_VERSION;
  mockCapacityResponse = false;
  mockDelayedStreamResponse = false;
  mockDelayedCodexNonStreamingResponse = false;
  mockDelayedAnthropicStreamResponse = false;
  mockNonStreamingFailureResponse = false;
  mockOrphanCodexErrorResponse = false;
  mockAnthropicStreamFailureResponse = false;
  vi.clearAllMocks();
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

async function createApiKey(): Promise<string> {
  const { createKey } = await import('../src/auth');
  return createKey('demo').key;
}

async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}


export const state = {
  get appBaseUrl() { return appBaseUrl; },
  get upstreamBaseUrl() { return upstreamBaseUrl; },
  get lastUpstreamBody() { return lastUpstreamBody; },
  get lastUpstreamPath() { return lastUpstreamPath; },
  get lastUpstreamAuthorization() { return lastUpstreamAuthorization; },
  get lastUpstreamHeaders() { return lastUpstreamHeaders; },
  get lastUpstreamCodexHeaders() { return lastUpstreamCodexHeaders; },
  get mockCapacityResponse() { return mockCapacityResponse; },
  set mockCapacityResponse(value: boolean) { mockCapacityResponse = value; },
  get mockStreamFailureResponse() { return mockStreamFailureResponse; },
  set mockStreamFailureResponse(value: boolean) { mockStreamFailureResponse = value; },
  get mockDelayedStreamResponse() { return mockDelayedStreamResponse; },
  set mockDelayedStreamResponse(value: boolean) { mockDelayedStreamResponse = value; },
  get mockDelayedCodexNonStreamingResponse() { return mockDelayedCodexNonStreamingResponse; },
  set mockDelayedCodexNonStreamingResponse(value: boolean) { mockDelayedCodexNonStreamingResponse = value; },
  get mockDelayedAnthropicStreamResponse() { return mockDelayedAnthropicStreamResponse; },
  set mockDelayedAnthropicStreamResponse(value: boolean) { mockDelayedAnthropicStreamResponse = value; },
  get mockNonStreamingFailureResponse() { return mockNonStreamingFailureResponse; },
  set mockNonStreamingFailureResponse(value: boolean) { mockNonStreamingFailureResponse = value; },
  get mockOrphanCodexErrorResponse() { return mockOrphanCodexErrorResponse; },
  set mockOrphanCodexErrorResponse(value: boolean) { mockOrphanCodexErrorResponse = value; },
  get mockAnthropicStreamFailureResponse() { return mockAnthropicStreamFailureResponse; },
  set mockAnthropicStreamFailureResponse(value: boolean) { mockAnthropicStreamFailureResponse = value; },
  get mockCompressedResponses() { return mockCompressedResponses; },
  set mockCompressedResponses(value: boolean) { mockCompressedResponses = value; },
};

export function setCodexNonStreamingPrefillBarrier(
  barrier: typeof codexNonStreamingPrefillBarrier,
): void {
  codexNonStreamingPrefillBarrier = barrier;
}

export function setCodexCredentials(headers: Record<string, string>): void {
  vi.mocked(hasOpenAiCodexCredentials).mockReturnValue(true);
  vi.mocked(getOpenAiCodexRequestHeaders).mockResolvedValue(headers);
}

export { realFetch, createApiKey, waitFor, startApp };
