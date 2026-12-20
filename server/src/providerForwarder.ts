import { convertSelfHostCustomToolCalls, flattenAttachedDocuments, normalizeSelfHostResponsesRequest, stripSelfHostEncryptedContent, stripSelfHostReasoningItems } from './selfHostContentCompat';
import { stripSelfHostReasoningContent, normalizeOpenAiFunctionCallOutputs } from './openaiResponsesCompat';
import { normalizeGeminiChatRequest } from './geminiChatCompat';
import { Request, Response } from 'express';
import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import { updateKey } from './auth';
import { logRequest } from './db';
import { type ModelProtocol } from './providerCatalog';
import { extractOpenAIUsage, type OpenAIUsageRaw } from './openaiUsage';
import { ProviderResolutionError, resolveProviderRoute, type EndpointKind, type ResolvedProviderRoute } from './providerResolver';
import { extractReasoningEffort, extractReasoningEnabled, requestMetadataFromBody, type RequestMetadata } from './requestMetadata';
import {
  ANTHROPIC_SSE_PING_FRAME,
  ClientSseStream,
  ClientJsonStream,
  openClientSseStream,
  openClientJsonStream,
} from './sse';
import { collectCompletedAnthropicMessageFromSse } from './anthropicMessagesCompat';
import { getBaseUrl, getCopilotToken } from './token';
import { copilotHeaders } from './proxy';
import { emitLogEvent } from './logger';
import { getOpenAiCodexRequestHeaders, OPENAI_CODEX_BASE_URL } from './openaiCodexAuth';
import { getAzureOpenAiConfig, getDeepSeekConfig, getGeminiConfig } from './serviceConfig';
import { readUpstreamBody, upstreamFirstByteTimeoutMs, upstreamTimeoutMs } from './upstream';
import {
  chatCompletionsToCodexResponses,
  collectCompletedCodexResponseFromSse,
  codexResponsesRequest,
  codexResponseToChatCompletion,
  createCodexChatStreamTransformer,
} from './openaiCodexCompat';

interface Usage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

const UNKNOWN_USAGE: Usage = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Apply provider-specific compatibility shims and model overrides, returning
 * the body to serialize to the upstream. Each shim is documented in its own
 * module (selfHostContentCompat.ts, openaiResponsesCompat.ts).
 */
function resolveWireRequestBody(
  route: ResolvedProviderRoute,
  requestBody: unknown,
): unknown {
  // Self-host Responses routes: instructions/role folding, custom tool item
  // conversion, reasoning item removal, encrypted-reasoning blob stripping,
  // and Anthropic document-block flattening (see selfHostContentCompat.ts).
  const selfHostRequestBody = route.providerId === 'self-host' && route.endpointKind === 'responses'
    ? stripSelfHostEncryptedContent(stripSelfHostReasoningItems(convertSelfHostCustomToolCalls(normalizeSelfHostResponsesRequest(requestBody))))
    : requestBody;
  // Mirror shims for the strict OpenAI input schema (see
  // openaiResponsesCompat.ts): a transcript recorded over a self-host leg
  // carries local-model reasoning content and legacy tool output shapes that
  // the routed Codex/OpenAI provider rejects. Native text/image/file content
  // arrays remain structured; OpenAI-minted encrypted reasoning is preserved
  // verbatim by the reasoning shim.
  const openAiRequestBody = route.providerId === 'openai-codex' && route.endpointKind === 'responses'
    ? normalizeOpenAiFunctionCallOutputs(stripSelfHostReasoningContent(requestBody))
    : requestBody;
  if ((route.providerId === 'azure' || route.providerId === 'deepseek') && isRecord(requestBody)) {
    return { ...requestBody, model: route.upstreamModelId };
  }
  // Google's OpenAI-compat layer is protojson-strict: OpenAI-only request
  // fields 400 it outright, and thinking models reject unsigned replayed
  // tool calls (see geminiChatCompat.ts).
  if (route.providerId === 'gemini' && route.endpointKind === 'chat') {
    return normalizeGeminiChatRequest(requestBody);
  }
  if (route.providerId === 'self-host') {
    return flattenAttachedDocuments(selfHostRequestBody);
  }
  return openAiRequestBody;
}

function parseJson(raw: string): any | null {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | null {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : null;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// The proxy authenticates the caller and owns the transport boundary. These
// headers must never be copied to a provider. Everything else is end-to-end
// metadata and should remain future-compatible by default.
const REQUEST_HEADER_DENYLIST = new Set([
  ...HOP_BY_HOP_HEADERS,
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'host',
  'content-length',
  'expect',
  'forwarded',
  'via',
  'cdn-loop',
  'x-real-ip',
  'true-client-ip',
  'origin',
  'referer',
  'x-request-id',
]);

// Ingress proxy and browser-fetch metadata describe the client-to-Hub hop.
// Forwarding them leaks caller context or makes an upstream apply its browser
// origin policy to this server-to-server request. The Hub owns public CORS.
const REQUEST_HEADER_DENYLIST_PREFIXES = ['cf-', 'x-forwarded-', 'sec-fetch-'] as const;

function isDeniedRequestHeader(name: string): boolean {
  return REQUEST_HEADER_DENYLIST.has(name)
    || REQUEST_HEADER_DENYLIST_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const RESPONSE_HEADER_DENYLIST = new Set([
  ...HOP_BY_HOP_HEADERS,
  'set-cookie',
  'content-length',
  'x-request-id',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-allow-origin',
  'access-control-expose-headers',
  'access-control-max-age',
]);

function headerText(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : null;
}

function normalizedHeaders(source: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const normalizedName = name.toLowerCase();
    if (value.length <= 64 * 1024) headers[normalizedName] = value;
  }
  return headers;
}

function forwardedRequestHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(req.headers)) {
    const normalizedName = name.toLowerCase();
    if (isDeniedRequestHeader(normalizedName)) continue;
    const value = headerText(rawValue);
    if (value !== null && value.length <= 64 * 1024) headers[normalizedName] = value;
  }
  return headers;
}

function mergeProviderHeaders(
  clientHeaders: Record<string, string>,
  providerHeaders: Record<string, string>,
  authoritativeHeaders: string[] = ['authorization'],
): Record<string, string> {
  const normalizedProviderHeaders = normalizedHeaders(providerHeaders);
  const headers = { ...normalizedProviderHeaders, ...clientHeaders };
  for (const name of authoritativeHeaders) {
    const normalizedName = name.toLowerCase();
    if (normalizedProviderHeaders[normalizedName] !== undefined) {
      headers[normalizedName] = normalizedProviderHeaders[normalizedName];
    }
  }
  return headers;
}

const upstreamHttpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
});

const upstreamHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 64,
  maxFreeSockets: 16,
});

function copyEndToEndResponseHeaders(upstream: http.IncomingMessage, res: Response): void {
  // Streaming routes open the client SSE stream (200 + flushed headers)
  // before the upstream call; copying upstream headers after that would
  // throw, and the end-to-end response is the SSE stream anyway.
  if (res.headersSent) return;
  for (const [name, rawValue] of Object.entries(upstream.headers)) {
    const normalizedName = name.toLowerCase();
    if (RESPONSE_HEADER_DENYLIST.has(normalizedName)) continue;
    const value = headerText(rawValue);
    if (value !== null && value.length <= 64 * 1024) res.setHeader(normalizedName, value);
  }
}

function safeTarget(url: string): { host: string; path: string } {
  const parsed = new URL(url);
  return {
    host: parsed.host,
    path: parsed.pathname || '/',
  };
}

function primitiveErrorDetails(source: unknown): Record<string, unknown> | undefined {
  if (!isRecord(source)) return undefined;
  const details: Record<string, unknown> = {};
  for (const [key, value] of [
    ['errorMessage', source.message],
    ['errorType', source.type],
    ['errorCode', source.code],
    ['errorParam', source.param],
  ] as const) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      details[key] = value;
    }
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function errorDetails(parsed: any): Record<string, unknown> | undefined {
  return primitiveErrorDetails(parsed?.error);
}

function sseFrameDetails(frame: string): {
  eventType: string;
  hasData: boolean;
  /** Raw parsed JSON payload of the frame's data lines, when valid JSON. */
  payload?: unknown;
  streamError?: Record<string, unknown>;
} | null {
  const eventType = frame.split('\n').find((line) => line.startsWith('event:'))?.slice(6).trim() ?? '';
  const data = frame
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n')
    .trim();
  if (!data || data === '[DONE]') return null;
  const parsed = parseJson(data);
  const parsedType = typeof parsed?.type === 'string' ? parsed.type : '';
  const response = isRecord(parsed?.response) ? parsed.response : null;
  const error = primitiveErrorDetails(parsed?.error ?? response?.error);
  const isFailure = eventType === 'error'
    || eventType.endsWith('.failed')
    || parsedType === 'error'
    || parsedType.endsWith('.failed')
    || !!error;
  return {
    eventType: eventType || parsedType,
    hasData: true,
    ...(parsed !== null ? { payload: parsed } : {}),
    ...(isFailure ? { streamError: { ...(eventType || parsedType ? { eventType: eventType || parsedType } : {}), ...(error ?? {}) } } : {}),
  };
}

/**
 * Whether a parsed SSE frame carries model-generated output tokens.
 *
 * Timestamps the first/last token frames while forwarding a stream; role,
 * lifecycle, usage and [DONE] frames are ignored. Reasoning/thinking deltas
 * and tool-call argument deltas advance the window, just like content.
 */
export function isOutputTokenPayload(protocol: ModelProtocol, payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  if (protocol === 'openai-chat-completions') {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    for (const choice of choices) {
      const delta = isRecord(choice) && isRecord(choice.delta) ? choice.delta : null;
      if (!delta) continue;
      for (const key of ['content', 'reasoning', 'reasoning_content'] as const) {
        const value = delta[key];
        if (typeof value === 'string' && value.length > 0) return true;
      }
      const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
      for (const toolCall of toolCalls) {
        const fn = isRecord(toolCall) && isRecord(toolCall.function) ? toolCall.function : null;
        if (fn && typeof fn.arguments === 'string' && fn.arguments.length > 0) return true;
      }
      const legacyFunctionCall = isRecord(delta.function_call) ? delta.function_call : null;
      if (
        legacyFunctionCall
        && typeof legacyFunctionCall.arguments === 'string'
        && legacyFunctionCall.arguments.length > 0
      ) return true;
    }
    return false;
  }
  if (protocol === 'openai-responses') {
    const type = typeof payload.type === 'string' ? payload.type : '';
    if (
      type === 'response.output_text.delta'
      || type === 'response.reasoning_text.delta'
      || type === 'response.reasoning_summary_text.delta'
      || type === 'response.function_call_arguments.delta'
    ) {
      return typeof payload.delta === 'string' && payload.delta.length > 0;
    }
    return false;
  }
  // anthropic-messages
  if (payload.type !== 'content_block_delta') return false;
  const delta = isRecord(payload.delta) ? payload.delta : null;
  if (!delta) return false;
  if (delta.type === 'text_delta') return typeof delta.text === 'string' && delta.text.length > 0;
  if (delta.type === 'thinking_delta') return typeof delta.thinking === 'string' && delta.thinking.length > 0;
  if (delta.type === 'input_json_delta') return typeof delta.partial_json === 'string' && delta.partial_json.length > 0;
  return false;
}

function upstreamResponseDetails(
  url: string,
  upstream: http.IncomingMessage,
  body?: Buffer,
): Record<string, unknown> {
  const target = safeTarget(url);
  const rateLimitHeaders: Record<string, string> = {};
  for (const name of [
    'x-ratelimit-limit-requests',
    'x-ratelimit-remaining-requests',
    'x-ratelimit-reset-requests',
    'x-ratelimit-limit-tokens',
    'x-ratelimit-remaining-tokens',
    'x-ratelimit-reset-tokens',
  ]) {
    const value = headerValue(upstream.headers, name);
    if (value !== null) rateLimitHeaders[name] = value;
  }
  const details: Record<string, unknown> = {
    targetHost: target.host,
    targetPath: target.path,
    contentType: headerValue(upstream.headers, 'content-type'),
    contentLength: headerValue(upstream.headers, 'content-length'),
    retryAfter: headerValue(upstream.headers, 'retry-after'),
    upstreamRequestId: headerValue(upstream.headers, 'x-request-id')
      ?? headerValue(upstream.headers, 'request-id'),
    responseServer: headerValue(upstream.headers, 'server'),
    rateLimits: rateLimitHeaders,
  };
  if (body) {
    details.responseBytes = body.byteLength;
    details.responseSha256 = crypto.createHash('sha256').update(body).digest('hex');
  }
  return details;
}

function usageFromOpenAI(raw: OpenAIUsageRaw | null): Usage {
  if (!raw) return UNKNOWN_USAGE;
  const usage = extractOpenAIUsage(raw);
  return usage;
}

