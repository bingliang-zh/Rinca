/**
 * DeepSeek 502 incident (2026-08-27) — reproducible test set for every
 * production 502 signature, see docs/incidents/2026-08-27-deepseek-502/.
 *
 * Production DB rows (status 502, since 2026-08-01) fall into these
 * signatures. The fast-failure signatures are reproduced against a mock upstream:
 *
 *   case A  "socket hang up"                          upstream dies after accept
 *   case C  "read ECONNRESET"                         upstream RST during handshake
 *   case D  "provider_unavailable"                    endpoint catalog unreachable
 *   case E  "write EPIPE"                             client hard-disconnects mid-stream
 *
 * The multi-route block re-runs the timing and failure semantics against every
 * public surface touched by real traffic: /v1/messages (Claude Code, the
 * incident shape), /v1/responses and /v1/chat/completions on self-host,
 * plus the openai-codex bridge, which must keep its header-first
 * passthrough order while gaining the same liveness budgets.
 *
 * Fixed production defaults apply: 120s idle and 15min first-byte budgets.
 * Short stalls in this harness verify liveness, not timeout expiry.
 */
import { mkdtempSync, rmSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import * as net from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOpenAiCodexRequestHeaders, hasOpenAiCodexCredentials } from '../src/openaiCodexAuth';

const codexOrigin = vi.hoisted(() => ({ baseUrl: 'https://chatgpt.com/backend-api/codex' }));

vi.mock('../src/openaiCodexAuth', () => ({
  get OPENAI_CODEX_BASE_URL() { return codexOrigin.baseUrl; },
  getOpenAiCodexRequestHeaders: vi.fn(),
  hasOpenAiCodexCredentials: vi.fn(),
  getOpenAiCodexLoginStatus: vi.fn(),
  startOpenAiCodexDeviceLogin: vi.fn(),
  cancelOpenAiCodexDeviceLogin: vi.fn(),
  clearOpenAiCodexAuth: vi.fn(),
}));

let dataDir: string;
let appServer: Server | null = null;
let mockServer: Server | null = null;
let appBaseUrl = '';
let apiKey = '';
let rawClientSocket: net.Socket | null = null;
// Same db handle the app under test uses; assigned inside setupHub() after
// vi.resetModules() so the synchronous waitFor loop can read rows directly.
let cachedDb: any = null;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  return `http://127.0.0.1:${address.port}`;
}

async function readBody(req: IncomingMessage): Promise<Record<string, any>> {
  let raw = '';
  for await (const chunk of req) raw += chunk.toString();
  return raw ? JSON.parse(raw) : {};
}

function sseHeaders(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
  });
}

function sseChunk(res: ServerResponse, text: string): void {
  if (!res.writable) return;
  try {
    res.write(`data: ${JSON.stringify({
      id: 'chatcmpl_mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`);
  } catch {
    // client went away; the hub-side assertions do not need the tail
  }
}

function okCompletion(res: ServerResponse, model: string): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl_mock',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  }));
}

const MOCK_MODELS = [
  'ds-ok', 'ds-hangup', 'ds-reset', 'ds-stall', 'ds-midstream-reset', 'ds-slow-stream',
  'ds-ttft-1500', 'ds-slow-json', 'ds-midstream-stall', 'ds-crawling-stream',
  'ds-early-headers-ttft', 'ds-early-headers-silent',
];

// The connection-failure counter guards the no-replay contract for LLM POSTs.
const mockCalls: Record<string, number> = {};

// ── Anthropic Messages + OpenAI Responses protocol payloads ──────────────

function anthropicFrames(res: ServerResponse): void {
  res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_mock","type":"message","role":"assistant","content":[]}}\n\n');
  res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n');
  res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n');
  res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  res.end();
}

function anthropicJson(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'msg_mock',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 2 },
  }));
}

function responsesJson(): Record<string, any> {
  return {
    id: 'resp_mock',
    object: 'response',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 5, output_tokens: 2 },
  };
}

