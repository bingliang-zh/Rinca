import { paths, pathBase } from './paths';
import { prepareImageRequest } from './imageRequest';
import { publicModelList } from './modelCatalogProtocol';
import { handleCodexSearch, codexSearchBodyParser } from './codexSearch';
import { upgradeComfyUIAgent } from './comfyuiAgentWebsocket';
import express, { Request, Response, NextFunction } from 'express';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import type { Socket } from 'node:net';
import session from 'express-session';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import * as path from 'path';
import { readFileSync } from 'node:fs';
import * as crypto from 'crypto';
import { verifyKeyDetailed, updateKey, canUseExtraProvider, ApiKey, TRUSTED_LAN_API_KEY_ID } from './auth';
import { EXTRA_PROVIDER, type ExtraProvider } from './providerTypes';
import { historyRouter } from './historyRoutes';
import { workspaceRouter } from './workspaceRoutes';
import { fleetDeviceRouter, fleetPublicDeviceRouter, fleetDeviceAuth } from './fleetDevices';
import { fleetConfirmEnrollmentHandler, fleetEnrollHandler, fleetEnrollTailnetKeyHandler, fleetEnrollmentsRouter } from './fleetEnrollments';
import { engineContextHandler, engineEnrollmentStatusHandler, engineEnrollHandler, engineEnrollScriptHandler, engineServicesDocsHandler, engineBinaryHandler, engineTailnetKeyHandler } from './engineEnroll';
import { startTailnetNodeRetirementWorker } from './engineHeadscale';
import { closeFleetWebSockets, registerFleetWebSocketUpgrade } from './fleetWebsocket';
import { assertNetworkModeConfig, deviceNetworkGate, hubDeviceIngressServer, hubNetworkMode } from './networkMode';
import { closeFleetBrowserSockets, issueFleetBrowserTicket, registerFleetBrowserUpgrade } from './fleetBrowserWebsocket';
import { syncTailnetPolicyAtStartup } from './tailnetPolicySync';
import { startFleetDeviceRemovalWorker } from './fleetRemoval';
import { closeUpgradedSockets } from './upgradedConnections';
import {
  ImageHistoryIntegrityError,
  ImageHistoryQuotaError,
  saveImageHistoryEntry,
} from './historyStore';
import { ImageMaterializationError, proxyImageRequest } from './images';
import { fleetGatewayArchiveBytes, fleetGatewayDownload } from './fleetGatewayDownload';
import { proxySpeechRequest } from './speech';
import type { SpeechSynthesisResult } from './ttsTypes';
import { proxyBreezeTtsRequest, BREEZE_SPEECH_PATH } from './breezeTts';
import { proxyAzureSpeechRequest } from './azureSpeech';
import {
  persistTtsHistoryEntry,
  TtsHistoryAudioTooLargeError,
  TtsHistoryQuotaError,
  TtsHistoryValidationError,
  type TtsHistoryEngine,
} from './ttsHistoryStore';
import { startComfyUIJobMonitor } from './comfyuiJobs';
import { logRequest, getDb } from './db';
import { warmUsage } from './usageJobs';
import { getExtraConfig } from './config';
import { apiKeyCanUseProvider, getAggregateModelCatalog, getProviderCatalog } from './providerCatalog';
import { isProvider } from './providers';
import { handleProviderLlmRequest } from './providerForwarder';
import { getCodexPowerShellInstaller, getCodexShellInstaller } from './codexInstaller';
import { getClaudeCodePowerShellInstaller, getClaudeCodeShellInstaller } from './claudeCodeInstaller';
import adminRouter from './admin';
import usageRouter from './usage';
import { SqliteSessionStore } from './sessionStore';
import { getAppMetadata } from './appMetadata';
import { emitLogEvent } from './logger';
import { getPublicPricingCatalog } from './pricing';
import { CREDENTIAL_FREE_BEARER_PLACEHOLDER, isTrustedLanMode, trustedLanApiKey } from './trustedLanMode';
import {
  applyComfyUIPluginAction,
  cancelComfyUIModelDownload,
  deleteComfyUIModel,
  downloadComfyUIModel,
  getComfyUIModelDownload,
  listComfyUIModelDownloads,
  listComfyUIModels,
} from './comfyuiOps';
import {
  authenticateComfyUINativeRequest,
  createComfyUINativeSession,
  comfyuiNativeProxyMiddleware,
  comfyuiNativeWorkspaceBoundary,
  upgradeComfyUINativeWebSocket,
} from './comfyuiNative';
import { recoverInterruptedAdminPreflightJob } from './preflightJob';
import { createAdminPreflightWebSocketUpgradeHandler } from './preflightWebSocket';
import { agentChatBodyParser, agentModelsHandler, handleAgentChat } from './agent';
import { startHardwareMonitorSampler } from './hardwareMonitor';

export const app = express();

export function createApp(): express.Express {
  return app;
}

// Trust the single reverse-proxy hop used by the deployed instances.
app.set('trust proxy', 1);

// ComfyUI's native frontend must receive streaming request bodies before the
// global JSON/urlencoded parsers consume them. The route is authenticated by a
// short-lived Hub-issued capability cookie and then proxied unchanged.
app.use(paths.comfyui, authenticateComfyUINativeRequest, comfyuiNativeWorkspaceBoundary, comfyuiNativeProxyMiddleware);

let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  // Fall back to an ephemeral high-entropy secret and warn loudly.
  // Sessions will not survive a restart — set SESSION_SECRET in env to fix.
  sessionSecret = crypto.randomBytes(32).toString('hex');
  if (!isTrustedLanMode()) console.warn('[security] SESSION_SECRET not set — using an ephemeral random secret. Existing admin sessions will break on restart. Set SESSION_SECRET in your env to persist sessions.');
}