function usageFromAnthropic(raw: any): Usage {
  const usage = raw?.usage;
  if (!isRecord(usage)) return UNKNOWN_USAGE;
  return {
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : null,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : null,
    cacheReadTokens: typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : null,
    cacheWriteTokens: typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : null,
  };
}

function usageFromJson(route: ResolvedProviderRoute, parsed: any): Usage {
  if (route.protocol === 'anthropic-messages') return usageFromAnthropic(parsed);
  return usageFromOpenAI(parsed?.usage ?? null);
}

function extractErrorMessage(parsed: any, fallback: string | null): string | null {
  if (parsed?.error) {
    if (typeof parsed.error === 'string') return parsed.error;
    if (typeof parsed.error.message === 'string') return parsed.error.message;
    return JSON.stringify(parsed.error).slice(0, 500);
  }
  return fallback;
}

function providerBaseUrl(route: ResolvedProviderRoute): string {
  const provider = route.providerId;
  const base = route.upstreamBaseUrl ?? (provider === 'openai-codex' ? OPENAI_CODEX_BASE_URL : provider === 'azure' ? getAzureOpenAiConfig()?.baseUrl : provider === 'deepseek' ? getDeepSeekConfig()?.baseUrl : provider === 'gemini' ? getGeminiConfig()?.baseUrl : '');
  if (!base) throw new Error(`${provider} base URL not set`);
  return base.replace(/\/+$/, '');
}

function providerApiKey(route: ResolvedProviderRoute): string {
  if (route.upstreamApiKey !== undefined) return route.upstreamApiKey;
  return '';
}

async function providerRequestConfig(route: ResolvedProviderRoute, req: Request, stream: boolean): Promise<{ url: string; headers: Record<string, string> }> {
  const clientHeaders = forwardedRequestHeaders(req);
  if (route.providerId === 'copilot') {
    const token = await getCopilotToken();
    const providerHeaders = copilotHeaders(token);
    if (route.protocol === 'anthropic-messages' && !clientHeaders['anthropic-version']) {
      providerHeaders['anthropic-version'] = '2023-06-01';
    }
    const headers = mergeProviderHeaders(clientHeaders, providerHeaders);
    if (stream) headers.accept = 'text/event-stream';
    return { url: `${getBaseUrl()}${route.upstreamPath}`, headers };
  }

  if (route.providerId === 'openai-codex') {
    delete clientHeaders['x-openai-internal-codex-responses-lite'];
    const codexHeaders = await getOpenAiCodexRequestHeaders();
    if (route.codexModelProfile?.useResponsesLite) {
      codexHeaders['X-OpenAI-Internal-Codex-Responses-Lite'] = 'true';
    }
    const headers = mergeProviderHeaders(
      clientHeaders,
      codexHeaders,
      ['authorization', 'chatgpt-account-id', 'x-openai-internal-codex-responses-lite'],
    );
    // The ChatGPT/Codex endpoint is an SSE transport even when ai-proxy-hub
    // aggregates the result for a non-streaming downstream caller.
    headers.accept = 'text/event-stream';
    return { url: `${providerBaseUrl(route)}${route.upstreamPath}`, headers };
  }

  if (route.providerId === 'deepseek') {
    const config = getDeepSeekConfig();
    const base = route.upstreamBaseUrl ?? config?.baseUrl;
    if (!base) throw new Error('deepseek base URL not set');
    const headers = mergeProviderHeaders(clientHeaders, { authorization: `Bearer ${config?.apiKey ?? ''}` });
    delete headers['x-api-key'];
    if (route.endpointKind === 'messages') {
      headers['x-api-key'] = config?.apiKey ?? '';
      delete headers.authorization;
    }
    if (stream) headers.accept = 'text/event-stream';
    return { url: `${base.replace(/\/+$/, '')}${route.upstreamPath}`, headers };
  }

  if (route.providerId === 'gemini') {
    const config = getGeminiConfig();
    const base = route.upstreamBaseUrl ?? config?.baseUrl;
    if (!base) throw new Error('gemini base URL not set');
    const headers = mergeProviderHeaders(clientHeaders, { authorization: `Bearer ${config?.apiKey ?? ''}` }, ['authorization']);
    delete headers['x-api-key'];
    if (stream) headers.accept = 'text/event-stream';
    return { url: `${base.replace(/\/+$/, '')}${route.upstreamPath}`, headers };
  }

  if (route.providerId === 'azure') {
    const headers = mergeProviderHeaders(
      clientHeaders,
      { 'api-key': route.upstreamApiKey ?? getAzureOpenAiConfig()?.apiKey ?? '' },
      ['api-key'],
    );
    if (stream) headers.accept = 'text/event-stream';
    return { url: `${providerBaseUrl(route)}${route.upstreamPath}`, headers };
  }

  const providerHeaders: Record<string, string> = {};
  const apiKey = providerApiKey(route);
  if (apiKey) providerHeaders.Authorization = `Bearer ${apiKey}`;
  const headers = mergeProviderHeaders(clientHeaders, providerHeaders);
  if (stream) headers.accept = 'text/event-stream';
  return { url: `${providerBaseUrl(route)}${route.upstreamPath}`, headers };
}

const CLIENT_ABORTED_MESSAGE = 'client_aborted';

interface TimedIncomingMessage extends http.IncomingMessage {
  /** Byte readers switch the post-headers gap budget from the first-byte to
   * the idle budget once the first real upstream byte arrives. */
  aihubArmIdleBudget?: () => void;
}