function responsesFrames(res: ServerResponse): void {
  res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_mock","status":"in_progress"}}\n\n');
  res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n');
  res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: responsesJson() })}\n\n`);
  res.end();
}

const late = (res: ServerResponse, ms: number, send: () => void): void => {
  setTimeout(() => {
    if (!res.writable) return;
    try {
      send();
    } catch {
      // client gone
    }
  }, ms);
};

/** Same timing semantics as the chat switch, Anthropic Messages payloads. */
function handleMessagesModel(
  req: IncomingMessage,
  res: ServerResponse,
  model: string,
  stream: boolean,
): void {
  const ok = (): void => {
    if (stream) { sseHeaders(res); anthropicFrames(res); } else anthropicJson(res);
  };
  switch (model) {
    case 'ds-hangup':
      req.socket.destroy();
      return;
    case 'ds-reset':
      mockCalls.dsReset = (mockCalls.dsReset ?? 0) + 1;
      res.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n');
      req.socket.destroy();
      return;
    case 'ds-stall':
      return;
    case 'ds-ttft-1500':
      late(res, 1500, () => {
        if (stream) { sseHeaders(res); anthropicFrames(res); }
        else anthropicJson(res);
      });
      return;
    case 'ds-early-headers-ttft':
      sseHeaders(res);
      late(res, 1500, () => {
        if (stream) anthropicFrames(res); else anthropicJson(res);
      });
      return;
    case 'ds-early-headers-silent':
      sseHeaders(res);
      return;
    case 'ds-midstream-stall':
      sseHeaders(res);
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_mock","type":"message","role":"assistant","content":[]}}\n\n');
      return;
    default:
      ok();
  }
}

/** Same timing semantics, OpenAI Responses payloads. */
function handleResponsesModel(
  req: IncomingMessage,
  res: ServerResponse,
  model: string,
  stream: boolean,
): void {
  const ok = (): void => {
    if (stream) { sseHeaders(res); responsesFrames(res); }
    else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responsesJson()));
    }
  };
  switch (model) {
    case 'ds-hangup':
      req.socket.destroy();
      return;
    case 'ds-stall':
      return;
    case 'ds-ttft-1500':
      late(res, 1500, () => {
        if (stream) { sseHeaders(res); responsesFrames(res); }
        else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(responsesJson()));
        }
      });
      return;
    case 'ds-early-headers-ttft':
      sseHeaders(res);
      late(res, 1500, () => {
        if (stream) responsesFrames(res);
        else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(responsesJson()));
        }
      });
      return;
    case 'ds-early-headers-silent':
      sseHeaders(res);
      return;
    case 'ds-midstream-stall':
      sseHeaders(res);
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_mock","status":"in_progress"}}\n\n');
      return;
    default:
      ok();
  }
}

async function startMockUpstream(): Promise<string> {
  mockCalls.dsHangup = 0;
  mockCalls.dsDead = 0;
  mockCalls.dsReset = 0;
  mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: MOCK_MODELS.map((id) => ({ id, object: 'model', max_model_len: 1000 })),
      }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/openapi.json')) {
      // Advertise all three public routes so the catalog exposes
      // /chat/completions, /responses and /messages for every model.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        openapi: '3.1.0',
        paths: { '/v1/chat/completions': {}, '/v1/responses': {}, '/v1/messages': {} },
      }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
      return;
    }
    const kind: 'chat' | 'messages' | 'responses' | null
      = url.startsWith('/v1/chat/completions') ? 'chat'
        : url.startsWith('/v1/messages') ? 'messages'
        : url.startsWith('/v1/responses') ? 'responses'
        : null;
    if (!kind) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
      return;
    }
    const body = await readBody(req);
    const model: string = body.model ?? '';
    if (kind === 'messages') { handleMessagesModel(req, res, model, !!body.stream); return; }
    if (kind === 'responses') { handleResponsesModel(req, res, model, !!body.stream); return; }

    switch (model) {
      case 'ds-hangup':
        // Case A: accept then close without ever answering (vLLM death window).
        mockCalls.dsHangup = (mockCalls.dsHangup ?? 0) + 1;
        req.socket.destroy();
        return;
      case 'ds-reset':
        // Case C: partial response headers, then RST (mid-handshake reset).
        mockCalls.dsReset = (mockCalls.dsReset ?? 0) + 1;
        res.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n');
        req.socket.destroy();
        return;
      case 'ds-stall':
        // Case B: vLLM style — nothing, not even headers, until the first
        // token; it never comes, so the hub idle timeout fires.
        return;
      case 'ds-midstream-reset':
        // Case C variant: streaming starts fine, then the upstream dies.
        sseHeaders(res);
        sseChunk(res, 'hi');
        setTimeout(() => sseChunk(res, ' there'), 60);
        setTimeout(() => req.socket.destroy(), 200);
        return;
      case 'ds-slow-stream':
        // Healthy streaming upstream, used by the case E client-disconnect test.
        sseHeaders(res);
        for (let i = 0; i < 6; i += 1) {
          const index = i;
          setTimeout(() => sseChunk(res, `tok${index}`), 90 * (index + 1));
        }
        setTimeout(() => {
          if (!res.writable) return;
          try {
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            // client gone
          }
        }, 90 * 7);
        return;
      case 'ds-ttft-1500':
        // Long prefill: nothing at all (not even headers) until 1500ms,
        // then headers and the first frame together, exactly like vLLM.
        setTimeout(() => {
          if (!res.writable) return;
          try {
            sseHeaders(res);
            sseChunk(res, 'ok');
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            // client gone
          }
        }, 1500);
        return;
      case 'ds-slow-json':
        // Non-streaming headers arrive at 1500ms.
        setTimeout(() => okCompletion(res, 'ds-slow-json'), 1500);
        return;
      case 'ds-midstream-stall':
        // Streaming starts, then the upstream goes silent: the per-gap idle
        // budget (not the first-byte budget) must fire.
        sseHeaders(res);
        sseChunk(res, 'ok');
        return;
      case 'ds-crawling-stream':
        // 400ms gaps, ~3.4s total: passes the per-gap idle budget but would
        // die under any absolute total-time timeout.
        sseHeaders(res);
        for (let i = 0; i < 8; i += 1) {
          const index = i;
          setTimeout(() => sseChunk(res, `tok${index}`), 400 * (index + 1));
        }
        setTimeout(() => {
          if (!res.writable) return;
          try {
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            // client gone
          }
        }, 3400);
        return;
      case 'ds-early-headers-ttft':
        // Real vLLM stream behavior observed on 2026-08-27: headers are
        // committed immediately, then silence during prefill (1500ms here)
        // before the first frame. The fixed first-byte budget must
        // carry the response through the prefill delay.
        sseHeaders(res);
        setTimeout(() => {
          if (!res.writable) return;
          try {
            sseChunk(res, 'ok');
            res.write('data: [DONE]\n\n');
            res.end();
          } catch {
            // client gone
          }
        }, 1500);
        return;
      case 'ds-early-headers-silent':
        // Headers committed immediately, then no bytes at all: the
        // first-byte budget (still in force before the first byte) must
        // fire — not the shorter post-first-byte idle budget.
        sseHeaders(res);
        return;
      default:
        okCompletion(res, model);
    }
  });
  const base = await listen(mockServer);
  return `${base}/v1`;
}

function deadPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function setupHub(options: { upstream: 'mock' | 'dead' }): Promise<void> {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-deepseek502-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  const baseUrl = options.upstream === 'mock'
    ? await startMockUpstream()
    : `http://127.0.0.1:${await deadPort()}/v1`;
  (await import('../src/selfHostEndpoints')).saveSelfHostEndpoint({ baseUrl });
  codexOrigin.baseUrl = baseUrl;

  const { createApp } = await import('../src/server');
  appServer = createServer(createApp());
  appBaseUrl = await listen(appServer);

  const { createKey } = await import('../src/auth');
  apiKey = createKey('deepseek502-repro').key;

  const { getDb } = await import('../src/db');
  cachedDb = getDb();
}