app.use([paths.api.v1.search, paths.api.byProvider.search], ...codexSearchBodyParser);
const generalJsonParser = express.json({ limit: '32mb' });
// Agent chat owns a larger body parser mounted after authentication. Skipping
// the general parser here prevents anonymous callers from triggering large-body
// parsing and preserves the structured Agent response for authenticated calls.
function isAgentChatRoute(req: Request): boolean {
  return req.method === 'POST' && (req.path === paths.agent.chat || req.path === `${paths.agent.chat}/`);
}
app.use((req: Request, res: Response, next: NextFunction) => {
  if (isAgentChatRoute(req)) {
    next();
    return;
  }
  generalJsonParser(req, res, next);
});
app.use(express.urlencoded({ extended: true }));

// CORS for /api/* so browser/Tauri clients on other origins can call the
// proxy. Auth is via Bearer key, not cookie, so wildcard origin is OK.
// The method list must cover every method the /api surface serves —
// PUT/DELETE (client-history API) included, or browser preflights fail
// (spec 10).
function corsHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-api-key');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, X-TTS-History-Id');
  res.setHeader('Access-Control-Max-Age', '600');
  if (_req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}
app.use(paths.api.general._index, corsHeaders);

function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id')?.trim();
  const requestId = incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming)
    ? incoming
    : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}
app.use(paths.api.general._index, requestIdMiddleware);

const multipartLimitMb = 25;
const multipartLimitBytes = multipartLimitMb * 1024 * 1024;

// Capture raw body for multipart image edits (express.json doesn't touch
// multipart, so we need a separate raw collector mounted on those paths).
function rawMultipart(req: Request, res: Response, next: NextFunction): void {
  const ct = req.headers['content-type'];
  if (!ct || !ct.includes('multipart/form-data')) return next();
  const limitBytes = req.path === BREEZE_SPEECH_PATH ? 32_768 : multipartLimitBytes;
  const chunks: Buffer[] = [];
  let total = 0;
  let finished = false;
  req.on('data', (c: Buffer) => {
    if (finished) return;
    total += c.length;
    if (total > limitBytes) {
      finished = true;
      res.status(413).json({ error: `Multipart body too large. Limit is ${limitBytes} bytes.` });
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (finished) return;
    finished = true;
    (req as any).rawBody = Buffer.concat(chunks);
    next();
  });
  req.on('error', (err) => {
    if (!finished) next(err);
  });
}

const adminSessionMiddleware = session({
    store: new SqliteSessionStore(getDb()),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    // Every authed request resets cookie Max-Age — gives sliding-window
    // expiry, which is what makes remember-me's 30-day window honest:
    // 30 days of inactivity, not 30 days absolute.
    rolling: true,
    cookie: {
      // Scope the cookie to /admin so it never travels with /app or /api
      // requests. This is L1 defense-in-depth: even if the user app is XSSed,
      // the browser refuses to attach this cookie to /api/* fetches
      // initiated from /app/*. Combined with the bundle split (admin SPA in
      // /admin/, user SPA in /app/), an XSS in one area can't hijack the other.
      path: '/admin',
      httpOnly: true,
      secure: 'auto',
      sameSite: 'strict',
      // Default: 8 hours. Login handler bumps to 30d when "remember me" is checked.
      maxAge: 1000 * 60 * 60 * 8,
    },
  });

app.use(adminSessionMiddleware);

app.post(paths.engineEnroll, engineEnrollHandler);
app.get([paths.engineEnrollSh, paths.engineEnrollPs, paths.legacyEngineEnrollSh, paths.legacyEngineEnrollPs], engineEnrollScriptHandler);
app.post(paths.engineContext, engineContextHandler);
app.get(paths.engineServicesDocs, engineServicesDocsHandler);
app.get(paths.engineBinary, engineBinaryHandler);
// Post-redeem device polls obey the mode binding (spec 63): only the
// bootstrap surface above stays plain-reachable in both modes.
app.use(paths.engineStatus, deviceNetworkGate);
app.get(paths.engineStatus, engineEnrollmentStatusHandler);
app.post(paths.engineStatus, engineEnrollmentStatusHandler);
app.post(paths.engineTailnetKey, engineTailnetKeyHandler);
app.use(adminRouter);

// Static UI: each SPA gets its own bundle so admin code never ships to /app
// users (and vice versa). See cookie path comment above for why this matters.
//
// In dev (DEV_PROXY=1) we instead reverse-proxy /app and /admin to the two
// Vite dev servers so HMR works on a single origin (the server's port). This
// way the browser hits one URL — http://localhost:4000/app/ and /admin/ —
// and cookies/CORS behave the same as production.
const devProxyEnabled = process.env.DEV_PROXY === '1';

if (devProxyEnabled) {
  // Lazy require so production never imports the dev-only dep.
  const { createProxyMiddleware } = require('http-proxy-middleware') as typeof import('http-proxy-middleware');
  const APP_VITE = process.env.APP_VITE_URL || 'http://localhost:5173';
  const ADMIN_VITE = process.env.ADMIN_VITE_URL || 'http://localhost:5174';
  console.log(`[dev-proxy] /app  -> ${APP_VITE}`);
  console.log(`[dev-proxy] /admin -> ${ADMIN_VITE} (session-gated)`);

  app.use(paths.app._index, createProxyMiddleware({
    target: APP_VITE,
    changeOrigin: true,
    ws: true,
    pathRewrite: (path) => `/app${path}`,
  }));
  // /admin is still session-gated — Vite assets are only forwarded to logged-in admins.
  app.use(paths.admin.page._index, requireAdminSession, createProxyMiddleware({
    target: ADMIN_VITE,
    changeOrigin: true,
    ws: true,
    pathRewrite: (path) => `/admin${path}`,
  }));
} else {
  const appDir   = path.join(__dirname, '..', '..', 'public', 'app');
  const adminDir = path.join(__dirname, '..', '..', 'public', 'admin');
  const hashedAssetCache = (scope: 'public' | 'private') => (res: Response, filePath: string) => {
    const normalized = filePath.split(path.sep).join('/');
    if (normalized.includes('/assets/')) {
      res.setHeader('Cache-Control', `${scope}, max-age=31536000, immutable`);
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  };
  app.use(paths.app._index, express.static(appDir, { setHeaders: hashedAssetCache('public') }));
  app.get(paths.app._index,          (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(appDir, 'index.html')); });
  app.get(paths.app.wildcardSplat,   (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(appDir, 'index.html')); });

  // /admin: gate every request (HTML, JS, CSS, images) on a valid session.
  // Unauthenticated visitors get bounced to the server-rendered login form
  // before they can even download the admin bundle.
  app.use(paths.admin.page._index, requireAdminSession, express.static(adminDir, { index: 'index.html', setHeaders: hashedAssetCache('private') }));
  app.get(paths.admin.page.wildcardSplat, requireAdminSession, (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(adminDir, 'index.html')); });
}