function makeJsonRequest(
  url: string,
  headers: Record<string, string>,
  body: Buffer,
  abortSignal?: Promise<void>,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const firstByteMs = upstreamFirstByteTimeoutMs();
    const idleMs = upstreamTimeoutMs();
    let settled = false;
    let aborted = false;
    let upstreamRef: http.IncomingMessage | null = null;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    // Pre-headers: one generous budget covering prefill/TTFT. Node keeps
    // the 'timeout' listeners registered via req.setTimeout(), so this
    // exact callback must be removed by name once the response arrives;
    // otherwise the first mid-stream idle timeout would also fire this
    // stale first-byte handler with a misleading message.
    const onFirstByteTimeout = (): void => {
      req.destroy(new Error(`upstream request timed out after ${firstByteMs}ms`));
    };
    // Post-headers: vLLM (and other engines) can commit to the response —
    // send headers — while prefill is still running, and then stay silent
    // for minutes. Until the first real body byte arrives the generous
    // first-byte budget applies to each gap; the byte reader (stream
    // forwarder or readUpstreamBody) calls aihubArmIdleBudget() on its
    // first data event, which shortens the budget to the per-gap idle
    // timeout. Do NOT attach a 'data' listener here: a bare listener puts
    // the IncomingMessage into flowing mode and consumes the first chunk
    // before the real reader attaches (lost frame or hung non-stream read).
    let postHeadersBudgetMs = firstByteMs;
    const onGapTimeout = (): void => {
      upstreamRef?.destroy(new Error(`upstream request timed out after ${postHeadersBudgetMs}ms`));
    };
    const onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      req.destroy(new Error(CLIENT_ABORTED_MESSAGE));
    };

    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        agent: parsed.protocol === 'https:' ? upstreamHttpsAgent : upstreamHttpAgent,
        headers: {
          ...headers,
          'content-type': headers['content-type'] ?? 'application/json',
          'content-length': body.byteLength,
        },
      },
      (upstream: http.IncomingMessage) => {
        upstreamRef = upstream;
        if (settled) return;
        settled = true;
        req.removeListener('timeout', onFirstByteTimeout);
        postHeadersBudgetMs = firstByteMs;
        upstream.setTimeout(firstByteMs, onGapTimeout);
        (upstream as TimedIncomingMessage).aihubArmIdleBudget = () => {
          if (postHeadersBudgetMs === idleMs) return;
          postHeadersBudgetMs = idleMs;
          upstreamRef?.setTimeout(idleMs, onGapTimeout);
        };
        resolve(upstream);
      },
    );
    req.setTimeout(firstByteMs, onFirstByteTimeout);
    req.on('error', (error) => fail(aborted ? new Error(CLIENT_ABORTED_MESSAGE) : error));
    if (abortSignal) abortSignal.then(onAbort, () => undefined);
    req.write(body);
    req.end();
  });
}

function sendResolutionError(res: Response, endpointKind: EndpointKind, err: ProviderResolutionError): void {
  if (endpointKind === 'messages') {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  res.status(err.status).json({
    error: {
      message: err.message,
      type: 'invalid_request_error',
      code: err.code,
    },
  });
}

function writeForwardLog(row: {
  requestId: string;
  startedAt: number;
  apiKeyId: string | null;
  route: ResolvedProviderRoute | null;
  model: string;
  stream: boolean;
  status: number;
  error: string | null;
  usage?: Usage;
  metadata: RequestMetadata | null;
  reasoningEnabled: boolean | null;
  reasoningEffort: string | null;
  /** Moment the request finished, ms epoch; duration is derived from it. */
  endTsMs: number;
  /** First output-token frame moment, ms epoch (streaming only). */
  firstTokenTsMs: number | null;
  /** Last observed output-token moment, ms epoch (streaming only). */
  lastTokenTsMs: number | null;
}): void {
  const usage = row.usage ?? UNKNOWN_USAGE;
  logRequest({
    requestId: row.requestId,
    timestamp: row.startedAt,
    apiKeyId: row.apiKeyId,
    provider: row.route?.providerId ?? null,
    publicPath: row.route?.publicPath ?? null,
    upstreamPath: row.route?.upstreamPath ?? null,
    model: row.model,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningEnabled: row.reasoningEnabled,
    reasoningEffort: row.reasoningEffort,
    status: row.status,
    error: row.error,
    // Frozen legacy column: kept in lockstep with endTsMs for new rows so
    // old read paths see the same duration.
    durationMs: row.endTsMs - row.startedAt,
    stream: row.stream,
    metadata: row.metadata,
    endTsMs: row.endTsMs,
    firstTokenTsMs: row.firstTokenTsMs,
    lastTokenTsMs: row.lastTokenTsMs,
  });
}

function emitForwardEvent(
  event: 'request.forward.started' | 'request.forward.succeeded' | 'request.forward.failed' | 'request.stream.aborted',
  level: 'debug' | 'info' | 'warn' | 'error',
  row: {
    requestId: string;
    apiKeyId: string | null;
    route: ResolvedProviderRoute | null;
    model: string;
    publicPath: string;
    status?: number;
    durationMs?: number;
    errorCode?: string;
  },
): void {
  emitLogEvent({
    level,
    event,
    message: event === 'request.forward.started'
      ? 'Provider request forwarding started'
      : event === 'request.forward.succeeded'
        ? 'Provider request forwarding succeeded'
        : event === 'request.stream.aborted'
          ? 'Provider request stream aborted by client'
          : 'Provider request forwarding failed',
    requestId: row.requestId,
    apiKeyId: row.apiKeyId ?? undefined,
    provider: row.route?.providerId,
    model: row.model,
    publicPath: row.route?.publicPath ?? row.publicPath,
    upstreamPath: row.route?.upstreamPath,
    status: row.status,
    durationMs: row.durationMs,
    errorCode: row.errorCode,
  });
}

async function forwardNonStreaming(
  route: ResolvedProviderRoute,
  upstream: http.IncomingMessage,
  res: Response,
  clientJsonStream: ClientJsonStream | null = null,
): Promise<ForwardResult> {
  if (
    route.providerId === 'openai-codex'
    && route.endpointKind !== 'messages'
    && (upstream.statusCode ?? 502) < 400
  ) {
    clientJsonStream?.attachUpstream(upstream);
    const completed = await collectCompletedCodexResponseFromSse(upstream);
    const failed = completed.status === 'failed' || isRecord(completed.error);
    if (failed && route.endpointKind === 'chat') {
      const error = isRecord(completed.error)
        ? completed.error
        : { message: 'Codex response failed', type: 'upstream_error' };
      const raw = Buffer.from(JSON.stringify({ error }), 'utf8');
      if (clientJsonStream) {
        clientJsonStream.write(raw);
        clientJsonStream.finish();
        return {
          status: 200,
          error: extractErrorMessage({ error }, 'Codex response failed'),
          usage: usageFromJson(route, completed),
          errorDetails: errorDetails({ error }),
          responseBody: raw,
        };
      }
      res.type('application/json').status(502).send(raw);
      return {
        status: 502,
        error: extractErrorMessage({ error }, 'Codex response failed'),
        usage: usageFromJson(route, completed),
        errorDetails: errorDetails({ error }),
        responseBody: raw,
      };
    }
    const output = route.endpointKind === 'chat'
      ? codexResponseToChatCompletion(completed, route.modelId)
      : completed;
    const raw = Buffer.from(JSON.stringify(output), 'utf8');
    if (clientJsonStream) {
      clientJsonStream.write(raw);
      clientJsonStream.finish();
    } else {
      res.type('application/json').status(upstream.statusCode ?? 200).send(raw);
    }
    return {
      status: upstream.statusCode ?? 200,
      error: null,
      usage: usageFromJson(route, completed),
      responseBody: raw,
    };
  }
  const raw = await readUpstreamBody(upstream, 32 * 1024 * 1024);
  const status = upstream.statusCode ?? 502;
  const parsed = parseJson(raw.toString('utf-8'));
  if (route.providerId === 'openai-codex' && route.endpointKind === 'chat' && status < 400 && parsed) {
    res.type('application/json').status(status).send(JSON.stringify(codexResponseToChatCompletion(parsed, route.modelId)));
  } else {
    const contentType = upstream.headers['content-type'];
    if (contentType) res.setHeader('Content-Type', String(contentType));
    res.status(status).send(raw);
  }
  const error = status >= 400 ? extractErrorMessage(parsed, `upstream status ${status}`) : null;
  return {
    status,
    error,
    usage: parsed ? usageFromJson(route, parsed) : UNKNOWN_USAGE,
    errorDetails: status >= 400 ? errorDetails(parsed) : undefined,
    responseBody: raw,
  };
}

async function forwardAggregatedAnthropicMessage(
  route: ResolvedProviderRoute,
  upstream: http.IncomingMessage,
  clientStream: ClientJsonStream,
  abortSignal: Promise<void>,
): Promise<ForwardResult> {
  clientStream.attachUpstream(upstream);
  let aborted = false;
  abortSignal.then(() => {
    aborted = true;
    upstream.destroy();
  });
  try {
    if ((upstream.statusCode ?? 502) >= 400) {
      const raw = await readUpstreamBody(upstream);
      if (aborted) {
        return { status: 499, error: CLIENT_ABORTED_MESSAGE, usage: UNKNOWN_USAGE, aborted: true };
      }
      const parsed = parseJson(raw.toString('utf8'));
      const error = extractErrorMessage(parsed, `upstream status ${upstream.statusCode ?? 502}`)
        ?? `upstream status ${upstream.statusCode ?? 502}`;
      clientStream.write(isRecord(parsed) ? raw : JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: error },
      }));
      clientStream.finish();
      return {
        status: 200,
        error,
        usage: UNKNOWN_USAGE,
        errorDetails: errorDetails(parsed),
        responseBody: raw,
      };
    }
    const message = await collectCompletedAnthropicMessageFromSse(upstream, {
      onChunk: () => (upstream as TimedIncomingMessage).aihubArmIdleBudget?.(),
    });
    if (aborted) {
      return { status: 499, error: CLIENT_ABORTED_MESSAGE, usage: UNKNOWN_USAGE, aborted: true };
    }
    const raw = Buffer.from(JSON.stringify(message), 'utf8');
    clientStream.write(raw);
    clientStream.finish();
    return {
      status: upstream.statusCode ?? 200,
      error: null,
      usage: usageFromAnthropic(message),
      responseBody: raw,
    };
  } catch (err: any) {
    if (aborted) {
      return { status: 499, error: CLIENT_ABORTED_MESSAGE, usage: UNKNOWN_USAGE, aborted: true };
    }
    const message = err?.message ?? String(err);
    clientStream.writeError(message);
    clientStream.finish();
    return {
      // The JSON keepalive commits the downstream response as 200 before the
      // upstream stream is available; represent later failures in-band.
      status: 200,
      error: message,
      usage: UNKNOWN_USAGE,
    };
  }
}