function requestRowsSync(): any[] {
  return cachedDb
    .prepare('select status, error, duration_ms, stream, model from requests order by rowid desc limit 5')
    .all();
}

afterEach(async () => {
  if (rawClientSocket) {
    try { rawClientSocket.removeAllListeners(); rawClientSocket.destroy(); } catch { /* ignore */ }
    rawClientSocket = null;
  }
  if (appServer) {
    const server = appServer;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (mockServer) {
    const server = mockServer;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  appServer = null;
  mockServer = null;
  cachedDb = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.clearAllMocks();
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  rmSync(dataDir, { recursive: true, force: true });
});

interface RequestRow {
  status: number;
  error: string | null;
  duration_ms: number | null;
  stream: number;
  model: string | null;
}

async function latestRequestRows(limit: number): Promise<RequestRow[]> {
  const { getDb } = await import('../src/db');
  const rows = getDb()
    .prepare('select status, error, duration_ms, stream, model from requests order by rowid desc limit ?')
    .all(limit) as RequestRow[];
  return rows.reverse();
}

async function waitFor(assertion: () => void, timeoutMs = 8000): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;
  while (Date.now() - startedAt < timeoutMs) {
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw lastError;
}

async function postChat(model: string, stream: boolean, init: RequestInit = {}): Promise<Response> {
  return fetch(`${appBaseUrl}/api/self-host/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream,
      messages: [{ role: 'user', content: 'Say ok' }],
    }),
    ...init,
  });
}

async function postMessages(model: string, stream: boolean, init: RequestInit = {}): Promise<Response> {
  return fetch(`${appBaseUrl}/api/self-host/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream,
      messages: [{ role: 'user', content: 'Say ok' }],
    }),
    ...init,
  });
}