// Rate-limit keying: prefer the API key prefix (so authenticated traffic is
// bucketed per key), fall back to ipKeyGenerator which folds IPv6 to its /64
// prefix — an attacker can't dodge the limit by rotating addresses inside
// their assigned subnet.
function rateLimitKey(req: Request, res: Response): string {
  if (req.apiKey) return `owner:${req.apiKey.id}`;
  // Trusted-LAN clients are intentionally unauthenticated. Key their limits
  // by source IP so a caller cannot rotate a made-up Authorization header to
  // obtain a fresh bucket.
  if (isTrustedLanMode()) return ipKeyGenerator(req.ip ?? '');
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7, 39);
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.length > 0) return x.slice(0, 32);
  return ipKeyGenerator(req.ip ?? '');
}

function rateLimitHandler(req: Request, res: Response, _next: NextFunction, options: any): void {
  emitLogEvent({
    level: 'warn',
    event: 'proxy.rate_limit.rejected',
    message: 'Proxy rate limit rejected request before provider forwarding',
    requestId: req.requestId,
    publicPath: req.path,
    status: options.statusCode,
    errorCode: 'proxy_rate_limited',
    details: {
      limit: typeof options.limit === 'number' ? options.limit : undefined,
      windowMs: typeof options.windowMs === 'number' ? options.windowMs : undefined,
      retryAfter: res.getHeader('Retry-After') ?? undefined,
    },
  });
  if (isAgentChatRoute(req)) res.setHeader('Connection', 'close');
  res.status(options.statusCode).json(options.message);
}

// Rate limit /api/v1/messages per API key (or IP if none) to slow abuse of leaked keys.
const messagesLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120, // 120 req/min/key
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Rate limit exceeded. Slow down.' },
  handler: rateLimitHandler,
});

// Images are expensive; tighter limit.
const imagesLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Image rate limit exceeded. Slow down.' },
});

// Speech generation has non-trivial upstream cost, so it follows the same
// per-key ceiling as image generation.
const speechLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Speech generation rate limit exceeded. Slow down.' },
});

// Queueing a workflow is the expensive operation, so keep this limit tight.
const comfyuiPromptLimiter = rateLimit({
  windowMs: 60_000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'ComfyUI prompt rate limit exceeded. Slow down.' },
});

// Model-store reads do not start inference. They still receive bounded limits
// to protect the proxy, but must not consume the prompt-queue budget during a
// normal native workflow.
const comfyuiHistoryLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'ComfyUI history rate limit exceeded. Slow down.' },
});

// Client-history sync endpoints: metadata is cheap, blob uploads are the
// heavy side but already 16MB-capped per request.
const historyLimiter = rateLimit({
  windowMs: 60_000,
  limit: 240,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'History rate limit exceeded. Slow down.' },
});

// Terminal polling and keystrokes are much more frequent than history requests.
const terminalLimiter = rateLimit({
  windowMs: 60_000,
  limit: 6000,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Terminal rate limit exceeded. Slow down.' },
});
const fleetLimiter = rateLimit({
  windowMs: 60_000,
  limit: 240,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  message: { error: 'Fleet rate limit exceeded. Slow down.' },
  skip: req => /^\/devices\/[^/]+\/sessions\/[^/]+\/terminal(?:\/(?:input|resize))?\/?$/.test(req.path),
});

function extractApiKey(req: Request, allowXApiKey: boolean): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  if (allowXApiKey) {
    const x = req.headers['x-api-key'];
    if (typeof x === 'string' && x.length > 0) return x;
  }
  return null;
}

function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  if (isTrustedLanMode() && req.headers.authorization === undefined && req.headers['x-api-key'] === undefined) {
    req.apiKey = trustedLanApiKey();
    next();
    return;
  }
  // The pi bridge cannot suppress the Authorization header on its model calls
  // (pi-ai's OpenAI client always injects one), so its credential-free relay
  // arrives as the fixed placeholder bearer. In trusted-LAN mode that exact
  // value means "no credential" and must not fail key verification.
  if (isTrustedLanMode() && extractApiKey(req, false) === CREDENTIAL_FREE_BEARER_PLACEHOLDER) {
    req.apiKey = trustedLanApiKey();
    next();
    return;
  }
  const raw = extractApiKey(req, false);
  if (!raw) {
    emitLogEvent({
      level: 'warn',
      event: 'auth.api_key.invalid',
      message: 'Missing API key',
      publicPath: req.path,
      status: 401,
      errorCode: 'missing_api_key',
    });
    if (isAgentChatRoute(req)) res.setHeader('Connection', 'close');
    res.status(401).json({ error: 'Missing API key' });
    return;
  }
  const result = verifyKeyDetailed(raw);
  if (!result.ok) {
    if (result.reason === 'key_disabled') {
      if (isAgentChatRoute(req)) res.setHeader('Connection', 'close');
      res.status(403).json({ error: 'API key disabled', code: 'key_disabled' });
      return;
    }
    emitLogEvent({
      level: 'warn',
      event: 'auth.api_key.invalid',
      message: 'Invalid API key',
      publicPath: req.path,
      status: 401,
      errorCode: 'invalid_api_key',
    });
    if (isAgentChatRoute(req)) res.setHeader('Connection', 'close');
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  req.apiKey = result.key;
  next();
}

