/**
 * engine-compat: the engine compatibility layer for ai-proxy-hub self-host endpoints.
 *
 * A native inference engine (Strata, TensorFold, vLLM, ...) speaks an
 * OpenAI/Anthropic-shaped HTTP API that is close to, but not equal to, the
 * self-host contract in docs/spec/20-target-self-host-vllm.md. This service sits
 * in front of one engine and answers the hub's two detection requests
 * (`GET /openapi.json`, `GET /models`) accurately. It serves no inference,
 * converts no protocol, and owns no model state.
 *
 * One profile per engine, selected by COMPAT_PROFILE. A profile decides three
 * things at once: which routes are registered, which endpoints the generated
 * openapi document declares, and the effort tiers declared per endpoint.
 * Adding an engine means adding one table entry.
 *
 * One instance per host: engines on the same machine alternate on the same
 * upstream port, so switching models changes COMPAT_PROFILE and nothing else.
 *
 * Deliberately absent:
 *   - Reasoning replay payloads. The hub drops `reasoning` input items and
 *     `encrypted_content` for non-openai-codex models before dispatch
 *     (server/src/selfHostContentCompat.ts), so no engine mints or decodes an
 *     encrypted-reasoning envelope here.
 *   - Effort alias normalization. Declared tiers are the engine's truly distinct
 *     tiers and every other accepted spelling passes through untouched.
 *   - Frontend `off`. The hub maps `off` to the engine's off tier upstream.
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import type { ModelEndpointPath } from '../../server/src/providerCatalog';
import { adaptFunctionOnlyResponses, dropHostedSearch, ToolRequestError, type DialectMap } from './tools';
export { createDialectMap, adaptResponsesResult, adaptSseEvent } from './tools';
export type { DialectMap } from './tools';
import { createDialectMap, adaptResponsesResult, adaptSseEvent } from './tools';
import { MetricsWindow, parseStrataMetrics, parseTensorFoldMetrics } from './telemetry';

type Json = Record<string, unknown>;

const ENDPOINT_PATHS: readonly ModelEndpointPath[] = ['/messages', '/chat/completions', '/responses'];

/** The engine family contract that a profile selects. */
export type CompatMode = 'strata' | 'tensorfold';

export interface CompatProfile {
  /** Selected by COMPAT_PROFILE. */
  readonly id: string;
  /** Prefix for this profile's model-fact env variables, e.g. GLM -> GLM_MODEL_CONTEXT_LENGTHS. */
  readonly envPrefix: string;
  /** Title for the generated openapi document. */
  readonly title: string;
  /** Served endpoints with the tiers declared for each. An absent key means the endpoint is not served. */
  readonly endpoints: Partial<Record<ModelEndpointPath, readonly string[]>>;
  /** Selects tool translation and telemetry normalization. */
  readonly mode: CompatMode;
  /** Headers some engines require on one endpoint, e.g. Strata's Anthropic route. */
  readonly requestHeaders?: Partial<Record<ModelEndpointPath, Readonly<Record<string, string>>>>;
}

const OFF = 'none';