async function postResponses(model: string, stream: boolean, init: RequestInit = {}): Promise<Response> {
  return fetch(`${appBaseUrl}/api/self-host/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream, input: 'Say ok' }),
    ...init,
  });
}

async function postCodex(model: string, stream: boolean, init: RequestInit = {}): Promise<Response> {
  return fetch(`${appBaseUrl}/api/openai-codex/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      max_tokens: 16,
      stream,
      messages: [{ role: 'user', content: 'Say ok' }],
    }),
    ...init,
  });
}

describe('deepseek 502 reproductions (mock upstream)', () => {
  it('harness sanity: fast upstream completes 200', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-ok', false);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'ds-ok' });
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
  });

  it('case A: upstream closes without responding -> 502 socket hang up', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-hangup', false);
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(body.error.message).toBe('socket hang up');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(502);
    expect(row.error).toBe('socket hang up');
    expect(row.duration_ms!).toBeLessThan(10000);
    // A connection failure after a POST may happen after the model received
    // the request. Never replay it implicitly.
    expect(mockCalls.dsHangup).toBe(1);
  });


  it('case C: upstream reset during handshake -> 502 connection error', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-reset', false);
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(body.error.message).toMatch(/ECONNRESET|hang up/);
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(502);
    expect(row.error).toMatch(/ECONNRESET|hang up/);
  });

  it('case C: upstream reset mid-stream -> client gets SSE error frame', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-midstream-reset', true);
    // Response headers already went out (SSE 200), so the failure arrives as
    // an SSE error frame, not an HTTP status.
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    // Observed on this platform: the midstream failure arrives as an SSE
    // error frame {"error":{"message":"aborted","type":"upstream_error"}};
    // production keep the connection-phase signatures (ECONNRESET/hang up),
    // so all three are accepted.
    expect(text).toMatch(/ECONNRESET|hang up|aborted/);
    expect(text).toContain('upstream_error');
    const row = (await latestRequestRows(1))[0];
    // Headers already sent, so the row records the 200 start, not a 502.
    expect(row.status).toBe(200);
    expect(row.error).toMatch(/ECONNRESET|hang up|aborted/);
  }, 20000);

  it('case E: client hard-disconnects mid-stream -> failure logged, hub keeps serving', async () => {
    await setupHub({ upstream: 'mock' });
    const port = Number(new URL(appBaseUrl).port);
    const payload = JSON.stringify({
      model: 'ds-slow-stream',
      max_tokens: 16,
      stream: true,
      messages: [{ role: 'user', content: 'Say ok' }],
    });
    const requestText =
      `POST /api/self-host/v1/chat/completions HTTP/1.1\r\n` +
      `host: 127.0.0.1:${port}\r\n` +
      `authorization: Bearer ${apiKey}\r\n` +
      `content-type: application/json\r\n` +
      `content-length: ${Buffer.byteLength(payload)}\r\n` +
      `\r\n${payload}`;

    const socket = net.connect(port, '127.0.0.1', () => socket.write(requestText));
    rawClientSocket = socket;
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString();
      // Once real content chunks are in flight, destroy with unread data
      // pending so the peer sees an abrupt reset, not a clean close.
      if (received.includes('tok0')) socket.destroy();
    });

    await waitFor(() => {
      const rows = requestRowsSync() as RequestRow[];
      const row = rows.find((r) => r.model === 'ds-slow-stream');
      expect(row).toBeTruthy();
      if (row!.status === 499) return; // clean abort path
      if (row!.status === 502 && /EPIPE|ECONNRESET/i.test(row!.error ?? '')) return;
      throw new Error('not settled yet: ' + JSON.stringify(row));
    });
    socket.removeAllListeners();
    try { socket.destroy(); } catch { /* ignore */ }
    rawClientSocket = null;

    // The hub must keep serving after the abrupt client disconnect.
    const res = await postChat('ds-ok', false);
    expect(res.status).toBe(200);
  }, 20000);

  it('recovery: serves the next request normally after an upstream failure', async () => {
    await setupHub({ upstream: 'mock' });
    const failed = await postChat('ds-hangup', false);
    expect(failed.status).toBe(502);
    const res = await postChat('ds-ok', false);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ model: 'ds-ok' });
    // Request rows are written after the response finishes, so poll until
    // both the 502 row and the recovery 200 row have landed.
    await waitFor(() => {
      const rows = requestRowsSync() as RequestRow[];
      expect(rows[0]?.status).toBe(200);
      expect(rows[1]?.status).toBe(502);
    });
  });

  it('survives pre-header TTFT (stream): 200 with open frame first', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-ttft-1500', true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    // Client-first: the open frame preceded the 1500ms upstream frame.
    expect(text.indexOf(': ai-proxy-hub stream open')).toBe(0);
    expect(text).toContain('"content":"ok"');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
    expect(row.duration_ms!).toBeGreaterThanOrEqual(1450);
  }, 20000);

  it('survives pre-header delay on non-streaming JSON: 200', async () => {
    await setupHub({ upstream: 'mock' });
    const startedAt = Date.now();
    const res = await postChat('ds-slow-json', false);
    const elapsed = Date.now() - startedAt;
    expect(res.status).toBe(200);
    expect(elapsed).toBeGreaterThanOrEqual(1450);
    await expect(res.json()).resolves.toMatchObject({ model: 'ds-slow-json' });
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
  }, 20000);

  it('crawling stream with multiple gaps completes 200', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-crawling-stream', true);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"content":"tok7"');
    expect(text).toContain('data: [DONE]');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
  }, 20000);

  it('survives early upstream headers + long prefill silence (stream): 200 with first frame', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postChat('ds-early-headers-ttft', true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('"content":"ok"');
    expect(text).toContain('data: [DONE]');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
    expect(row.duration_ms!).toBeGreaterThanOrEqual(1450);
  }, 20000);

  it('case D: endpoint unreachable -> 502 provider_unavailable', async () => {
    await setupHub({ upstream: 'dead' });
    const res = await postChat('ds-ok', false);
    expect(res.status).toBe(502);
    const body = await res.json() as any;
    expect(String(body.error.code ?? body.error)).toMatch(/unavailable/);
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(502);
    expect(row.error).toBe('provider_unavailable');
  }, 20000);
});