// /api/v1/messages also accepts `x-api-key` (Anthropic SDK default header).
function messagesAuth(req: Request, res: Response, next: NextFunction): void {
  if (isTrustedLanMode() && req.headers.authorization === undefined && req.headers['x-api-key'] === undefined) {
    req.apiKey = trustedLanApiKey();
    next();
    return;
  }
  const raw = extractApiKey(req, true);
  if (!raw) {
    emitLogEvent({
      level: 'warn',
      event: 'auth.api_key.invalid',
      message: 'Missing API key',
      publicPath: req.path,
      status: 401,
      errorCode: 'missing_api_key',
    });
    res.status(401).json({ error: 'Missing API key' });
    return;
  }
  const result = verifyKeyDetailed(raw);
  if (!result.ok) {
    if (result.reason === 'key_disabled') {
      res.status(403).json({ error: 'API key disabled', code: 'key_disabled' });
      return;
    }
    emitLogEvent({
      level: 'warn',
      event: 'auth.api_key.invalid',
      message: 'Invalid API key',
      publicPath: req.path,
      status: 401,
      errorCode: 'invalid_api_key',
    });
    res.status(401).json({ error: 'Invalid API key' });
    return;
  }
  req.apiKey = result.key;
  next();
}

// Gate the admin SPA shell on a valid session. Unauthenticated visitors get
// redirected to the server-rendered /admin/login form instead of seeing the
// SPA flash an empty dashboard before its first XHR 401s.
function requireAdminSession(req: Request, res: Response, next: NextFunction): void {
  if (isTrustedLanMode()) return next();
  if (req.session?.admin) return next();
  res.redirect('/admin/login');
}

app.get(paths.root, (_req: Request, res: Response) => {
  res.redirect('/app/');
});

function healthPayload(): Record<string, unknown> {
  return {
    ok: true,
    version: getAppMetadata().version,
    uptime: process.uptime(),
    ...(isTrustedLanMode() ? { accessMode: 'trusted-lan' } : {}),
  };
}

app.get(paths.health, (_req: Request, res: Response) => res.json(healthPayload()));

const fleetGatewayAssets = path.resolve(__dirname, '../../hub-fleet-gateway');
const ENROLLMENT_TOKEN = /^[A-Za-z0-9_-]{43}$/;
// A Hub-issued enrollment token may ride the connector URL so the device
// never has to type it (spec 63); the served script stays no-store because it
// then carries a password-class secret.
const fleetEnrollInstaller = (file: 'enroll.sh' | 'enroll.ps1', type: string, prefix: (origin: string, token: string | null) => string) => (req: Request, res: Response) => {
  try {
    const origin = new URL(`${req.protocol}://${req.get('host')}`);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw Error('Invalid origin');
    const encoded = Buffer.from(origin.origin).toString('base64');
    const query = typeof req.query.token === 'string' ? req.query.token : '';
    const token = ENROLLMENT_TOKEN.test(query) ? query : null;
    const script = readFileSync(path.join(fleetGatewayAssets, file), 'utf8');
    res.setHeader('Cache-Control', 'no-store');
    res.type(type).send(prefix(encoded, token) + script);
  } catch { res.sendStatus(503); }
};
app.get([paths.fleetEnrollSh, paths.legacyFleetEnrollSh, paths.connectSh], fleetEnrollInstaller('enroll.sh', 'text/x-shellscript', (encoded, token) => `#!/usr/bin/env bash\nHUB_FLEET_GATEWAY_ORIGIN_B64='${encoded}'\n${token ? `HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64='${Buffer.from(token).toString('base64')}'\n` : ''}`));
app.get([paths.fleetEnrollPs, paths.legacyFleetEnrollPs, paths.connectPs1], fleetEnrollInstaller('enroll.ps1', 'text/plain', (encoded, token) => `$HubFleetGatewayOriginBase64='${encoded}'\n${token ? `$HubFleetGatewayEnrollmentTokenBase64='${Buffer.from(token).toString('base64')}'\n` : ''}`));
// One Gateway download set: the manifest that describes the published layout and
// one gzip tar archive of the whole program. Everything else stays unlisted and
// unreachable; see internal/fleetgateway/release.go for the inventory.
app.get(paths.downloads.fleetGateway.manifest, (req, res) => {
  const platform = typeof req.query.platform === 'string' ? req.query.platform : undefined;
  const { manifest } = fleetGatewayDownload(platform);
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/json').send(manifest);
});
app.get(paths.downloads.fleetGateway.archive, (req, res) => {
  const platform = typeof req.query.platform === 'string' ? req.query.platform : undefined;
  const archive = fleetGatewayArchiveBytes(platform);
  if (!archive) { res.sendStatus(404); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Accept-Ranges', 'bytes');
  res.type('application/gzip');
  const range = req.get('range');
  if (range) {
    const match = /^bytes=(\d+)-$/.exec(range);
    const start = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(start) || start < 0 || start >= archive.length) {
      res.status(416).set('Content-Range', `bytes */${archive.length}`).end();
      return;
    }
    res.status(206).set('Content-Range', `bytes ${start}-${archive.length - 1}/${archive.length}`)
      .set('Content-Length', String(archive.length - start)).end(archive.subarray(start));
    return;
  }
  res.setHeader('Content-Length', String(archive.length)).end(archive);
});

app.get(paths.downloads.codex.installSh, (_req: Request, res: Response) => {
  res.type('text/x-shellscript').send(getCodexShellInstaller());
});
app.get(paths.downloads.codex.installPs1, (_req: Request, res: Response) => {
  res.type('text/plain').send(getCodexPowerShellInstaller());
});
app.get(paths.downloads.claudeCode.installSh, (_req: Request, res: Response) => {
  res.type('text/x-shellscript').send(getClaudeCodeShellInstaller());
});
app.get(paths.downloads.claudeCode.installPs1, (_req: Request, res: Response) => {
  res.type('text/plain').send(getClaudeCodePowerShellInstaller());
});


