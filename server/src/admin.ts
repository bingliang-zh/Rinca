import { paths } from './paths';
import { pingProvider, pingProviders, pingSavedEndpoint, pingSelfHost } from './providerPing';
import { LLM_PROVIDERS, EXTRA_PROVIDERS } from './providerTypes';
import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { createKey, deleteKey, updateKey, listKeys, MODEL_PRICING } from './auth';
import { getPublicPricingCatalog } from './pricing';
import { dailyPerf, perfPoints, fromMsForDays, recent, type UsageSurface } from './stats';
import { usageJob } from './usageJobs';
import { readUsageProvider } from './usageProviderFilter';
import { verifyPassword, hashPassword, timingSafeEqualHex } from './security';
import { clearProviderCatalogCache, clearSelfHostEndpointCatalog, getProviderDiagnosticStates, PROVIDER_RAW_MODEL_METADATA, type ProviderModel, type SelfHostDiscoveryState } from './providerCatalog';
import { detectSavedSelfHostEndpoint, detectSelfHostEndpoint } from './providerCatalog';
import { deleteSelfHostEndpoint, getSelfHostEndpointRecord, listSelfHostEndpoints, saveSelfHostEndpoint } from './selfHostEndpoints';
import { engineEnrollmentEvents, engineEnrollmentSnapshot, engineHubOrigin, createEngineEnrollment, revokeEngineEnrollment } from './engineEnroll';
import { getAzureOpenAiConfig, getDeepSeekConfig, getGeminiConfig, publicServiceConfig, saveServiceConfig } from './serviceConfig';
import { pingService, type PingableService } from './servicePing';
import type { Provider } from './providers';
import { emitLogEvent } from './logger';
import {
  getAdminPreflightJobSnapshot,
  PreflightAlreadyRunningError,
  PreflightNodeRetryError,
  cancelAdminPreflightJob,
  startAdminPreflightJob,
  startAdminPreflightNodeRetry,
} from './preflightJob';
import {
  cancelOpenAiCodexDeviceLogin,
  clearOpenAiCodexAuth,
  getOpenAiCodexLoginStatus,
  startOpenAiCodexDeviceLogin,
} from './openaiCodexAuth';
import {
  cancelGitHubCopilotDeviceLogin,
  clearGitHubCopilotAuth,
  getGitHubCopilotLoginStatus,
  startGitHubCopilotDeviceLogin,
} from './githubCopilotAuth';
import { isTrustedLanMode } from './trustedLanMode';
import {
  applyComfyUIPluginAction,
  cancelComfyUIModelDownload,
  countAdminComfyUIJobs,
  deleteComfyUIModel,
  downloadComfyUIModel,
  getComfyUIAdminStatus,
  getAdminComfyUIJobDetail,
  getComfyUIServiceStatus,
  getComfyUIMetrics,
  listAdminComfyUIJobs,
  listComfyUIModelDownloads,
  listComfyUIModels,
  listComfyUIPluginAudit,
  listComfyUIPlugins,
} from './comfyuiOps';
import { cancelComfyUIJob, getComfyUIJobOwnerId } from './comfyuiJobs';
import {
  getHardwareMetrics,
  getHardwareStatus,
  getHardwareTopology,
  HardwareMonitorValidationError,
} from './hardwareMonitor';
import { getHardwareControlStatus, HardwareControlError, startServiceOperation } from './hardwareControl';

function dataDir(): string {
  return process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
}

function credentialsPath(): string {
  return path.join(dataDir(), 'credentials.json');
}

declare module 'express-session' {
  interface SessionData {
    admin?: boolean;
    csrfToken?: string;
    epoch?: number;
  }
}

interface StoredCredentials {
  githubToken: string;
  copilotPlan: string;
  setupAt: string;
  adminUsername: string;
  adminPasswordHash: string;
  sessionEpoch: number;
}

let cachedAdminCredentials: { file: string; mtimeMs: number; size: number; data: StoredCredentials } | null = null;