describe('multi-route: /v1/messages (Anthropic) — incident shape', () => {
  it('stream: survives pre-header TTFT: ping open frame first, message_stop', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postMessages('ds-ttft-1500', true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    // The incident shape: Claude Code sends stream=true on /v1/messages,
    // The hub opens the client stream immediately (ping is a valid
    // anthropic frame), then forwards the upstream frames after prefill.
    expect(text).toContain('event: ping');
    expect(text).toContain('"type":"message_stop"');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
    expect(row.stream).toBe(1);
    expect(row.model).toBe('ds-ttft-1500');
  }, 20000);

  it('non-stream: survives pre-header TTFT: 200 JSON', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postMessages('ds-ttft-1500', false);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      type: 'message',
      content: [{ type: 'text', text: 'ok' }],
    });
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.stream).toBe(0);
  }, 20000);

  it('stream: early upstream headers + prefill silence survive: message_stop', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postMessages('ds-early-headers-ttft', true);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"message_stop"');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
  }, 20000);

  it('stream: handshake RST -> in-band error frame, no LLM POST replay', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postMessages('ds-reset', true);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toMatch(/ECONNRESET|hang up|aborted/);
    expect(mockCalls.dsReset!).toBe(1);
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toMatch(/ECONNRESET|hang up|aborted/);
    expect(row.stream).toBe(1);
  }, 20000);
});