// ─── API handlers ─────────────────────────────────────────────────────────────
const modelsHandler = async (req: Request, res: Response) => {
  try {
    // Codex remote model discovery caches aggressively unless the catalog
    // response reflects the requesting key's current provider entitlements.
    res.setHeader('Cache-Control', 'no-store');
    res.json(await getAggregateModelCatalog(req.apiKey!));
  } catch (err: any) {
    res.status(502).json({ error: 'Model catalog error', message: err.message });
  }
};

const catalogConfig = (catalog: 'image' | 'tts' | 'comfyui') => (req: Request, res: Response) => {
  const config = getExtraConfig(req.apiKey);
  res.setHeader('Cache-Control', 'no-store');
  if (catalog === 'image') res.json({ image: config.image });
  else if (catalog === 'tts') res.json({ tts: config.tts, breezeTts: config.breezeTts, azureSpeech: config.azureSpeech });
  else res.json({ comfyui: config.comfyui });
};

async function handleImage(op: 'generations' | 'edits', req: Request, res: Response) {
  const startedAt = Date.now();
  if (req.apiKey) updateKey(req.apiKey.id, { lastUsedAt: Date.now() });
  try {
    const result = await proxyImageRequest(req, op);
    if (result.status >= 200 && result.status < 300 && result.history) {
      try {
        if (!req.apiKey) throw new Error('Image history requires an authenticated API key.');
        saveImageHistoryEntry(req.apiKey.id, result.history.entry, result.history.blobs);
        result.durationMs = Date.now() - startedAt;
      } catch (err: any) {
        const isQuota = err instanceof ImageHistoryQuotaError;
        const message = err instanceof Error ? err.message : String(err);
        result.status = isQuota ? 413 : 502;
        result.error = message;
        result.durationMs = Date.now() - startedAt;
        result.body = Buffer.from(JSON.stringify({
          error: 'Image history persistence failed.',
          message,
          ...(isQuota ? {
            code: 'image_history_quota_exceeded',
            limit: { totalBytes: err.limits.totalBytes, maxBlobs: err.limits.maxBlobs },
            used: { totalBytes: err.used.totalBytes, maxBlobs: err.used.maxBlobs },
          } : { code: 'image_history_persistence_failed' }),
        }));
        result.contentType = 'application/json';
      }
    }
    res.status(result.status);
    if (result.contentType) res.setHeader('Content-Type', result.contentType);
    res.send(result.body);
    logRequest({
      requestId: result.requestId,
      timestamp: startedAt,
      apiKeyId: req.apiKey?.id ?? null,
      model: result.model,
      inputTokens: 0,
      outputTokens: result.imageCount,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      status: result.status,
      error: result.error,
      durationMs: result.durationMs,
      stream: false,
      metadata: result.metadata,
    });
  } catch (err: any) {
    const requestModel = typeof req.body?.model === 'string'
      ? req.body.model
      : typeof req.query.model === 'string'
        ? req.query.model
        : 'gpt-image-2';
    logRequest({
      requestId: req.requestId ?? crypto.randomUUID(),
      timestamp: startedAt,
      apiKeyId: req.apiKey?.id ?? null,
      model: requestModel,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      status: 0,
      error: err.message,
      durationMs: Date.now() - startedAt,
      stream: false,
      metadata: { op },
    });
    if (!res.headersSent) {
      const materialization = err instanceof ImageMaterializationError;
      res.status(502).json({
        error: materialization ? 'Image history persistence failed.' : 'Image proxy error',
        message: err.message,
        ...(materialization ? { code: 'image_history_persistence_failed' } : {}),
      });
    }
  }
}

function sendSpeechResult(
  req: Request,
  res: Response,
  result: SpeechSynthesisResult,
  engine: TtsHistoryEngine,
  startedAt: number,
  publicPath: string,
  upstreamPath: string,
): void {
  let status = result.status;
  let error = result.error;
  let contentType = result.contentType;
  let body = result.body;
  let historyId: string | null = null;

  if (status >= 200 && status < 300 && error === null) {
    try {
      const metadata = result.metadata;
      const parameters: Record<string, unknown> = engine === 'breeze'
        ? { instruction: req.body?.instruction, cfg_scale: metadata.cfg_scale, seed: metadata.seed }
        : { speed: metadata.speed };
      const format = engine === 'foundry' ? metadata.response_format : metadata.output_format;
      if (engine === 'foundry') {
        if (typeof req.body?.instructions === 'string') parameters.instructions = req.body.instructions;
      } else if (engine === 'azure-speech') {
        for (const field of ['locale', 'style', 'pitch', 'volume'] as const) {
          if (metadata[field] !== undefined) parameters[field] = metadata[field];
        }
      }
      if (!req.apiKey) throw new Error('Authenticated API key identity is missing.');
      const entry = persistTtsHistoryEntry(req.apiKey.id, {
        engine,
        model: result.model,
        input: engine === 'breeze' ? req.body?.text : req.body?.input,
        voice: metadata.voice,
        outputFormat: format,
        contentType,
        parameters,
        audio: body,
      });
      historyId = entry.id;
    } catch (persistError) {
      const tooLarge = persistError instanceof TtsHistoryAudioTooLargeError;
      const quota = persistError instanceof TtsHistoryQuotaError;
      const invalid = persistError instanceof TtsHistoryValidationError;
      status = tooLarge ? 413 : quota ? 507 : 502;
      error = tooLarge
        ? 'TTS history audio exceeds the per-entry limit.'
        : quota
          ? 'TTS history quota exceeded.'
          : invalid
            ? 'TTS upstream returned invalid audio or metadata.'
            : 'TTS history persistence failed.';
      contentType = 'application/json; charset=utf-8';
      body = Buffer.from(JSON.stringify({
        error: tooLarge
          ? 'tts_history_audio_too_large'
          : quota
            ? 'tts_history_quota_exceeded'
            : invalid
              ? 'tts_history_invalid_result'
              : 'tts_history_persistence_failed',
        message: error,
      }));
    }
  }

  if (
    status >= 200
    && status < 300
    && error === null
    && 'wordBoundaries' in result
    && result.wordBoundaries !== undefined
  ) {
    const outputFormat = result.metadata.output_format;
    body = Buffer.from(JSON.stringify({
      audio: {
        content_type: result.contentType,
        output_format: outputFormat,
        base64: result.body.toString('base64'),
      },
      word_boundaries: result.wordBoundaries,
    }));
    contentType = 'application/json; charset=utf-8';
  }

  res.status(status);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  if (historyId) res.setHeader('X-TTS-History-Id', historyId);
  res.send(body);
  logRequest({
    requestId: result.requestId,
    timestamp: startedAt,
    apiKeyId: req.apiKey?.id ?? null,
    model: result.model,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    status,
    error,
    durationMs: Date.now() - startedAt,
    stream: false,
    publicPath,
    upstreamPath,
    metadata: result.metadata,
  });
}