function loadAdminCredentials(): StoredCredentials {
  const file = credentialsPath();
  const stat = fs.statSync(file);
  if (
    cachedAdminCredentials
    && cachedAdminCredentials.file === file
    && cachedAdminCredentials.mtimeMs === stat.mtimeMs
    && cachedAdminCredentials.size === stat.size
  ) {
    return { ...cachedAdminCredentials.data };
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<StoredCredentials>;
  // Lazy migration: existing installs predate sessionEpoch. Initialize to 1
  // on first read and persist so the value is stable across restarts.
  if (typeof raw.sessionEpoch !== 'number') {
    const migrated = { ...raw, sessionEpoch: 1 } as StoredCredentials;
    saveAdminCredentials(migrated);
    return migrated;
  }
  const data = raw as StoredCredentials;
  cachedAdminCredentials = { file, mtimeMs: stat.mtimeMs, size: stat.size, data };
  return { ...data };
}

function saveAdminCredentials(data: StoredCredentials): void {
  const file = credentialsPath();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  try {
    const stat = fs.statSync(file);
    cachedAdminCredentials = { file, mtimeMs: stat.mtimeMs, size: stat.size, data: { ...data } };
  } catch {
    cachedAdminCredentials = null;
  }
}

function providerBaseUrl(provider: Provider): string | undefined {
  const baseUrls: Record<Provider, () => string | undefined> = {
    'self-host': () => undefined,
    copilot: () => undefined,
    'openai-codex': () => 'https://chatgpt.com/backend-api/codex',
    azure: () => getAzureOpenAiConfig()?.baseUrl,
    deepseek: () => getDeepSeekConfig()?.baseUrl,
    gemini: () => getGeminiConfig()?.baseUrl,
  };
  return baseUrls[provider]();
}

import { LLM_PROVIDER_NAMES as PROVIDER_NAMES } from './providerTypes';
export { PROVIDER_NAMES };

// This is Codex client catalog metadata, not an upstream model capability.
// Keep it in the generated Codex catalog, but do not surface it in the
// provider diagnostics JSON viewer where it looks like a model instruction.
const ADMIN_MODEL_DETAIL_DENYLIST = new Set(['base_instructions']);

function publicModelDetails(model: ProviderModel): Record<string, unknown> {
  // ProviderModel is already normalized through providerCatalog's public
  // field filtering. The route metadata symbol is non-enumerable, so it is
  // intentionally excluded from this admin-facing JSON payload as well.
  const details = Object.fromEntries(
    Object.entries(model).filter(([key]) => !ADMIN_MODEL_DETAIL_DENYLIST.has(key)),
  );
  return {
    ...details,
    provider: model.provider,
    supported_endpoints: model.supported_endpoints,
  };
}

function adminAuth(req: Request, res: Response, next: NextFunction): void {
  if (isTrustedLanMode()) {
    next();
    return;
  }
  if (!req.session.admin) {
    res.redirect('/admin/login');
    return;
  }
  const creds = loadAdminCredentials();
  if (req.session.epoch !== creds.sessionEpoch) {
    // Session predates a "sign out everywhere" event (or a password change
    // that bumped the epoch). Kill it and bounce.
    emitLogEvent({
      level: 'info',
      event: 'auth.admin.session_revoked',
      message: 'Admin session epoch is stale',
      publicPath: req.path,
      status: 302,
      errorCode: 'session_revoked',
    });
    req.session.destroy(() => res.redirect('/admin/login'));
    return;
  }
  next();
}

export function isAuthorizedAdminSession(req: Pick<Request, 'session'>): boolean {
  if (isTrustedLanMode()) return true;
  if (!req.session?.admin) return false;
  return req.session.epoch === loadAdminCredentials().sessionEpoch;
}

/**
 * CSRF protection via double-submit token stored in the server-side session.
 * For state-changing routes, client must present X-CSRF-Token header (or
 * csrfToken form field for the /admin/login POST) matching session.csrfToken.
 */
function getOrCreateCsrfToken(req: Request): string {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  }
  return req.session.csrfToken;
}

function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (isTrustedLanMode()) {
    if (req.headers['x-csrf-token'] !== 'trusted-lan') {
      res.status(403).json({ error: 'Invalid or missing CSRF token' });
      return;
    }
    next();
    return;
  }
  const stored = req.session.csrfToken;
  const submitted = (req.headers['x-csrf-token'] as string | undefined) || req.body?.csrfToken;
  if (!stored || !submitted || !timingSafeEqualHex(stored, submitted)) {
    res.status(403).json({ error: 'Invalid or missing CSRF token' });
    return;
  }
  next();
}

const router = Router();

type LoginErrorKind = 'credentials' | 'rate_limited';

// Lock glyph identical to the admin SPA favicon (web/admin/src/assets/
// favicon-admin.svg), inlined as a data URI so the server-rendered login
// page shows an icon on any origin. The browser probes /admin/favicon.ico
// for this page, but that path is session-gated and never serves an icon,
// and the login HTML historically had no <link rel="icon"> at all.
const ADMIN_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#10233f"/>
  <path d="M10.5 14v-2.2a5.5 5.5 0 0 1 11 0V14" fill="none" stroke="#ffc857" stroke-width="2.8" stroke-linecap="round"/>
  <rect x="7.5" y="13" width="17" height="13" rx="3" fill="#ffc857"/>
  <circle cx="16" cy="19" r="1.8" fill="#10233f"/>
  <path d="M16 20.2v2.8" stroke="#10233f" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;
const ADMIN_FAVICON_DATA_URI = `data:image/svg+xml;utf8,${encodeURIComponent(ADMIN_FAVICON_SVG)}`;

const LOGIN_ERROR_MESSAGES: Record<LoginErrorKind, string> = {
  credentials: 'Incorrect username or password.',
  rate_limited: 'Too many login attempts. Please wait 15 minutes and try again.',
};

// Generated by the public App build from the shared SecretInput. Only the
// empty field is static; CSRF and error state always come from this request.
const fieldPath = path.join(__dirname, '../../public/app/secret-input/field.html');
const passwordField = fs.existsSync(fieldPath) ? fs.readFileSync(fieldPath, 'utf8') : '';