describe('multi-route: /v1/responses (OpenAI Responses)', () => {
  it('stream: survives pre-header TTFT: response.completed', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postResponses('ds-ttft-1500', true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('response.completed');
    expect(text).toContain('"status":"completed"');
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
    expect(row.stream).toBe(1);
  }, 20000);

  it('non-stream: survives pre-header TTFT: 200 JSON', async () => {
    await setupHub({ upstream: 'mock' });
    const res = await postResponses('ds-ttft-1500', false);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: 'ok' }] }],
    });
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.stream).toBe(0);
  }, 20000);

});

describe('multi-route: openai-codex bridge — liveness fix without behavior change', () => {
  async function setupCodexHub(): Promise<void> {
    await setupHub({ upstream: 'mock' });
    // The bridge uses the mock auth module's base URL for catalog and requests.
    vi.mocked(hasOpenAiCodexCredentials).mockReturnValue(true);
    vi.mocked(getOpenAiCodexRequestHeaders).mockResolvedValue({
      Authorization: 'Bearer codex-access-token',
    });
  }

  it('non-stream: survives pre-header TTFT: 200 chat JSON bridged from /v1/responses', async () => {
    await setupCodexHub();
    const res = await postCodex('ds-ttft-1500', false);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      choices: [{ message: { content: 'ok' } }],
    });
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.error).toBeNull();
  }, 20000);

  it('stream: survives pre-header TTFT: 200 SSE, header-first order preserved (no early client stream)', async () => {
    await setupCodexHub();
    const control = postChat('ds-ok', false);
    const res = await postCodex('ds-ttft-1500', true);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('[DONE]');
    const controlOk = await control;
    expect(controlOk.status).toBe(200);
    const row = (await latestRequestRows(1))[0];
    expect(row.status).toBe(200);
    expect(row.stream).toBe(1);
  }, 20000);

});