async function handleSpeech(req: Request, res: Response) {
  const startedAt = Date.now();
  if (req.apiKey) updateKey(req.apiKey.id, { lastUsedAt: Date.now() });
  const result = await proxySpeechRequest(req);
  sendSpeechResult(req, res, result, 'foundry', startedAt, paths.api.tts.foundry, '/audio/speech');
}

async function handleAzureSpeech(req: Request, res: Response) {
  const startedAt = Date.now();
  if (req.apiKey) updateKey(req.apiKey.id, { lastUsedAt: Date.now() });
  const result = await proxyAzureSpeechRequest(req);
  sendSpeechResult(req, res, result, 'azure-speech', startedAt, paths.api.tts.azureSpeech, '/cognitiveservices/v1');
}

async function handleComfyUINativeSession(req: Request, res: Response): Promise<void> {
  try {
    const session = await createComfyUINativeSession(req.apiKey!.id);
    const secure = req.secure ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `comfyui_native_session=${encodeURIComponent(session.token)}; Path=/comfyui; Max-Age=1800; HttpOnly; SameSite=Lax${secure}`,
    );
    res.setHeader('Cache-Control', 'no-store');
    res.json({ path: session.path });
  } catch (error) {
    const status = typeof (error as any)?.statusCode === 'number' ? (error as any).statusCode : 502;
    const code = typeof (error as any)?.code === 'string' ? (error as any).code : 'comfyui_native_session_error';
    const message = error instanceof Error ? error.message : String(error);
    res.status(status).json({ error: code, message });
  }
}