// Server-rendered login form with an optional failure banner (?error= state).
// Shared by the GET route and the rate-limit handler below so blocked users
// still see a usable form with the reason, not a plain-text body.
function renderLoginPageHtml(error: LoginErrorKind | null, csrfToken: string): string {
  const banner = error
    ? `<div style="margin:-6px 0 16px;padding:8px 10px;border:1px solid #7a2733;background:#2a1114;color:#ff9db0;font-size:12px">${LOGIN_ERROR_MESSAGES[error]}</div>`
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Admin login</title><link rel="icon" type="image/svg+xml" href="${ADMIN_FAVICON_DATA_URI}">
<style>
:root{--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;--accent:#ec4b8a;--bg:#0c0c0c;--text:#e6e6e6;--border:#242424;--border-hi:#555;--muted:#bbb;--font-control:13px}
*{box-sizing:border-box}
body{background:#0c0c0c;color:#e6e6e6;font-family:-apple-system,system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;font-size:13px}
form{background:#111;border:1px solid #242424;padding:32px;width:340px;position:relative}
.tag{position:absolute;top:-1px;right:-1px;background:var(--accent);color:#0c0c0c;font-family:var(--mono);font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.18em;padding:3px 8px}
h2{margin:0 0 20px;font-family:var(--mono);font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.16em}
label{display:block;margin-bottom:6px;font-family:var(--mono);font-size:9px;color:#6a6a6a;text-transform:uppercase;letter-spacing:0.14em;margin-top:14px}
input{width:100%;padding:8px 10px;background:#0c0c0c;border:1px solid #242424;color:#e6e6e6;font-family:var(--mono);font-size:13px;outline:none}
input:focus{border-color:#3a3a3a}
button[type=submit]{width:100%;margin-top:20px;padding:9px;background:var(--accent);color:#0c0c0c;border:1px solid var(--accent);font-family:var(--mono);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.14em;cursor:pointer}
button[type=submit]:hover{background:#f06aa0;border-color:#f06aa0}
</style>
<link rel="stylesheet" href="/app/secret-input/field.css">
<script defer src="/app/secret-input/field.js"></script>
</head><body>
<form method="POST" action="/admin/login" autocomplete="off">
<span class="tag">ADMIN</span>
<h2>ai-proxy-hub</h2>
${banner}
<input type="hidden" name="csrfToken" value="${csrfToken}">
<label>Username</label><input name="username" required autocomplete="username">
<label for="admin-password">Password</label><div id="admin-secret-input">${passwordField}</div>
<label style="display:flex;align-items:center;gap:8px;margin-top:14px;text-transform:none;letter-spacing:0;font-family:inherit;color:#9a9a9a;font-size:12px;cursor:pointer">
<input type="checkbox" name="remember" value="on" style="width:auto;margin:0">
Keep me signed in for 30 days
</label>
<button type="submit">Sign in</button></form>
<script>document.querySelector('form').addEventListener('submit',function(){var b=this.querySelector('button[type=submit]');if(b){b.disabled=true;}});</script></body></html>`;
}

// Rate-limit login attempts to slow brute force (5 / 15 min / IP). A blocked
// attempt re-renders the login form with the rate-limit banner (429) so the
// feedback stays visible on the page.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req: Request, res: Response) => {
    const csrfToken = getOrCreateCsrfToken(req);
    req.session.save(() => {
      res.status(429).send(renderLoginPageHtml('rate_limited', csrfToken));
    });
  },
});

router.get(paths.admin.auth.login, (req: Request, res: Response) => {
  if (isTrustedLanMode()) {
    res.redirect('/admin/');
    return;
  }
  // Failed POSTs redirect back here with ?error=..., so the form re-renders
  // with a visible banner instead of a silent 302 -> 200 (no feedback in
  // either the network tab or on screen).
  const rawError = req.query.error;
  const error: LoginErrorKind | null =
    rawError === 'credentials' || rawError === 'rate_limited' ? rawError : null;
  const csrfToken = getOrCreateCsrfToken(req);
  req.session.save(() => {
    res.send(renderLoginPageHtml(error, csrfToken));
  });
});

router.post(paths.admin.auth.login, loginLimiter, csrfProtection, (req: Request, res: Response) => {
  if (isTrustedLanMode()) {
    res.redirect('/admin/');
    return;
  }
  const { username, password } = req.body;
  const creds = loadAdminCredentials();

  const usernameOk = typeof username === 'string' && username === creds.adminUsername;
  const { ok: passwordOk, legacy } = typeof creds.adminPasswordHash === 'string'
    ? verifyPassword(typeof password === 'string' ? password : '', creds.adminPasswordHash)
    : { ok: false, legacy: false };

  if (!usernameOk || !passwordOk) {
    emitLogEvent({
      level: 'warn',
      event: 'auth.admin.login_failed',
      message: 'Admin login failed',
      publicPath: req.path,
      status: 302,
      errorCode: 'invalid_admin_credentials',
    });
    // Land back on the login form with a visible error banner instead of a
    // silent 302 -> 200 re-render (no status code or message for the user).
    res.redirect('/admin/login?error=credentials');
    return;
  }

  // Upgrade legacy unsalted SHA-256 hashes transparently on successful login.
  if (legacy) {
    try {
      saveAdminCredentials({ ...creds, adminPasswordHash: hashPassword(password) });
      console.log('[security] admin password hash upgraded from SHA-256 to scrypt');
    } catch (err) {
      console.error('[security] failed to upgrade password hash:', err);
    }
  }

  // Regenerate session ID to prevent fixation.
  req.session.regenerate((err) => {
    if (err) {
      res.redirect('/admin/login');
      return;
    }
    req.session.admin = true;
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    req.session.epoch = creds.sessionEpoch;
    if (req.body.remember === 'on') {
      // 30 days. rolling: true in server.ts makes this a sliding window —
      // the cookie renews on each authed request, so an active session keeps
      // extending. 30 days of *inactivity* triggers expiry.
      req.session.cookie.maxAge = 1000 * 60 * 60 * 24 * 30;
    }
    req.session.save(() => res.redirect('/admin'));
  });
});

router.post(paths.admin.auth.logout, adminAuth, csrfProtection, (req: Request, res: Response) => {
  if (isTrustedLanMode()) {
    res.redirect('/admin/');
    return;
  }
  req.session.destroy(() => {
    res.redirect('/admin/login');
  });
});

// "Sign out everywhere": bump the session epoch in credentials.json. Every
// existing session is stamped with the old epoch, so adminAuth will reject
// them on next request. Also destroy the calling session so the initiator
// is logged out immediately.
router.post(paths.admin.sessions.revokeAll, adminAuth, csrfProtection, (req: Request, res: Response) => {
  if (isTrustedLanMode()) {
    res.json({ ok: true });
    return;
  }
  const creds = loadAdminCredentials();
  saveAdminCredentials({ ...creds, sessionEpoch: creds.sessionEpoch + 1 });
  req.session.destroy(() => res.json({ ok: true }));
});

// /admin and /admin/* are served by server.ts directly (sends the admin SPA
// shell, gated on a valid session). Don't register a /admin route here.

// Exposes the current session's CSRF token to the admin SPA so it can
// include it in X-CSRF-Token on state-changing fetches.
router.get(paths.admin.auth.csrf, adminAuth, (req: Request, res: Response) => {
  res.json({
    csrfToken: isTrustedLanMode() ? 'trusted-lan' : getOrCreateCsrfToken(req),
    ...(isTrustedLanMode() ? { accessMode: 'trusted-lan' } : {}),
  });
});

// Same public catalog the App pricing page renders, served to the admin
// pricing page through the session-authenticated admin API.
router.get(paths.admin.pricing, adminAuth, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getPublicPricingCatalog());
});

function localHubBaseUrl(req: Request): string {
  return `http://127.0.0.1:${req.socket.localPort || 4000}`;
}

router.get(paths.admin.preflight._index, adminAuth, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(getAdminPreflightJobSnapshot());
});

router.post(paths.admin.preflight._index, adminAuth, csrfProtection, (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const snapshot = startAdminPreflightJob({
      hubBaseUrl: localHubBaseUrl(req),
      profiles: req.body?.profiles,
    });
    res.status(202).json(snapshot);
  } catch (err) {
    if (err instanceof PreflightAlreadyRunningError) {
      res.status(409).json({
        error: err.message,
        code: err.code,
        snapshot: err.snapshot,
      });
      return;
    }
    next(err);
  }
});

router.post(paths.admin.preflight.retry, adminAuth, csrfProtection, (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const nodeId = typeof req.body?.nodeId === 'string' ? req.body.nodeId.trim() : '';
    const snapshot = startAdminPreflightNodeRetry({
      nodeId,
      hubBaseUrl: localHubBaseUrl(req),
    });
    res.status(202).json(snapshot);
  } catch (err) {
    if (err instanceof PreflightAlreadyRunningError) {
      res.status(409).json({
        error: err.message,
        code: err.code,
        snapshot: err.snapshot,
      });
      return;
    }
    if (err instanceof PreflightNodeRetryError) {
      res.status(409).json({ error: err.message, code: err.code });
      return;
    }
    next(err);
  }
});

router.post(paths.admin.preflight.cancel, adminAuth, csrfProtection, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(cancelAdminPreflightJob());
});

router.get(paths.admin.comfyui.status, adminAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    const [adminStatus, service] = await Promise.all([
      getComfyUIAdminStatus(),
      getComfyUIServiceStatus(),
    ]);
    res.json({ ...adminStatus, service });
  } catch (error) {
    next(error);
  }
});

function hardwareRouteError(res: Response, error: unknown): void {
  if (error instanceof HardwareMonitorValidationError) {
    res.status(error.statusCode).json({
      error: {
        code: error.code,
        message: error.message,
      },
    });
    return;
  }
  res.status(503).json({
    error: {
      code: 'hardware_monitor_unavailable',
      message: 'Hardware Monitor is unavailable',
    },
  });
}

router.get(paths.admin.hardware.topology, adminAuth, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(getHardwareTopology());
  } catch (error) {
    hardwareRouteError(res, error);
  }
});

router.get(paths.admin.hardware.status, adminAuth, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(getHardwareStatus(String(req.query.scope ?? 'fleet')));
  } catch (error) {
    hardwareRouteError(res, error);
  }
});