export const COMPAT_PROFILES: Readonly<Record<string, CompatProfile>> = {
  /**
   * Strata on rebecca (Qwen3.8-flash). Serves all three shapes and implements
   * Codex namespace and custom tools in serve/responses.py, so nothing is
   * rewritten. Distinct tiers are four; `high` aliases `xhigh` upstream.
   */
  strata: {
    id: 'strata',
    envPrefix: 'STRATA',
    title: 'Strata (engine compatibility layer)',
    mode: 'strata',
    endpoints: {
      '/responses': [OFF, 'low', 'medium', 'xhigh'],
      '/chat/completions': [OFF, 'low', 'medium', 'xhigh'],
      '/messages': [OFF, 'low', 'medium', 'xhigh'],
    },
    requestHeaders: { '/messages': { 'anthropic-version': '2023-06-01' } },
  },
  /**
   * TensorFold DeepSeek V4.1f on spark. Distinct tiers are the seven named
   * levels. `/messages` is served but ignores the Anthropic effort field while
   * Anthropic-native `thinking.budget_tokens` still works, so it declares an
   * empty tier list: routable, with no effort control.
   */
  'tensorfold-dsv41': {
    id: 'tensorfold-dsv41',
    envPrefix: 'DSV41',
    title: 'TensorFold DSv4.1f (engine compatibility layer)',
    mode: 'tensorfold',
    endpoints: {
      '/responses': [OFF, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      '/chat/completions': [OFF, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      '/messages': [],
    },
  },
  /**
   * TensorFold GLM-5.3 on spark. Distinct tiers are four; the patched server
   * coerces the other spellings to the nearest named level. No Anthropic-shaped
   * endpoint is usable (effort ignored, `thinking` rejected), so it is absent.
   */
  'tensorfold-glm': {
    id: 'tensorfold-glm',
    envPrefix: 'GLM',
    title: 'TensorFold GLM-5.3 (engine compatibility layer)',
    mode: 'tensorfold',
    endpoints: {
      '/responses': [OFF, 'low', 'high', 'max'],
      '/chat/completions': [OFF, 'low', 'high', 'max'],
    },
  },
  /**
   * TensorFold Qwen3.8-Flash-Next on rebecca. The native server implements all
   * three request shapes, but its Responses implementation only accepts
   * function tools, so namespace and custom Codex tools are translated here.
   */
  'tensorfold-qwen38': {
    id: 'tensorfold-qwen38',
    envPrefix: 'TFQ38',
    title: 'TensorFold Qwen3.8-Flash-Next (engine compatibility layer)',
    mode: 'tensorfold',
    endpoints: {
      '/responses': [OFF, 'low', 'medium', 'xhigh'],
      '/chat/completions': [OFF, 'low', 'medium', 'xhigh'],
      '/messages': [OFF, 'low', 'medium', 'xhigh'],
    },
  },
  /**
   * Basalt on rebecca (the Strata fork, Qwen3.8-flash NVFP4). Serves the same
   * request shapes and telemetry as Strata, so the strata mode contract applies
   * unchanged; only the model-fact prefix and the served id differ.
   */
  basalt: {
    id: 'basalt',
    envPrefix: 'BASALT',
    title: 'Basalt (engine compatibility layer)',
    mode: 'strata',
    endpoints: {
      '/responses': [OFF, 'low', 'medium', 'xhigh'],
      '/chat/completions': [OFF, 'low', 'medium', 'xhigh'],
      '/messages': [OFF, 'low', 'medium', 'xhigh'],
    },
    requestHeaders: { '/messages': { 'anthropic-version': '2023-06-01' } },
  },
};

export function resolveProfile(name: string): CompatProfile {
  const profile = COMPAT_PROFILES[name];
  if (!profile) throw new Error(`unknown COMPAT_PROFILE "${name}" (known: ${Object.keys(COMPAT_PROFILES).join(', ')})`);
  return profile;
}

// --- Configuration ---------------------------------------------------------

export interface CompatConfig {
  profile: CompatProfile;
  upstreamHost: string;
  upstreamPort: number;
  listenHost: string;
  listenPort: number;
  healthTimeoutMs: number;
  /** Advertised model id -> context window. Every served id must appear. */
  contextLengths: Readonly<Record<string, number>>;
  /** Advertised ids that accept image input. */
  imageInputModelIds: ReadonlySet<string>;
  /** Verbose upstream id -> stable advertised id. */
  modelIdRewrites: Readonly<Record<string, string>>;
}

function parseJson<T>(env: NodeJS.ProcessEnv, key: string): T | undefined {
  const raw = env[key];
  if (raw === undefined || raw === '') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${key} must contain JSON`);
  }
}

/** Model facts are declared by the operator and never defaulted. */
function requireJson<T>(env: NodeJS.ProcessEnv, key: string): T {
  const value = parseJson<T>(env, key);
  if (value === undefined) throw new Error(`${key} is required`);
  return value;
}

/** `0` is accepted for the listen port so a test can bind an ephemeral port. */
function readPort(env: NodeJS.ProcessEnv, key: string, fallback: number, min = 1): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > 65535) throw new Error(`${key} must be a port number`);
  return value;
}

/**
 * Model facts have no defaults: engines do not report them, so the operator
 * declares the context window and the image-capable ids for every profile
 * prefix, and a swap updates them together with COMPAT_PROFILE. An empty image
 * list is a valid declaration; an absent variable is not. Only the id rewrite
 * map is optional, because it is needed only for verbose engine ids.
 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): CompatConfig {
  const rawHealthTimeout = env.HEALTH_TIMEOUT_MS;
  const healthTimeoutMs = rawHealthTimeout === undefined || rawHealthTimeout === '' ? 2500 : Number(rawHealthTimeout);
  if (!Number.isSafeInteger(healthTimeoutMs) || healthTimeoutMs < 1) {
    throw new Error('HEALTH_TIMEOUT_MS must be a positive integer (milliseconds)');
  }
  const profile = resolveProfile(env.COMPAT_PROFILE ?? '');
  const prefix = profile.envPrefix;
  const contextLengths = requireJson<Record<string, number>>(env, `${prefix}_MODEL_CONTEXT_LENGTHS`);
  if (Object.keys(contextLengths).length === 0) throw new Error(`${prefix}_MODEL_CONTEXT_LENGTHS must not be empty`);
  for (const [id, value] of Object.entries(contextLengths)) {
    if (!Number.isInteger(value) || value < 1) throw new Error(`${prefix}_MODEL_CONTEXT_LENGTHS["${id}"] must be a positive integer`);
  }
  return {
    profile,
    upstreamHost: env.UPSTREAM_HOST ?? '127.0.0.1',
    upstreamPort: readPort(env, 'UPSTREAM_PORT', 8080),
    listenHost: env.LISTEN_HOST ?? '0.0.0.0',
    listenPort: readPort(env, 'LISTEN_PORT', 8888, 0),
    healthTimeoutMs,
    contextLengths,
    imageInputModelIds: new Set(requireJson<string[]>(env, `${prefix}_IMAGE_INPUT_MODEL_IDS`)),
    modelIdRewrites: parseJson<Record<string, string>>(env, `${prefix}_MODEL_ID_REWRITES`) ?? {},
  };
}

// --- openapi document (generated, never read from disk) -------------------

/** The field each protocol carries effort in, as a schema fragment. */
function effortProperties(path: ModelEndpointPath, tiers: readonly string[]): Json {
  const enum_ = { type: 'string', enum: [...tiers] };
  if (path === '/responses') return { reasoning: { type: 'object', properties: { effort: enum_ } } };
  if (path === '/chat/completions') return { reasoning_effort: enum_ };
  return { output_config: { type: 'object', properties: { effort: enum_ } } };
}

export function buildOpenApiDocument(profile: CompatProfile): Json {
  const paths: Record<string, unknown> = {};
  for (const path of ENDPOINT_PATHS) {
    const tiers = profile.endpoints[path];
    if (tiers === undefined) continue;
    // An empty declaration means "served, effort not controllable": omit the
    // property instead of declaring an enum the engine would ignore.
    const properties: Json = { model: { type: 'string' } };
    if (tiers.length > 0) Object.assign(properties, effortProperties(path, tiers));
    paths[`/v1${path}`] = {
      post: {
        required: true,
        responses: { '200': { description: 'Completion response' } },
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties } } } },
      },
    };
  }
  return { openapi: '3.0.0', info: { title: profile.title, version: '1.0.0' }, paths };
}

// --- /models advertisement ------------------------------------------------

/** Add the metadata the hub requires, then apply id rewrites. */
export function patchModelsPayload(config: CompatConfig, payload: Json): Json {
  const rows = Array.isArray(payload.data) ? payload.data : [];
  const served = ENDPOINT_PATHS.filter((path) => config.profile.endpoints[path] !== undefined);
  const data = rows.map((raw) => {
    if (raw === null || typeof raw !== 'object') throw new Error('models row is not an object');
    const row = { ...(raw as Json) };
    const upstreamId = typeof row.id === 'string' ? row.id : '';
    const advertisedId = config.modelIdRewrites[upstreamId] ?? upstreamId;
    const context = config.contextLengths[advertisedId] ?? config.contextLengths[upstreamId];
    if (typeof context !== 'number') throw new Error(`undeclared context length for model "${advertisedId}"`);
    const images = config.imageInputModelIds.has(advertisedId);
    row.id = advertisedId;
    row.max_model_len = context;
    row.input_modalities = images ? ['text', 'image'] : ['text'];
    row.capabilities = {
      ...(typeof row.capabilities === 'object' && row.capabilities !== null ? row.capabilities as Json : {}),
      supports: {
        input_images: images,
        input_images_by_endpoint: Object.fromEntries(served.map((path) => [path, images])),
      },
    };
    return row;
  });
  return { ...payload, data };
}

// --- Codex Responses dialect ---------------------------------------------

const ENCRYPTED_INCLUDE = 'reasoning.encrypted_content';

/**
 * Consume the standard Messages request. An endpoint whose profile declares no
 * reasoning tiers keeps its engine's own default, so the standard off value is
 * dropped instead of reaching an engine that cannot consume it. Any other
 * thinking value the engine does support, such as a budget, passes through.
 */
export function adaptMessagesRequest(profile: CompatProfile, request: Json): Json {
  const tiers = profile.endpoints['/messages'];
  if (tiers && tiers.length > 0) return request;
  const thinking = request.thinking;
  if (!thinking || typeof thinking !== 'object' || Array.isArray(thinking)) return request;
  if ((thinking as Json).type !== 'disabled') return request;
  const body = { ...request };
  delete body.thinking;
  return body;
}

/**
 * Mode is the compatibility contract: Strata implements Codex dialects and
 * Strata telemetry natively; TensorFold receives adapted Responses and exposes
 * the fixed TensorFold telemetry envelope.
 */
export function adaptResponsesRequest(profile: CompatProfile, request: Json, map: DialectMap): Json {
  const body = dropHostedSearch(request);
  if (Array.isArray(body.include)) {
    const kept = (body.include as unknown[]).filter((value) => value !== ENCRYPTED_INCLUDE);
    if (kept.length > 0) body.include = kept; else delete body.include;
  }
  switch (profile.mode) {
    case 'strata':
      return body;
    case 'tensorfold':
      return adaptFunctionOnlyResponses(body, map);
  }
}

// --- Routing -------------------------------------------------------------

const HOP_BY_HOP = new Set(['connection', 'content-length', 'keep-alive', 'transfer-encoding', 'upgrade']);

function clientHeaders(message: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, raw] of Object.entries(message.headers)) {
    const name = key.toLowerCase();
    if (HOP_BY_HOP.has(name) || raw === undefined) continue;
    headers[name] = Array.isArray(raw) ? raw.join(', ') : raw;
  }
  return headers;
}

interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  stream?: Readable;
}

function forward(
  config: CompatConfig,
  options: { method: string; path: string; headers: Record<string, string>; body: Buffer | null; timeoutMs: number; maxBytes?: number },
): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    const upstream = httpRequest({
      host: config.upstreamHost,
      port: config.upstreamPort,
      method: options.method,
      path: options.path,
      headers: options.headers,
      timeout: options.timeoutMs,
    }, (response) => {
      if (response.statusCode === 200 && String(response.headers['content-type'] ?? '').includes('text/event-stream')) {
        resolve({ statusCode: response.statusCode, headers: { ...response.headers }, body: Buffer.alloc(0), stream: response });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (options.maxBytes && size > options.maxBytes) response.destroy(new Error('upstream_too_large'));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve({ statusCode: response.statusCode ?? 502, headers: { ...response.headers }, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('upstream_timeout')));
    upstream.on('error', reject);
    if (options.body && options.body.length > 0) upstream.write(options.body);
    upstream.end();
  });
}

/** Owns one background telemetry stream per compat server, independent of callers. */
class TelemetrySampler {
  private readonly window = new MetricsWindow();
  private baseline: ReturnType<typeof parseTensorFoldMetrics> = null;
  private result: Json | null = null;
  private sampledMono = 0;
  private working = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly config: CompatConfig) {}
  start() {
    void this.sample();
    this.timer = setInterval(() => void this.sample(), 1000);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); }
  snapshot() { return this.result && performance.now() - this.sampledMono <= 3000 ? this.result : null; }
  private async sample() {
    if (this.working) return;
    this.working = true;
    try {
      const read = (path: string) => forward(this.config, { method: 'GET', path, headers: {}, body: null, timeoutMs: this.config.healthTimeoutMs, maxBytes: 1024 * 1024 });
      const [metrics, health] = await Promise.all([read('/metrics'),
        this.config.profile.mode === 'tensorfold' ? read('/health').catch(() => null) : Promise.resolve(null)]);
      if (metrics.statusCode !== 200 || metrics.body.length > 1024 * 1024) throw new Error('metrics_unavailable');
      const wall = Date.now();
      const mono = performance.now();
      let measurement;
      if (this.config.profile.mode === 'strata') {
        measurement = parseStrataMetrics(JSON.parse(metrics.body.toString('utf8')), wall);
      } else {
        let raw: unknown = null;
        if (health?.statusCode === 200 && health.body.length <= 1024 * 1024) {
          try { raw = JSON.parse(health.body.toString('utf8')); } catch { /* Optional engine telemetry. */ }
        }
        const parsed = parseTensorFoldMetrics(metrics.body.toString('utf8'), raw, wall, this.baseline?.baseline ?? null);
        this.baseline = parsed;
        measurement = parsed?.measurement ?? null;
      }
      if (!measurement) throw new Error('invalid_metrics');
      this.result = { version: 1, backend: measurement.backend, sampled_at: new Date(wall).toISOString(),
        phase: measurement.phase, running: measurement.running, running_basis: measurement.runningBasis,
        queued: measurement.queued, capacity: measurement.capacity,
        decode: this.window.update('decode', measurement.decode, mono, wall),
        prefill: this.window.update('prefill', measurement.prefill, mono, wall) };
      this.sampledMono = mono;
    } catch { this.result = null; this.baseline = null; }
    finally { this.working = false; }
  }
}

/** The big switch: one case per public route, both `/x` and `/v1/x` spellings. */
export async function handle(
  config: CompatConfig,
  message: IncomingMessage,
  response: ServerResponse,
  telemetry: TelemetrySampler,
): Promise<void> {
  const method = message.method ?? 'GET';
  const path = (message.url ?? '/').split('?')[0];
  const send = (status: number, contentType: string, payload: Buffer) => {
    response.writeHead(status, { 'content-type': contentType });
    response.end(payload);
  };
  const json = (status: number, payload: unknown) => send(status, 'application/json', Buffer.from(JSON.stringify(payload), 'utf8'));

  switch (path) {
    case '/openapi.json':
      json(200, buildOpenApiDocument(config.profile));
      return;
    case '/health':
      try {
        const health = await forward(config, { method: 'GET', path: '/health', headers: {}, body: null, timeoutMs: config.healthTimeoutMs });
        send(health.statusCode, String(health.headers['content-type'] ?? 'application/json'), health.body);
      } catch { json(503, { ok: false, error: 'upstream_unavailable' }); }
      return;
    case '/metrics': {
      const snapshot = telemetry.snapshot();
      if (snapshot) json(200, snapshot); else json(503, { error: 'metrics_unavailable' });
      return;
    }
    case '/models':
    case '/v1/models': {
      const upstream = await forward(config, { method, path: '/v1/models', headers: clientHeaders(message), body: null, timeoutMs: 30_000 });
      if (upstream.statusCode !== 200) {
        send(upstream.statusCode, String(upstream.headers['content-type'] ?? 'application/json'), upstream.body);
        return;
      }
      json(200, patchModelsPayload(config, JSON.parse(upstream.body.toString('utf8')) as Json));
      return;
    }
    default:
      break;
  }

  const suffix = path.startsWith('/v1/') ? path.slice(3) : path;
  const endpoint = ENDPOINT_PATHS.find((candidate) => candidate === suffix);
  if (!endpoint || config.profile.endpoints[endpoint] === undefined || method !== 'POST') {
    json(404, { error: { message: `unsupported route ${method} ${path}`, type: 'invalid_request_error' } });
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  let body = Buffer.concat(chunks);
  const map = createDialectMap();
  // Only Responses carries the Codex tool dialect and only Messages carries a
  // reasoning field the engine may not consume; Chat Completions forwards as is.
  if (body.length > 0 && (endpoint === '/responses' || endpoint === '/messages')) {
    const parsed = JSON.parse(body.toString('utf8')) as Json;
    const adapted = endpoint === '/responses'
      ? adaptResponsesRequest(config.profile, parsed, map)
      : adaptMessagesRequest(config.profile, parsed);
    body = Buffer.from(JSON.stringify(adapted), 'utf8');
  }
  const headers = { ...clientHeaders(message), ...config.profile.requestHeaders?.[endpoint] };
  if (body.length > 0) headers['content-length'] = String(body.byteLength);

  const upstream = await forward(config, { method, path: `/v1${endpoint}`, headers, body, timeoutMs: 0 });
  if (upstream.stream) {
    response.writeHead(upstream.statusCode, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    // Rewrite complete events only: bytes move on as soon as a terminator lands.
    const emit = (block: string) => {
      let eventName = '';
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) { response.write(`${block}\n\n`); return; }
      for (const [name, data] of adaptSseEvent(eventName, dataLines.join('\n'), map)) {
        response.write(name ? `event: ${name}\ndata: ${data}\n\n` : `data: ${data}\n\n`);
      }
    };
    let pending = '';
    for await (const chunk of upstream.stream) {
      pending += (chunk as Buffer).toString('utf8');
      for (;;) {
        const match = /\r?\n\r?\n/.exec(pending);
        if (!match) break;
        const block = pending.slice(0, match.index);
        pending = pending.slice(match.index + match[0].length);
        if (block.trim()) emit(block);
      }
    }
    if (pending.trim()) emit(pending.replace(/\r?\n$/, ''));
    response.end();
    return;
  }
  let payload = upstream.body;
  if (upstream.statusCode === 200 && endpoint === '/responses' && payload.length > 0) {
    payload = Buffer.from(JSON.stringify(adaptResponsesResult(JSON.parse(payload.toString('utf8')) as Json, map)), 'utf8');
  }
  send(upstream.statusCode, String(upstream.headers['content-type'] ?? 'application/json'), payload);
}

export function createCompatServer(config: CompatConfig) {
  const telemetry = new TelemetrySampler(config);
  const server = createServer((message, response) => {
    handle(config, message, response, telemetry).catch((error: unknown) => {
      if (response.headersSent) { response.end(); return; }
      response.writeHead(error instanceof ToolRequestError ? 400 : 502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : 'compat_upstream_error', type: error instanceof ToolRequestError ? 'invalid_request_error' : 'upstream_error' } }));
    });
  });
  server.on('listening', () => telemetry.start());
  server.on('close', () => telemetry.stop());
  return server;
}

export async function startCompat(config: CompatConfig): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createCompatServer(config);
  await new Promise<void>((resolve) => server.listen(config.listenPort, config.listenHost, resolve));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const isMainModule = typeof require === 'function' && typeof module !== 'undefined' && require.main === module;
if (isMainModule) {
  const config = configFromEnv();
  void startCompat(config).then((started) => {
    process.stdout.write(`[engine-compat] profile=${config.profile.id} http://${config.listenHost}:${started.port} upstream=${config.upstreamHost}:${config.upstreamPort}\n`);
  }).catch((error: unknown) => {
    process.stderr.write(`[engine-compat] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