async function handleComfyUIPluginAction(req: Request, res: Response): Promise<void> {
  if (req.apiKey?.capabilities['comfyui.plugins.manage'] !== true) {
    res.status(403).json({ error: 'comfyui_plugin_management_forbidden' });
    return;
  }
  if (req.body?.action === 'rollback' && req.apiKey.id !== TRUSTED_LAN_API_KEY_ID) {
    res.status(403).json({ error: 'comfyui_admin_only_plugin_operation' });
    return;
  }
  try {
    const actorType = req.apiKey.id === TRUSTED_LAN_API_KEY_ID ? 'trusted-lan' : 'api-key';
    res.json(await applyComfyUIPluginAction(actorType, req.apiKey.id, req.body));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

function comfyuiModelManagementAllowed(req: Request, res: Response): boolean {
  if (req.apiKey?.capabilities['comfyui.models.manage'] === true) return true;
  res.status(403).json({ error: 'comfyui_model_management_forbidden' });
  return false;
}

async function handleComfyUIModelsList(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    res.json(await listComfyUIModels());
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleComfyUIModelDownload(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    const result = await downloadComfyUIModel(req.body, req.apiKey?.id);
    emitLogEvent({
      level: 'info',
      event: 'comfyui.model.download.started',
      message: 'ComfyUI model download started',
      publicPath: req.path,
      status: 202,
      details: {
        actor: req.apiKey?.id,
        category: result.category,
        filename: result.filename,
        jobId: result.jobId,
      },
    });
    res.status(202).json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleComfyUIModelDownloadStatus(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    const result = await getComfyUIModelDownload(routeParam(req.params.jobId) ?? '');
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleComfyUIModelDownloads(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    // Model downloads are shared operational state. Keep actor ids private,
    // but let every model-management session see active and recent work.
    const result = await listComfyUIModelDownloads(undefined, req.apiKey?.id);
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleComfyUIModelDownloadCancel(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    const result = await cancelComfyUIModelDownload(routeParam(req.params.jobId) ?? '', req.apiKey?.id);
    res.status(202).json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

async function handleComfyUIModelDelete(req: Request, res: Response): Promise<void> {
  if (!comfyuiModelManagementAllowed(req, res)) return;
  try {
    const result = await deleteComfyUIModel(req.body);
    emitLogEvent({
      level: 'info',
      event: 'comfyui.model.deleted',
      message: 'ComfyUI model deleted',
      publicPath: req.path,
      status: 200,
      details: {
        actor: req.apiKey?.id,
        category: result.category,
        filename: result.filename,
      },
    });
    res.json(result);
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}

function routeParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// API routes.
app.get(paths.api.v1.models,                                        apiKeyAuth, modelsHandler);
app.get(paths.api.byProvider.models, apiKeyAuth, async (req, res) => {
  const provider = routeParam(req.params.provider) ?? '';
  res.setHeader('Cache-Control', 'no-store');
  if (!isProvider(provider)) { res.status(404).json({ error: 'provider_not_found' }); return; }
  if (!apiKeyCanUseProvider(req.apiKey!, provider)) { res.status(403).json({ error: 'provider_disabled' }); return; }
  try {
    const catalog = await getProviderCatalog(provider);
    if (!catalog.configured || !catalog.available) { res.status(502).json({ error: 'provider_unavailable' }); return; }
    res.json(publicModelList(catalog.models));
  } catch { res.status(502).json({ error: 'provider_unavailable' }); }
});
app.get(paths.api.general.pricing,                                       apiKeyAuth, (_req, res) => res.json(getPublicPricingCatalog()));
app.get(paths.api.image.config, apiKeyAuth, catalogConfig('image'));
app.get(paths.api.tts.config, apiKeyAuth, catalogConfig('tts'));
app.get(paths.api.comfyui.config, apiKeyAuth, catalogConfig('comfyui'));
function requireExtraProvider(provider: ExtraProvider) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.apiKey || !canUseExtraProvider(req.apiKey, provider)) {
      res.status(403).json({ error: 'extra_provider_disabled' });
      return;
    }
    next();
  };
}
app.post(paths.api.v1.messages,           messagesLimiter,          messagesAuth, (req, res) => handleProviderLlmRequest('messages', req, res));
app.post(paths.api.byProvider.messages, messagesLimiter,          messagesAuth, (req, res) => handleProviderLlmRequest('messages', req, res, routeParam(req.params.provider)));
app.post(paths.api.v1.chatCompletions,   messagesLimiter,          apiKeyAuth,  (req, res) => handleProviderLlmRequest('chat', req, res));
app.post(paths.api.byProvider.chatCompletions, messagesLimiter,  apiKeyAuth,  (req, res) => handleProviderLlmRequest('chat', req, res, routeParam(req.params.provider)));
app.post(paths.api.v1.search, messagesLimiter, apiKeyAuth, (req, res) => void handleCodexSearch(req, res));
app.post(paths.api.byProvider.search, messagesLimiter, apiKeyAuth, (req, res) => void handleCodexSearch(req, res, routeParam(req.params.provider)));
app.post(paths.api.v1.responses,          messagesLimiter,          apiKeyAuth,  (req, res) => handleProviderLlmRequest('responses', req, res));
app.post(paths.api.byProvider.responses, messagesLimiter,         apiKeyAuth,  (req, res) => handleProviderLlmRequest('responses', req, res, routeParam(req.params.provider)));
app.post(paths.api.image.gen, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.azureFoundry), imagesLimiter, rawMultipart, async (req, res) => {
  if (!req.is('multipart/form-data')) return void res.status(415).json({ error: 'Expected multipart/form-data' });
  try {
    const op = await prepareImageRequest(req);
    await handleImage(op, req, res);
  } catch {
    res.status(400).json({ error: 'Invalid multipart image request' });
  }
});
app.post(paths.api.tts.foundry,                  apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.azureFoundry), speechLimiter, (req, res) => handleSpeech(req, res));
app.post(paths.api.tts.breeze, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.breezeTts), speechLimiter, rawMultipart, async (req, res) => {
  const startedAt = Date.now();
  if (req.apiKey) updateKey(req.apiKey.id, { lastUsedAt: Date.now() });
  const result = await proxyBreezeTtsRequest(req);
  sendSpeechResult(req, res, result, 'breeze', startedAt, BREEZE_SPEECH_PATH, '/v1/audio/speech');
});
app.post(paths.api.tts.azureSpeech, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.azureSpeech), speechLimiter, (req, res) => handleAzureSpeech(req, res));
app.post(paths.api.comfyui.nativeSession, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiPromptLimiter, (req, res) => handleComfyUINativeSession(req, res));
app.post(paths.api.comfyui.pluginsActions, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiPromptLimiter, (req, res) => handleComfyUIPluginAction(req, res));
app.get(paths.api.comfyui.models, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiHistoryLimiter, (req, res) => handleComfyUIModelsList(req, res));
app.post(paths.api.comfyui.modelsDownload, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiPromptLimiter, (req, res) => handleComfyUIModelDownload(req, res));
app.get(paths.api.comfyui.modelsDownloads, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiHistoryLimiter, (req, res) => handleComfyUIModelDownloads(req, res));
app.get(paths.api.comfyui.modelsDownloadByJobId, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiHistoryLimiter, (req, res) => handleComfyUIModelDownloadStatus(req, res));
app.post(paths.api.comfyui.modelsDownloadByJobIdCancel, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiPromptLimiter, (req, res) => handleComfyUIModelDownloadCancel(req, res));
app.post(paths.api.comfyui.modelsDelete, apiKeyAuth, requireExtraProvider(EXTRA_PROVIDER.comfyui), comfyuiPromptLimiter, (req, res) => handleComfyUIModelDelete(req, res));
app.use(pathBase.usage, apiKeyAuth);
app.use(usageRouter);
app.use([paths.api.chat.history, paths.api.image.history._index, paths.api.tts.history._index], historyLimiter, apiKeyAuth);
app.use(historyRouter);
app.use([paths.fleet.devicesByIdSessionsBySessionTerminal, paths.fleet.devicesByIdSessionsBySessionTerminalInput, paths.fleet.devicesByIdSessionsBySessionTerminalResize], terminalLimiter);
app.use(pathBase.fleet, fleetLimiter);
app.post(paths.fleet.enroll, fleetEnrollHandler);
app.post(paths.fleet.enrollTailnetKey, fleetEnrollTailnetKeyHandler);
// Spec 63 mode binding: the device surface is tailnet-only on auth-on Hubs;
// the arrival-network gate is the outermost device-surface middleware and
// ignores forwarded headers entirely.
app.use(pathBase.fleetDevice, deviceNetworkGate);
app.post(paths.fleet.device.confirmEnrollment, fleetConfirmEnrollmentHandler);
app.use(pathBase.fleetDevice, fleetDeviceAuth);
app.use(fleetPublicDeviceRouter);
app.use(pathBase.fleetDevice, (_req, res) => { res.sendStatus(404); });
app.use(pathBase.fleet, apiKeyAuth);
app.use(fleetEnrollmentsRouter);
app.post(paths.fleet.browser.ticket, issueFleetBrowserTicket);
app.use(fleetDeviceRouter);
app.use(workspaceRouter);
// Bounded continuation of the history CORS fix (spec 47): map the two
// history-store failures to stable client-visible statuses. Only the blob
// PUT terminal endpoint can raise them today; the method+path guard keeps
// the mapping scoped so any other history error falls through to
// the app's default error handling untouched.
app.use(paths.api.image.history._index, (err: unknown, req: Request, res: Response, next: NextFunction) => {
  const isBlobPutTerminal = req.method === 'PUT'
    && req.path.startsWith('/')
    && req.path.includes('/images/');
  if (isBlobPutTerminal && err instanceof ImageHistoryQuotaError) {
    res.status(413).json({
      error: 'Image history quota exceeded.',
      code: 'image_history_quota_exceeded',
      limit: { totalBytes: err.limits.totalBytes, maxBlobs: err.limits.maxBlobs },
      used: { totalBytes: err.used.totalBytes, maxBlobs: err.used.maxBlobs },
    });
    return;
  }
  if (isBlobPutTerminal && err instanceof ImageHistoryIntegrityError) {
    res.status(400).json({ error: err.message, code: 'image_history_invalid' });
    return;
  }
  next(err);
});
app.get (paths.agent.models,                                       apiKeyAuth, agentModelsHandler);
app.post(paths.agent.chat,                 messagesLimiter, apiKeyAuth, ...agentChatBodyParser, (req: Request, res: Response) => void handleAgentChat(req, res));

const PORT = 4000;

/**
 * The Hub's dedicated device-surface HTTP server (spec 63 mode binding).
 * An auth-on deployment with HUB_DEVICE_LISTEN_PORT set serves device
 * requests on this loopback listener exclusively for the tailnet ingress
 * process (hub-ingress) to splice into; the server mark makes arrival here a
 * structural tailnet proof. The public listener keeps the same routes under
 * the arrival-network gate (403 tailnet_required on plain arrivals), so
 * misrouting a device to the public URL fails closed instead of downgrading.
 */
export function createDeviceSurfaceServer(): HttpServer | null {
  const raw = process.env.HUB_DEVICE_LISTEN_PORT;
  if (!raw || hubNetworkMode() === 'auth-off') return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid HUB_DEVICE_LISTEN_PORT');
  const server = createHttpServer(app);
  Object.defineProperty(server, hubDeviceIngressServer, { value: true });
  registerFleetWebSocketUpgrade(server);
  registerFleetBrowserUpgrade(server);
  server.on('upgrade', (req, socket) => {
    // The registered device/browser handlers above own those routes; every
    // other upgrade on the device listener is a misroute and must not
    // linger. The owned upgrades must be skipped here: the listeners all
    // run for one event, and destroying a socket handleUpgrade just
    // accepted would kill the fresh session.
    if (req.url?.startsWith(paths.fleet.device.connect) || req.url?.split('?')[0] === paths.fleet.browser.connect) return;
    if (process.env.DEV_PROXY !== '1') socket.destroy();
  });
  return server;
}

export function createRuntimeServer(): HttpServer {
  const server = createHttpServer(app);
  registerFleetWebSocketUpgrade(server);
  registerFleetBrowserUpgrade(server);
  const upgradeAdminPreflight = createAdminPreflightWebSocketUpgradeHandler(adminSessionMiddleware);
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.startsWith(paths.fleet.device.connect) || req.url?.split('?')[0] === paths.fleet.browser.connect) return;
    if (upgradeComfyUIAgent(req, socket as Socket, head)) return;
    if (req.url === '/comfyui' || req.url?.startsWith('/comfyui/')) {
      upgradeComfyUINativeWebSocket(req, socket as Socket, head);
      return;
    }
    if (upgradeAdminPreflight(req, socket, head)) return;
    // In DEV_PROXY mode, the app/admin Vite proxy listeners handle their own
    // HMR upgrades. In production there are no other supported WebSockets;
    // leave unrelated upgrades to Node's normal listener chain.
    if (process.env.DEV_PROXY !== '1') socket.destroy();
  });
  return server;
}