function parseSseUsage(route: ResolvedProviderRoute, line: string, current: Usage): Usage {
  if (!line.startsWith('data: ')) return current;
  const data = line.slice(6).trim();
  if (!data || data === '[DONE]') return current;
  const parsed = parseJson(data);
  if (!parsed) return current;

  if (route.protocol === 'anthropic-messages') {
    if (parsed.type === 'message_start') {
      const usage = usageFromAnthropic({ usage: parsed.message?.usage });
      return { ...current, ...usage };
    }
    if (parsed.type === 'message_delta' && typeof parsed.usage?.output_tokens === 'number') {
      return { ...current, outputTokens: parsed.usage.output_tokens };
    }
    return current;
  }

  const usage = parsed?.response?.usage ?? parsed?.usage;
  return usage ? usageFromOpenAI(usage) : current;
}

async function forwardStreaming(
  route: ResolvedProviderRoute,
  upstream: http.IncomingMessage,
  res: Response,
  clientStream: ClientSseStream,
  abortSignal: Promise<void>,
  startedAt: number,
  headersDurationMs: number,
  transform?: { push(chunk: string): string; end(): string },
): Promise<ForwardResult> {
  clientStream.attachUpstream(upstream);
  let buffer = '';
  let diagnosticBuffer = '';
  let usage = UNKNOWN_USAGE;
  let error: string | null = null;
  let firstByteDurationMs: number | null = null;
  let firstEventDurationMs: number | null = null;
  let streamEventCount = 0;
  let responseBytes = 0;
  let streamError: Record<string, unknown> | undefined;
  let firstTokenTsMs: number | null = null;
  let lastTokenTsMs: number | null = null;

  // The codex chat bridge speaks Responses SSE upstream even though the
  // client-facing protocol is chat completions.
  const upstreamProtocol: ModelProtocol = route.providerId === 'openai-codex'
    ? 'openai-responses'
    : route.protocol;

  const inspectFrame = (frame: string, arrivedAt: number): void => {
    const details = sseFrameDetails(frame);
    if (!details) return;
    streamEventCount += 1;
    if (firstEventDurationMs === null) firstEventDurationMs = arrivedAt - startedAt;
    if (details.streamError && !streamError) streamError = details.streamError;
    if (isOutputTokenPayload(upstreamProtocol, details.payload)) {
      firstTokenTsMs ??= arrivedAt;
      lastTokenTsMs = arrivedAt;
    }
  };

  const metrics = (): StreamMetrics => ({
    headersDurationMs,
    firstByteDurationMs,
    firstEventDurationMs,
    streamEventCount,
    responseBytes,
    streamError,
    firstTokenTsMs,
    lastTokenTsMs,
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { status: number; error: string | null; usage: Usage; aborted?: boolean }) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, metrics: metrics() });
    };

    abortSignal.then(() => {
      upstream.destroy();
      finish({ status: 499, error: 'client_aborted', usage, aborted: true });
    });

    upstream.on('data', (chunk: Buffer) => {
      const arrivedAt = Date.now();
      responseBytes += chunk.byteLength;
      if (firstByteDurationMs === null) {
        firstByteDurationMs = arrivedAt - startedAt;
        // First real upstream byte: shorten the gap budget to the idle
        // timeout and stop hub-side keepalives (the stream is live now).
        (upstream as TimedIncomingMessage).aihubArmIdleBudget?.();
        clientStream.noteUpstreamData();
      }
      const text = chunk.toString();
      const output = transform ? transform.push(text) : text;
      if (output) res.write(output);
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) usage = parseSseUsage(route, line, usage);
      diagnosticBuffer += text.replace(/\r\n/g, '\n');
      let boundary = diagnosticBuffer.indexOf('\n\n');
      while (boundary >= 0) {
        inspectFrame(diagnosticBuffer.slice(0, boundary), arrivedAt);
        diagnosticBuffer = diagnosticBuffer.slice(boundary + 2);
        boundary = diagnosticBuffer.indexOf('\n\n');
      }
    });
    upstream.on('end', () => {
      if (diagnosticBuffer.trim()) inspectFrame(diagnosticBuffer, Date.now());
      const tail = transform?.end();
      if (tail) res.write(tail);
      clientStream.finish();
      finish({
        status: upstream.statusCode ?? 200,
        error: error ?? (typeof streamError?.errorMessage === 'string' ? streamError.errorMessage : streamError ? 'upstream_stream_error' : null),
        usage,
      });
    });
    upstream.on('error', (err: Error) => {
      error = err.message;
      clientStream.writeError(route.protocol === 'anthropic-messages' ? 'anthropic' : 'openai', err.message);
      clientStream.finish();
      finish({ status: upstream.statusCode ?? 0, error, usage });
    });
  });
}