router.get(paths.admin.hardware.metrics, adminAuth, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(getHardwareMetrics({
      scope: String(req.query.scope ?? 'fleet'),
      from: Number(req.query.from),
      to: Number(req.query.to),
      series: String(req.query.series ?? 'summary-and-targets'),
    }));
  } catch (error) {
    hardwareRouteError(res, error);
  }
});

router.get(paths.admin.hardware.control, adminAuth, async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await getHardwareControlStatus());
  } catch (error) {
    const status = error instanceof HardwareControlError ? error.statusCode : 503;
    res.status(status).json({ error: { code: 'hardware_control_unavailable', message: 'Hardware Control is unavailable' } });
  }
});

router.post(paths.admin.hardware.controlByTargetId, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.body?.mode !== undefined || req.body?.modeId !== undefined) {
      throw new HardwareControlError(400, 'invalid_action');
    }
    const target = String(req.params.targetId);
    const operation = await startServiceOperation(target, req.body?.service);
    res.status(202).json({ operation });
  } catch (error) {
    const status = error instanceof HardwareControlError ? error.statusCode : 503;
    const code = error instanceof HardwareControlError ? error.message : 'hardware_control_unavailable';
    res.status(status).json({ error: { code, message: code } });
  }
});

router.get(paths.admin.comfyui.jobs, adminAuth, (req: Request, res: Response) => {
  const limit = Number.parseInt(String(req.query.limit ?? '25'), 10);
  const offset = Number.parseInt(String(req.query.offset ?? '0'), 10);
  const boundedLimit = Math.min(Math.max(Number.isFinite(limit) ? limit : 25, 1), 100);
  const boundedOffset = Math.max(Number.isFinite(offset) ? offset : 0, 0);
  res.setHeader('Cache-Control', 'no-store');
  const jobs = listAdminComfyUIJobs(boundedLimit, boundedOffset);
  const total = countAdminComfyUIJobs();
  res.json({
    jobs,
    total,
    limit: boundedLimit,
    offset: boundedOffset,
    hasMore: boundedOffset + jobs.length < total,
  });
});