export async function startServer(): Promise<void> {
  // Spec 63: the network mode is fixed at startup — auth-on requires a
  // managed Headscale, auth-off forbids one. A mis-bound Hub must fail here,
  // not serve a half-tailnet state.
  assertNetworkModeConfig();
  // Auth-on is fail-closed: don't listen until Headscale has accepted the
  // current policy and read-back confirms it (startup gate, spec 63).
  if (hubNetworkMode() === 'auth-on') await syncTailnetPolicyAtStartup();
  startTailnetNodeRetirementWorker();
  startFleetDeviceRemovalWorker();
  recoverInterruptedAdminPreflightJob();
  startComfyUIJobMonitor();
  startHardwareMonitorSampler();
  const runtimeServer = createRuntimeServer();
  const deviceServer = createDeviceSurfaceServer();
  runtimeServer.listen(PORT, () => {
    console.log(`[hub] HTTP server on port ${PORT}`);
    warmUsage();
    console.log(`[hub] Open: http://localhost:${PORT}/app/`);
    if (devProxyEnabled) {
      console.log(`[hub] Admin: http://localhost:${PORT}/admin/`);
    }
  });
  deviceServer?.listen(Number(process.env.HUB_DEVICE_LISTEN_PORT), '127.0.0.1', () => {
    console.log(`[hub] Device surface on 127.0.0.1:${process.env.HUB_DEVICE_LISTEN_PORT} (tailnet ingress only)`);
  });
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      const forceExit = setTimeout(() => process.exit(0), 10_000).unref();
      const forceClose = setTimeout(() => {
        runtimeServer.closeAllConnections();
        deviceServer?.closeAllConnections();
      }, 9_000).unref();
      try {
        closeFleetBrowserSockets();
        closeFleetWebSockets();
        closeUpgradedSockets();
        runtimeServer.closeIdleConnections();
        deviceServer?.closeIdleConnections();
        await Promise.all([
          new Promise<void>(resolve => runtimeServer.close(() => resolve())),
          new Promise<void>(resolve => (deviceServer ?? runtimeServer).close(() => resolve())),
        ]);
        clearTimeout(forceClose);
        clearTimeout(forceExit);
      } catch (error) {
        console.error('[hub] Shutdown failed:', error instanceof Error ? error.message : error);
      }
    })();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) {
  void startServer().catch(error => {
    console.error('[hub] Startup blocked:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