interface StreamMetrics {
  headersDurationMs: number;
  firstByteDurationMs: number | null;
  firstEventDurationMs: number | null;
  streamEventCount: number;
  responseBytes: number;
  streamError?: Record<string, unknown>;
  firstTokenTsMs: number | null;
  lastTokenTsMs: number | null;
}

interface ForwardResult {
  status: number;
  error: string | null;
  usage: Usage;
  aborted?: boolean;
  errorDetails?: Record<string, unknown>;
  responseBody?: Buffer;
  metrics?: StreamMetrics;
}

function streamForRoute(route: ResolvedProviderRoute, res: Response, onAbort: () => void): ClientSseStream | null {
  if (route.protocol === 'anthropic-messages') {
    return openClientSseStream(res, {
      openFrame: ANTHROPIC_SSE_PING_FRAME,
      keepaliveFrame: ANTHROPIC_SSE_PING_FRAME,
      onAbort,
    });
  }
  return openClientSseStream(res, { onAbort });
}

function isCodexChatBridge(route: ResolvedProviderRoute): boolean {
  return route.providerId === 'openai-codex' && route.endpointKind === 'chat';
}

export async function handleProviderLlmRequest(
  endpointKind: EndpointKind,
  req: Request,
  res: Response,
  requestedProvider?: string,
): Promise<void> {
  const requestId = req.requestId ?? crypto.randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const startedAt = Date.now();
  const body = req.body ?? {};
  const model = typeof body.model === 'string' ? body.model : 'unknown';
  const metadata = requestMetadataFromBody(body);
  const reasoningEnabled = extractReasoningEnabled(body);
  const reasoningEffort = extractReasoningEffort(body);
  const stream = !!body.stream;
  let route: ResolvedProviderRoute | null = null;

  if (req.apiKey) updateKey(req.apiKey.id, { lastUsedAt: Date.now() });

  try {
    route = await resolveProviderRoute({
      apiKey: req.apiKey!,
      requestedProvider,
      endpointKind,
      body,
      publicPath: req.path,
    });
  } catch (err: any) {
    if (err instanceof ProviderResolutionError) {
      if (err.code === 'provider_disabled') {
        emitLogEvent({
          level: 'info',
          event: 'auth.api_key.provider_disabled',
          message: 'API key attempted to use a disabled provider',
          requestId,
          apiKeyId: req.apiKey?.id,
          model,
          publicPath: req.path,
          status: err.status,
          errorCode: err.code,
        });
      }
      emitForwardEvent('request.forward.failed', 'warn', {
        requestId,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model,
        publicPath: req.path,
        status: err.status,
        durationMs: Date.now() - startedAt,
        errorCode: err.code,
      });
      writeForwardLog({
        requestId,
        startedAt,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model,
        stream,
        status: err.status,
        error: err.code,
        metadata,
        reasoningEnabled,
        reasoningEffort,
        endTsMs: Date.now(),
        firstTokenTsMs: null,
        lastTokenTsMs: null,
      });
      sendResolutionError(res, endpointKind, err);
      return;
    }
    throw err;
  }

  let notifyAbort: (() => void) | null = null;
  let clientStream: ClientSseStream | null = null;
  let clientJsonStream: ClientJsonStream | null = null;
  let clientAborted = false;
  const abortSignal = new Promise<void>((resolve) => { notifyAbort = resolve; });
  try {
    emitForwardEvent('request.forward.started', 'debug', {
      requestId,
      apiKeyId: req.apiKey?.id ?? null,
      route,
      model: route.modelId,
      publicPath: req.path,
    });
    const aggregateAnthropicMessage = !stream
      && route.providerId === 'self-host'
      && route.endpointKind === 'messages'
      && route.protocol === 'anthropic-messages';
    const aggregateCodexResponse = !stream
      && route.providerId === 'openai-codex'
      && route.endpointKind !== 'messages';
    const upstreamStream = stream || aggregateAnthropicMessage || aggregateCodexResponse;
    // Client selectors are routing syntax, never an upstream model id.
    const canonicalBody = isRecord(body) ? { ...body, model: route.upstreamModelId } : body;
    const requestBody = isCodexChatBridge(route) && isRecord(canonicalBody)
      ? codexResponsesRequest(chatCompletionsToCodexResponses(canonicalBody), {
          forceStream: true,
          model: route.codexModelProfile,
        })
      : route.providerId === 'openai-codex' && route.endpointKind === 'responses' && isRecord(canonicalBody)
        ? codexResponsesRequest(canonicalBody, {
            forceStream: true,
            model: route.codexModelProfile,
          })
      : aggregateAnthropicMessage && isRecord(canonicalBody)
        ? { ...canonicalBody, stream: true }
        : canonicalBody;
    if (requestBody === null) return;
    const wireRequestBody = resolveWireRequestBody(route, requestBody);
    const config = await providerRequestConfig(route, req, upstreamStream);
    // Hub SSE comments/heartbeats and event accounting require plaintext.
    // Compressed bytes cannot follow already-flushed plaintext SSE headers.
    if (upstreamStream) config.headers['accept-encoding'] = 'identity';
    const serializedRequestBody = Buffer.from(JSON.stringify(wireRequestBody), 'utf8');
    const target = safeTarget(config.url);
    emitLogEvent({
      level: 'debug',
      event: 'request.upstream.request_dispatched',
      message: 'Provider request dispatched to upstream',
      requestId,
      apiKeyId: req.apiKey?.id,
      provider: route.providerId,
      model: route.modelId,
      publicPath: route.publicPath,
      upstreamPath: route.upstreamPath,
      details: {
        targetHost: target.host,
        targetPath: target.path,
        protocol: route.protocol,
        stream,
        upstreamStream,
        requestBytes: serializedRequestBody.byteLength,
        requestSha256: crypto.createHash('sha256').update(serializedRequestBody).digest('hex'),
        ...(route.providerId === 'openai-codex' ? {
          codexOriginator: config.headers.originator?.slice(0, 128),
          codexUserAgent: config.headers['user-agent']?.slice(0, 256),
          codexSessionIdPresent: config.headers['session-id'] !== undefined,
          codexThreadIdPresent: config.headers['thread-id'] !== undefined,
          codexClientRequestIdPresent: config.headers['x-client-request-id'] !== undefined,
          codexTurnStatePresent: config.headers['x-codex-turn-state'] !== undefined,
          codexInstallationIdPresent: config.headers['x-codex-installation-id'] !== undefined,
        } : {}),
      },
    });

    // For streaming requests open the client SSE stream before talking to
    // the upstream (the Codex bridge keeps its header-first error
    // passthrough): long prefill/TTFT waits then stay alive on the client
    // side via heartbeats and failures surface in-band, instead of the
    // response limbo that produced the 2026-08-27 DeepSeek 502s.
    if (stream && route.providerId !== 'openai-codex') {
      clientStream = streamForRoute(route, res, () => {
        clientAborted = true;
        notifyAbort?.();
      });
    }
    if (aggregateAnthropicMessage) {
      // A non-streaming caller cannot parse an Anthropic SSE ping. Keep the
      // application/json response syntactically valid with whitespace
      // heartbeats while the upstream stream is aggregated.
      clientJsonStream = openClientJsonStream(res, {
        protocol: 'anthropic',
        onAbort: () => {
          clientAborted = true;
          notifyAbort?.();
        },
      });
    }
    let upstream: http.IncomingMessage;
    try {
      upstream = await makeJsonRequest(config.url, config.headers, serializedRequestBody, abortSignal);
    } catch (err: any) {
      emitLogEvent({
        level: 'error',
        event: 'request.upstream.connection_failed',
        message: 'Provider upstream connection failed',
        requestId,
        apiKeyId: req.apiKey?.id,
        provider: route.providerId,
        model: route.modelId,
        publicPath: route.publicPath,
        upstreamPath: route.upstreamPath,
        status: 502,
        errorCode: 'upstream_connection_failed',
        details: {
          targetHost: target.host,
          targetPath: target.path,
          errorMessage: err?.message ?? String(err),
        },
      });
      throw err;
    }
    const upstreamHeadersDurationMs = Date.now() - startedAt;
    const shouldStream = stream && (upstream.statusCode ?? 502) < 400;
    if (aggregateCodexResponse && (upstream.statusCode ?? 502) < 400) {
      // Preserve HTTP-level Codex errors (429/4xx) by opening the JSON
      // keepalive only after the upstream status is known. A successful
      // Codex SSE stream can still fail in-band; once the keepalive is sent,
      // that failure must be represented in the JSON body with status 200.
      clientJsonStream = openClientJsonStream(res, {
        protocol: 'openai',
        onAbort: () => {
          clientAborted = true;
          notifyAbort?.();
        },
      });
    }
    copyEndToEndResponseHeaders(upstream, res);
    if (!clientStream) {
      // The Codex bridge keeps the historical order: upstream headers
      // first, so its pre-stream error statuses still pass through raw.
      clientStream = shouldStream ? streamForRoute(route, res, () => notifyAbort?.()) : null;
    }
    if (clientStream && !shouldStream) {
      // The client was promised a stream (200 + SSE headers already out):
      // an upstream error status must surface as an in-band SSE error
      // frame, mirroring the mid-stream failure row convention.
      const errorStatus = upstream.statusCode ?? 502;
      const raw = await readUpstreamBody(upstream);
      const parsed = parseJson(raw.toString('utf-8'));
      const fallback = `upstream status ${errorStatus}`;
      const message = extractErrorMessage(parsed, fallback) ?? fallback;
      clientStream.writeError(route.protocol === 'anthropic-messages' ? 'anthropic' : 'openai', message);
      clientStream.finish();
      emitLogEvent({
        level: 'warn',
        event: 'request.upstream.response_received',
        message: 'Provider upstream returned an error response',
        requestId,
        apiKeyId: req.apiKey?.id,
        provider: route.providerId,
        model: route.modelId,
        publicPath: route.publicPath,
        upstreamPath: route.upstreamPath,
        status: errorStatus,
        durationMs: Date.now() - startedAt,
        errorCode: 'upstream_error',
        details: { targetHost: target.host, targetPath: target.path, responseBytes: raw.byteLength },
      });
      emitForwardEvent('request.forward.failed', 'warn', {
        requestId,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model: route.modelId,
        publicPath: req.path,
        status: 200,
        durationMs: Date.now() - startedAt,
        errorCode: 'upstream_error',
      });
      writeForwardLog({
        requestId,
        startedAt,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model: route.modelId,
        stream,
        status: 200,
        error: message,
        metadata,
        reasoningEnabled,
        reasoningEffort,
        endTsMs: Date.now(),
        firstTokenTsMs: null,
        lastTokenTsMs: null,
      });
      return;
    }
    const transform = stream && isCodexChatBridge(route)
      ? createCodexChatStreamTransformer({
        fallbackModel: route.modelId,
        includeUsage: body?.stream_options?.include_usage === true,
      })
      : undefined;
    const result = aggregateAnthropicMessage && clientJsonStream
      ? await forwardAggregatedAnthropicMessage(route, upstream, clientJsonStream, abortSignal)
      : shouldStream && clientStream
        ? await forwardStreaming(route, upstream, res, clientStream, abortSignal, startedAt, upstreamHeadersDurationMs, transform)
        : await forwardNonStreaming(route, upstream, res, clientJsonStream);
    const upstreamStatus = upstream.statusCode ?? result.status;
    const upstreamDetails = upstreamResponseDetails(config.url, upstream, result.responseBody);
    if (result.errorDetails) upstreamDetails.error = result.errorDetails;
    if (result.metrics) {
      upstreamDetails.headersDurationMs = result.metrics.headersDurationMs;
      upstreamDetails.firstByteDurationMs = result.metrics.firstByteDurationMs;
      upstreamDetails.firstEventDurationMs = result.metrics.firstEventDurationMs;
      upstreamDetails.streamEventCount = result.metrics.streamEventCount;
      upstreamDetails.responseBytes = result.metrics.responseBytes;
      if (result.metrics.streamError) upstreamDetails.streamError = result.metrics.streamError;
    }
    const streamErrorCode = typeof result.metrics?.streamError?.errorCode === 'string'
      ? result.metrics.streamError.errorCode
      : result.metrics?.streamError
        ? 'upstream_stream_error'
        : undefined;
    if (result.metrics?.streamError) {
      emitLogEvent({
        level: 'warn',
        event: 'request.upstream.stream_error',
        message: 'Provider upstream stream contained an error event',
        requestId,
        apiKeyId: req.apiKey?.id,
        provider: route.providerId,
        model: route.modelId,
        publicPath: route.publicPath,
        upstreamPath: route.upstreamPath,
        status: upstreamStatus,
        durationMs: Date.now() - startedAt,
        errorCode: streamErrorCode,
        details: {
          ...result.metrics.streamError,
          headersDurationMs: result.metrics.headersDurationMs,
          firstByteDurationMs: result.metrics.firstByteDurationMs,
          firstEventDurationMs: result.metrics.firstEventDurationMs,
        },
      });
    }
    emitLogEvent({
      level: upstreamStatus >= 400 || !!result.metrics?.streamError ? 'warn' : 'debug',
      event: 'request.upstream.response_received',
      message: upstreamStatus >= 400
        ? 'Provider upstream returned an error response'
        : result.metrics?.streamError
          ? 'Provider upstream response contained a stream error'
          : 'Provider upstream response received',
      requestId,
      apiKeyId: req.apiKey?.id,
      provider: route.providerId,
      model: route.modelId,
      publicPath: route.publicPath,
      upstreamPath: route.upstreamPath,
      status: upstreamStatus,
      durationMs: Date.now() - startedAt,
      errorCode: (result.errorDetails?.errorCode as string | undefined) ?? streamErrorCode ?? (result.error ? 'upstream_error' : undefined),
      details: upstreamDetails,
    });
    if ('aborted' in result && result.aborted) {
      emitForwardEvent('request.stream.aborted', 'info', {
        requestId,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model: route.modelId,
        publicPath: req.path,
        status: result.status,
        durationMs: Date.now() - startedAt,
        errorCode: result.error ?? undefined,
      });
    } else {
      const forwardingFailed = result.status >= 400 || result.error !== null;
      emitForwardEvent(
        forwardingFailed ? 'request.forward.failed' : 'request.forward.succeeded',
        result.status >= 500 ? 'error' : forwardingFailed ? 'warn' : 'debug',
        {
          requestId,
          apiKeyId: req.apiKey?.id ?? null,
          route,
          model: route.modelId,
          publicPath: req.path,
          status: result.status,
          durationMs: Date.now() - startedAt,
          errorCode: streamErrorCode ?? result.error ?? undefined,
        },
      );
    }
    const endTsMs = Date.now();
    writeForwardLog({
      requestId,
      startedAt,
      apiKeyId: req.apiKey?.id ?? null,
      route,
      model: route.modelId,
      stream,
      status: result.status,
      error: result.error,
      usage: result.usage,
      metadata,
      reasoningEnabled,
      reasoningEffort,
      endTsMs,
      firstTokenTsMs: result.metrics?.firstTokenTsMs ?? null,
      lastTokenTsMs: result.metrics?.lastTokenTsMs ?? null,
    });
  } catch (err: any) {
    if (clientAborted || err?.message === CLIENT_ABORTED_MESSAGE) {
      // Client went away while we waited on the upstream (e.g. during a
      // long prefill): record 499 and keep serving instead of a bogus 502.
      emitForwardEvent('request.stream.aborted', 'info', {
        requestId,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model: route?.modelId ?? model,
        publicPath: req.path,
        status: 499,
        durationMs: Date.now() - startedAt,
        errorCode: 'client_aborted',
      });
      writeForwardLog({
        requestId,
        startedAt,
        apiKeyId: req.apiKey?.id ?? null,
        route,
        model: route?.modelId ?? model,
        stream,
        status: 499,
        error: 'client_aborted',
        metadata,
        reasoningEnabled,
        reasoningEffort,
        endTsMs: Date.now(),
        firstTokenTsMs: null,
        lastTokenTsMs: null,
      });
      return;
    }
    const message = err?.message ?? String(err);
    // If a client stream/JSON keepalive already went out (200 + opening
    // bytes), the client sees an in-band error, so the row records the 200
    // start with the error message, same convention as mid-stream failures.
    const failedStatus = clientStream || clientJsonStream ? 200 : 502;
    emitForwardEvent('request.forward.failed', 'error', {
      requestId,
      apiKeyId: req.apiKey?.id ?? null,
      route,
      model: route?.modelId ?? model,
      publicPath: req.path,
      status: failedStatus,
      durationMs: Date.now() - startedAt,
      errorCode: 'upstream_error',
    });
    writeForwardLog({
      requestId,
      startedAt,
      apiKeyId: req.apiKey?.id ?? null,
      route,
      model: route?.modelId ?? model,
      stream,
      status: failedStatus,
      error: message,
      metadata,
      reasoningEnabled,
      reasoningEffort,
      endTsMs: Date.now(),
      firstTokenTsMs: null,
      lastTokenTsMs: null,
    });
    if (clientStream) {
      clientStream.writeError(route.protocol === 'anthropic-messages' ? 'anthropic' : 'openai', message);
      clientStream.finish();
      return;
    }
    if (clientJsonStream) {
      clientJsonStream.writeError(message);
      clientJsonStream.finish();
      return;
    }
    if (!res.headersSent) {
      if (endpointKind === 'messages') res.status(502).json({ error: message, code: 'upstream_error' });
      else res.status(502).json({ error: { message, type: 'upstream_error', code: 'upstream_error' } });
    }
  }
}