router.get(paths.admin.comfyui.jobsByJobId, adminAuth, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const job = getAdminComfyUIJobDetail(String(req.params.jobId));
  if (!job) {
    res.status(404).json({ error: 'ComfyUI job not found' });
    return;
  }
  res.json(job);
});

router.get(paths.admin.comfyui.models, adminAuth, async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await listComfyUIModels());
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.get(paths.admin.comfyui.modelsDownloads, adminAuth, async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json(await listComfyUIModelDownloads());
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.post(paths.admin.comfyui.modelsDownload, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    res.status(202).json(await downloadComfyUIModel(req.body, 'admin'));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.post(paths.admin.comfyui.modelsDownloadByJobIdCancel, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    res.status(202).json(await cancelComfyUIModelDownload(String(req.params.jobId ?? '')));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.post(paths.admin.comfyui.modelsDelete, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    res.json(await deleteComfyUIModel(req.body));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.get(paths.admin.comfyui.metrics, adminAuth, (req: Request, res: Response) => {
  const now = Date.now();
  const from = Number.isFinite(Number(req.query.from)) ? Number(req.query.from) : now - 24 * 60 * 60 * 1000;
  const to = Number.isFinite(Number(req.query.to)) ? Number(req.query.to) : now;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ samples: getComfyUIMetrics(from, to) });
});

router.get(paths.admin.comfyui.plugins, adminAuth, async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    res.json({ available: true, data: await listComfyUIPlugins(), audit: listComfyUIPluginAudit() });
  } catch (error) {
    res.json({ available: false, error: error instanceof Error ? error.message : String(error), audit: listComfyUIPluginAudit() });
  }
});

router.post(paths.admin.comfyui.pluginsActions, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    res.json(await applyComfyUIPluginAction(isTrustedLanMode() ? 'trusted-lan' : 'admin', 'admin', req.body));
  } catch (error) {
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.post(paths.admin.comfyui.queueActions, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  if (req.body?.action !== 'cancel' || typeof req.body?.jobId !== 'string') {
    res.status(400).json({ error: 'Only an explicit owned job cancellation is supported' });
    return;
  }
  const ownerId = getComfyUIJobOwnerId(req.body.jobId);
  if (!ownerId || !await cancelComfyUIJob(ownerId, req.body.jobId)) {
    res.status(404).json({ error: 'ComfyUI job not found or is no longer active' });
    return;
  }
  emitLogEvent({
    level: 'info',
    event: 'comfyui.queue.job_cancelled',
    message: 'Admin cancelled an ComfyUI job',
    publicPath: req.path,
    status: 200,
    details: { jobId: req.body.jobId, ownerId, actor: isTrustedLanMode() ? 'trusted-lan' : 'admin' },
  });
  res.json({ ok: true });
});

router.post(paths.admin.providers.openaiCodexLogin, adminAuth, csrfProtection, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await startOpenAiCodexDeviceLogin();
    clearProviderCatalogCache('openai-codex');
    res.json(status);
  } catch (err) {
    next(err);
  }
});

router.get(paths.admin.providers.openaiCodexLogin, adminAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await getOpenAiCodexLoginStatus();
    if (status.status !== 'pending') clearProviderCatalogCache('openai-codex');
    res.json(status);
  } catch (err) {
    next(err);
  }
});

router.delete(paths.admin.providers.openaiCodexLogin, adminAuth, csrfProtection, (_req: Request, res: Response) => {
  clearOpenAiCodexAuth();
  clearProviderCatalogCache('openai-codex');
  res.json({ ok: true });
});

router.post(paths.admin.providers.openaiCodexLoginCancel, adminAuth, csrfProtection, (_req: Request, res: Response) => {
  cancelOpenAiCodexDeviceLogin();
  res.json({ ok: true });
});

router.post(paths.admin.providers.copilotLogin, adminAuth, csrfProtection, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await startGitHubCopilotDeviceLogin();
    clearProviderCatalogCache('copilot');
    res.json(status);
  } catch (err) {
    next(err);
  }
});

router.get(paths.admin.providers.copilotLogin, adminAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await getGitHubCopilotLoginStatus();
    if (status.status !== 'pending') clearProviderCatalogCache('copilot');
    res.json(status);
  } catch (err) {
    next(err);
  }
});

router.delete(paths.admin.providers.copilotLogin, adminAuth, csrfProtection, (_req: Request, res: Response) => {
  clearGitHubCopilotAuth();
  clearProviderCatalogCache('copilot');
  res.json({ ok: true });
});

router.post(paths.admin.providers.copilotLoginCancel, adminAuth, csrfProtection, (_req: Request, res: Response) => {
  cancelGitHubCopilotDeviceLogin();
  res.json({ ok: true });
});

router.get(paths.admin.keys._index, adminAuth, (_req: Request, res: Response) => {
  res.json(listKeys());
});

async function adminProviderDiagnostics(force = false) {
  const states = await getProviderDiagnosticStates({ force });
  return states.map((state) => {
      const publicEndpoints = state.provider === 'self-host' ? listSelfHostEndpoints() : [];
      const publicEndpointsById = new Map(publicEndpoints.map((endpoint) => [endpoint.id, endpoint]));
      const endpointDetails = state.endpointDetails ?? (state.provider === 'self-host'
        ? publicEndpoints.map((endpoint) => ({
          id: endpoint.id,
          name: endpoint.name,
          baseUrl: endpoint.baseUrl,
          enabled: endpoint.enabled,
          legacy: endpoint.legacy,
          configured: state.configured,
          available: state.available,
          modelCount: state.models.length,
          routeAvailableEndpoints: state.routeAvailableEndpoints,
          unavailableReason: state.unavailableReason,
          lastCheckedAt: state.lastCheckedAt,
          lastSuccessfulCatalogAt: state.lastSuccessfulCatalogAt,
          rawCatalog: undefined,
          verification: undefined,
          discoveryState: state.available ? 'ready' as SelfHostDiscoveryState : state.lastCheckedAt ? 'offline' as SelfHostDiscoveryState : 'unchecked' as SelfHostDiscoveryState,
        }))
        : undefined);
      return {
        id: state.provider,
        name: PROVIDER_NAMES[state.provider],
        configured: state.configured,
        available: state.available,
        baseUrl: state.provider === 'self-host' ? state.endpointDetails?.[0]?.baseUrl ?? providerBaseUrl(state.provider) : providerBaseUrl(state.provider),
        unavailableReason: state.unavailableReason,
        lastCheckedAt: state.lastCheckedAt,
        lastSuccessfulCatalogAt: state.lastSuccessfulCatalogAt,
        upstreamResponse: state.rawCatalog,
        catalogModelCount: state.available ? state.models.length : 0,
        endpoints: endpointDetails?.map((endpoint) => ({
          ...publicEndpointsById.get(endpoint.id),
          id: endpoint.id,
          name: endpoint.name,
          baseUrl: endpoint.baseUrl,
          enabled: endpoint.enabled,
          legacy: endpoint.legacy,
          configured: endpoint.configured,
          available: endpoint.available,
          modelCount: endpoint.modelCount,
          routeAvailableEndpoints: endpoint.routeAvailableEndpoints,
          unavailableReason: endpoint.unavailableReason,
          discoveryState: endpoint.discoveryState,
          lastCheckedAt: endpoint.lastCheckedAt,
          lastSuccessfulCatalogAt: endpoint.lastSuccessfulCatalogAt,
          upstreamResponse: endpoint.rawCatalog,
          verification: endpoint.verification,
        })),
        models: (state.available ? state.models : []).map((model) => ({
          id: model.id,
          supportedEndpoints: model.supported_endpoints.map((endpoint) => endpoint.path),
          details: publicModelDetails(model),
          upstreamModel: model[PROVIDER_RAW_MODEL_METADATA],
        })),
      };
    });
}

router.get(paths.admin.providers._index, adminAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await adminProviderDiagnostics());
  } catch (err) {
    next(err);
  }
});

router.post(paths.admin.providers.ping, adminAuth, csrfProtection, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.body?.category !== undefined && req.body.category !== 'llm' && req.body.category !== 'all') {
      res.status(400).json({ error: 'category must be llm or all' }); return;
    }
    res.json({ results: await pingProviders(req.body?.category ?? 'all') });
  } catch (error) { next(error); }
});
router.post(paths.admin.providers.byProviderPing, adminAuth, csrfProtection, async (req: Request, res: Response, next: NextFunction) => {
  const provider = req.params.provider as string;
  if (![...LLM_PROVIDERS, ...EXTRA_PROVIDERS].some(id => id === provider)) {
    res.status(400).json({ error: 'Unknown provider' }); return;
  }
  try { res.json({ results: await pingProvider(provider as Parameters<typeof pingProvider>[0], req.body ?? {}) }); }
  catch (error) { next(error); }
});
router.post(paths.admin.providers.selfHost.endpointsPing, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try { res.json(await pingSelfHost(temporarySelfHostEndpoint(req.body), true)); }
  catch { res.status(400).json({ error: 'Invalid endpoint settings' }); }
});
router.post(paths.admin.providers.selfHost.endpointsByIdPing, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try { res.json(await pingSavedEndpoint(req.params.id as string)); }
  catch { res.status(404).json({ error: 'endpoint not found' }); }
});

router.post(paths.admin.providers.detect, adminAuth, csrfProtection, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await adminProviderDiagnostics(true));
  } catch (err) {
    next(err);
  }
});

router.get(paths.admin.providers.selfHost.endpoints, adminAuth, (_req: Request, res: Response) => {
  res.json(listSelfHostEndpoints());
});

function temporarySelfHostEndpoint(body: any) {
  if (!body || typeof body.baseUrl !== 'string' || !body.baseUrl.trim()) throw new Error('baseUrl is required');
  const url = new URL(body.baseUrl.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('baseUrl must use http or https');
  url.username = '';
  url.password = '';
  const stored = typeof body.id === 'string' ? getSelfHostEndpointRecord(body.id) : null;
  if (stored?.pairedTailnetOrigin) {
    if (url.toString().replace(/\/+$/, '') !== stored.pairedTailnetOrigin) {
      throw new Error('change the paired address by re-enrolling the engine device');
    }
    return stored;
  }
  const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : stored?.apiKey ?? '';
  return {
    id: typeof body.id === 'string' ? body.id : 'temporary',
    name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Temporary endpoint',
    baseUrl: url.toString().replace(/\/+$/, ''),
    apiKey,
    enabled: true,
    hasApiKey: Boolean(apiKey),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

router.post(paths.admin.providers.selfHost.endpointsDetect, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    res.json(await detectSelfHostEndpoint(temporarySelfHostEndpoint(req.body)));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post(paths.admin.providers.selfHost.endpointsByIdDetect, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    if (!getSelfHostEndpointRecord(req.params.id as string)) { res.status(404).json({ error: 'endpoint not found' }); return; }
    res.json(await detectSavedSelfHostEndpoint(req.params.id as string));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post(paths.admin.engine.enrollments, adminAuth, csrfProtection, (req: Request, res: Response) => {
  // One one-time token per call; the response embeds the single command the
  // operator runs on the device.
  const hint = typeof req.body?.nameHint === 'string' ? req.body.nameHint.slice(0, 120) : '';
  const origin = engineHubOrigin(req);
  if (!origin) { res.status(400).json({ error: 'invalid_origin' }); return; }
  const { id, token } = createEngineEnrollment(hint);
  const command = `curl -fsSL ${origin}${paths.engineEnrollSh} | TOKEN=${token} bash`;
  const windowsCommand = `$env:TOKEN='${token}'; irm ${origin}${paths.engineEnrollPs} | iex`;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ id, command, windowsCommand });
});

router.get(paths.admin.engine.enrollments, adminAuth, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(engineEnrollmentSnapshot());
});

router.get(paths.admin.engine.enrollmentEvents, adminAuth, engineEnrollmentEvents);

router.delete(paths.admin.engine.enrollmentById, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try { await revokeEngineEnrollment(String(req.params.id)); }
  catch { res.status(503).json({ error: 'engine_revoke_unavailable' }); return; }
  res.json({ ok: true });
});

router.post(paths.admin.providers.selfHost.endpoints, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    const endpoint = saveSelfHostEndpoint(req.body ?? {});
    if (endpoint.enabled) await detectSavedSelfHostEndpoint(endpoint.id);
    res.json(endpoint);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.patch(paths.admin.providers.selfHost.endpointsById, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  try {
    const endpoint = saveSelfHostEndpoint({ ...(req.body ?? {}), id: req.params.id });
    if (endpoint.enabled) await detectSavedSelfHostEndpoint(endpoint.id);
    res.json(endpoint);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete(paths.admin.providers.selfHost.endpointsById, adminAuth, csrfProtection, (req: Request, res: Response) => {
  try {
    deleteSelfHostEndpoint(req.params.id as string);
    clearSelfHostEndpointCatalog(req.params.id as string);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get(paths.admin.services._index, adminAuth, (_req: Request, res: Response) => {
  res.json(publicServiceConfig());
});

router.patch(paths.admin.services._index, adminAuth, csrfProtection, (req: Request, res: Response) => {
  try {
    saveServiceConfig(req.body ?? {});
    if ('azureLlmEndpoint' in req.body || 'azureLlmKey' in req.body || 'azureLlmModels' in req.body) clearProviderCatalogCache('azure');
    if ('deepseekApiKey' in req.body) clearProviderCatalogCache('deepseek');
    if ('geminiApiKey' in req.body || 'geminiBaseUrl' in req.body) clearProviderCatalogCache('gemini');
    res.json(publicServiceConfig());
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post(paths.admin.services.ping, adminAuth, csrfProtection, async (req: Request, res: Response) => {
  const service = req.body?.service;
  if (service !== 'azure' && service !== 'azure-speech' && service !== 'breeze' && service !== 'comfyui' && service !== 'comfyui-ops') {
    res.status(400).json({ error: 'service must be azure, azure-speech, breeze, comfyui, or comfyui-ops' });
    return;
  }
  try {
    res.json(await pingService(service as PingableService, req.body ?? {}));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post(paths.admin.keys._index, adminAuth, csrfProtection, (req: Request, res: Response) => {
  const { name } = req.body;
  if (!name || typeof name !== 'string') { res.status(400).json({ error: 'name required' }); return; }
  res.json(createKey(name));
});

router.delete(paths.admin.keys.byId, adminAuth, csrfProtection, (req: Request, res: Response) => {
  deleteKey(req.params.id as string);
  res.json({ ok: true });
});

router.patch(paths.admin.keys.byId, adminAuth, csrfProtection, (req: Request, res: Response) => {
  try {
    updateKey(req.params.id as string, req.body);
    res.json({ ok: true });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  }
});

router.get(paths.admin.stats._index, adminAuth, async (_req: Request, res: Response) => {
  const overview = await usageJob('overview');
  const keys = listKeys();

  const keyStats = keys.map((k) => {
    const models = overview.modelsByKeyId.get(k.id) ?? [];
    const keyCost = models.reduce((s, m) => s + m.costUsd, 0);
    return {
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      lastUsedAt: k.lastUsedAt,
      enabled: k.enabled,
      providers: k.providers,
      costUsd: keyCost,
      models,
    };
  });

  res.json({
    models: overview.models,
    grandTotal: overview.grandTotal,
    keys: keyStats,
    pricingTable: MODEL_PRICING,
  });
});

// Daily usage series for the admin dashboard chart. Filters by time window
// (days), optional model, optional api key. The model breakdown is returned
// for the usage page's shared stacked chart and model-share table.
const ADMIN_USAGE_SURFACES = new Set<UsageSurface>(['llm', 'img-gen', 'comfyui']);

function readAdminUsageSurface(req: Request, res: Response): UsageSurface | undefined | null {
  const raw = req.query.surface;
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string' && ADMIN_USAGE_SURFACES.has(value as UsageSurface)) {
    return value as UsageSurface;
  }
  res.status(400).json({ error: 'Invalid usage surface.' });
  return null;
}

router.get(paths.admin.stats.models, adminAuth, async (req: Request, res: Response) => {
  if (readUsageProvider(req, res) === null) return;
  const surface = readAdminUsageSurface(req, res);
  if (surface === null) return;
  const days = Math.min(Math.max(parseInt(String(req.query.days ?? '30'), 10) || 30, 1), 365);
  const apiKeyId = typeof req.query.keyId === 'string' ? req.query.keyId : undefined;
  const scope = { apiKeyId, surface, fromMs: fromMsForDays(days) };
  const providerModels = await usageJob('models', scope);
  const models = [...new Set(providerModels.map((row) => row.model))].sort();
  res.json({ models, providerModels });
});

router.get(paths.admin.stats.daily, adminAuth, async (req: Request, res: Response) => {
  const identity = readUsageProvider(req, res);
  if (identity === null) return;
  const days = Math.min(Math.max(parseInt(String(req.query.days ?? '30'), 10) || 30, 1), 365);
  const model = typeof req.query.model === 'string' && req.query.model ? req.query.model : null;
  const keyId = typeof req.query.keyId === 'string' && req.query.keyId ? req.query.keyId : null;
  const surface = readAdminUsageSurface(req, res);
  if (surface === null) return;
  const fromMs = fromMsForDays(days);
  const bundle = await usageJob('daily', { ...identity, days, model, apiKeyId: keyId, surface, fromMs });

  res.json({ days, model, keyId, summary: bundle.summary, series: bundle.series, byKey: bundle.byKey, byModel: bundle.byModel });
});

// Daily per-model performance series for the LLM Usage tab's request
// performance line charts (prefill/decode tokens-s, e2e time). Same filter
// contract as /admin/api/stats/daily.
router.get(paths.admin.stats.perf, adminAuth, async (req: Request, res: Response) => {
  const identity = readUsageProvider(req, res);
  if (identity === null) return;
  const days = Math.min(Math.max(parseInt(String(req.query.days ?? '30'), 10) || 30, 1), 365);
  const model = typeof req.query.model === 'string' && req.query.model ? req.query.model : null;
  const keyId = typeof req.query.keyId === 'string' && req.query.keyId ? req.query.keyId : null;
  const surface = readAdminUsageSurface(req, res);
  if (surface === null) return;
  const fromMs = fromMsForDays(days);

  // One fetch covers both renderings: the daily (day, model) sample
  // summaries (dates/rows) and the per-request scatter series (points) —
  // both project the same success-only snapshot, so the extra cost is a
  // read-time pass, not a second query.
  const scope = { ...identity, days, model, apiKeyId: keyId, surface, fromMs };
  if (req.query.view === 'points') return res.json(await usageJob('points', scope));
  const perf = dailyPerf(scope);
  res.json({ ...perf, ...perfPoints(scope) });
});

// One page of the most recent requests, newest first, for the shared usage
// template's request list. Same filter contract as /admin/api/stats/daily
// (all surfaces, matching the admin's existing stats scope); the window start
// is derived server-side from `days`.
router.get(paths.admin.stats.recent, adminAuth, (req: Request, res: Response) => {
  const identity = readUsageProvider(req, res);
  if (identity === null) return;
  const days = Math.min(Math.max(parseInt(String(req.query.days ?? '30'), 10) || 30, 1), 365);
  const model = typeof req.query.model === 'string' && req.query.model ? req.query.model : null;
  const keyId = typeof req.query.keyId === 'string' && req.query.keyId ? req.query.keyId : null;
  const surface = readAdminUsageSurface(req, res);
  if (surface === null) return;
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? '50'), 10) || 50, 1), 200);
  const offset = Math.min(Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0), 1_000_000);

  const page = recent({ ...identity, days, model, apiKeyId: keyId, surface, limit, offset });
  res.json({ rows: page.rows, total: page.total, limit, offset, days });
});

export default router;
