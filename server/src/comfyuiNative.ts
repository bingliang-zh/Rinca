import { nativeUpload, InputError } from './comfyuiUploads';
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { NextFunction, Request, Response as ExpressResponse } from 'express';
import { createProxyMiddleware, type RequestHandler } from 'http-proxy-middleware';
import { getDb } from './db';
import { TRUSTED_LAN_API_KEY_ID, canUseExtraProvider, getApiKeyById, onApiKeyChange } from './auth';
import { EXTRA_PROVIDER } from './providerTypes';
import { isTrustedLanMode } from './trustedLanMode';
import { isComfyUIConfigured, resolveComfyUITarget, type ResolvedMediaTarget } from './engineMedia';
import { trackUpgradedSocket } from './upgradedConnections';
import { fetchWithUpstreamTimeout, readUpstreamFetchBody } from './upstream';
import { applyComfyUIPluginAction, isComfyUIMaintenanceLocked } from './comfyuiOps';
import {
  cancelComfyUIJob,
  canAccessComfyUIOutput,
  getComfyUINativeHistory,
  getComfyUINativeQueue,
  ComfyUIJobError,
  submitComfyUIJob,
} from './comfyuiJobs';

const ComfyUI_NATIVE_COOKIE = 'comfyui_native_session';
const ComfyUI_NATIVE_SESSION_TTL_MS = 30 * 60 * 1000;
const ComfyUI_NATIVE_PROVISION_TIMEOUT_MS = 15_000;
const ComfyUI_NATIVE_MAX_JSON_BYTES = 2 * 1024 * 1024;
const ComfyUI_NATIVE_MAX_OBJECT_INFO_BYTES = 16 * 1024 * 1024;
// Over a private reverse-proxy hop, ComfyUI's /object_info can take 15–20
// seconds before its ~1.4 MB response starts arriving. Keep session
// provisioning bounded tightly, but allow this read to complete without
// surfacing a misleading "connection failed" error in the native frontend.
const ComfyUI_NATIVE_OBJECT_INFO_TIMEOUT_MS = 120_000;
const ComfyUI_NATIVE_BOOTSTRAP_PATH = '/_hub/session-bootstrap.js';
// The native UI owns workflow selection, templates, nodes, and output paths.
// The Hub only supplies the authenticated same-origin gateway path.
const COMFYUI_NATIVE_WORKSPACE_PATH = '/comfyui/';

interface ComfyUINativeSession {
  apiKeyId: string;
  comfyUserId: string;
  expiresAt: number;
  clientIds: Map<string, string>;
}

interface ComfyUINativeRequest extends Request {
  comfyUser?: string;
  apiKeyId?: string;
  nativeToken?: string;
}

interface ComfyUINativeUpgradeRequest extends IncomingMessage {
  comfyUser?: string;
}

interface ComfyUsersResponse {
  users: Record<string, unknown>;
}

class ComfyUINativeError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ComfyUINativeError';
  }
}

const nativeSessions = new Map<string, ComfyUINativeSession>();
const userProvisioning = new Map<string, Promise<string>>();

function comfyTarget(): ResolvedMediaTarget {
  const target = resolveComfyUITarget();
  if (!target) {
    throw new ComfyUINativeError(
      503,
      'comfyui_not_configured',
      isComfyUIConfigured() ? 'ComfyUI Engine service is unavailable' : 'ComfyUI is not configured',
    );
  }
  return target;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncate(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return (text || 'Unknown ComfyUI error').slice(0, 500);
}

function javascriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function inputNamespaceFor(apiKeyId: string): string {
  return `hub/${crypto.createHash('sha256').update(`input:${apiKeyId}`).digest('hex').slice(0, 24)}`;
}

function hasForeignInputReference(value: unknown, namespace: string, key = ''): boolean {
  if (typeof value === 'string') {
    return /image|mask|file|audio|video/i.test(key) && value.startsWith('hub/') && !value.startsWith(`${namespace}/`);
  }
  if (Array.isArray(value)) return value.some((item) => hasForeignInputReference(item, namespace, key));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([childKey, child]) => hasForeignInputReference(child, namespace, childKey));
}

function filterImageUploadOptions(value: unknown, namespace: string): unknown {
  if (Array.isArray(value)) {
    if (Array.isArray(value[0]) && isRecord(value[1]) && value[1].image_upload === true) {
      return [value[0].filter((item) => typeof item === 'string' && item.startsWith(`${namespace}/`)), ...value.slice(1)];
    }
    return value.map((item) => filterImageUploadOptions(item, namespace));
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, filterImageUploadOptions(child, namespace)]));
}

function managerPluginAction(input: unknown): { action: string; packageId: string; version?: string } {
  if (!isRecord(input) || !isRecord(input.params) || typeof input.kind !== 'string') {
    throw new ComfyUINativeError(400, 'comfyui_invalid_plugin_request', 'Invalid ComfyUI Manager task');
  }
  const params = input.params;
  let packageId: unknown;
  switch (input.kind) {
    case 'install':
      if (params.repository || (Array.isArray(params.pip) && params.pip.length > 0)) {
        throw new ComfyUINativeError(403, 'comfyui_admin_only_plugin_operation', 'Arbitrary plugin sources and pip packages are not allowed');
      }
      packageId = params.id;
      break;
    case 'update':
    case 'disable':
    case 'uninstall':
      packageId = params.node_name;
      break;
    case 'enable':
      packageId = params.cnr_id;
      break;
    default:
      throw new ComfyUINativeError(403, 'comfyui_admin_only_plugin_operation', 'This ComfyUI Manager operation is not delegated');
  }
  if (typeof packageId !== 'string' || !packageId) {
    throw new ComfyUINativeError(400, 'comfyui_invalid_plugin_request', 'ComfyUI Manager task is missing a registry package id');
  }
  const version = typeof params.selected_version === 'string' && !['latest', 'nightly'].includes(params.selected_version)
    ? params.selected_version
    : undefined;
  return { action: input.kind, packageId, ...(version ? { version } : {}) };
}

function isManagerPath(path: string): boolean {
  return [
    '/manager/',
    '/customnode/',
    '/api/manager/',
    '/v2/manager/',
    '/v2/customnode/',
    '/v2/snapshot/',
    '/v2/comfyui_manager/',
  ].some((prefix) => path.startsWith(prefix));
}

function isSafeManagerRead(path: string): boolean {
  return [
    /^\/v2\/manager\/(?:version|is_legacy_manager_ui|queue\/status)$/,
    /^\/v2\/customnode\/(?:installed|getlist|getmappings)$/,
    /^\/v2\/customnode\/(?:versions|disabled_versions)\/[A-Za-z0-9._-]+$/,
    /^\/customnode\/alternatives$/,
  ].some((pattern) => pattern.test(path));
}

async function serveNativeIndex(req: ComfyUINativeRequest, res: ExpressResponse): Promise<void> {
  const target = comfyTarget();
  let response: globalThis.Response;
  try {
    response = await fetchWithUpstreamTimeout(`${target.baseUrl}/`, {
      headers: {
        ...target.headers,
        Accept: 'text/html',
        ...(req.comfyUser ? { 'comfy-user': req.comfyUser } : {}),
      },
    }, ComfyUI_NATIVE_PROVISION_TIMEOUT_MS);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'connection error';
    throw new ComfyUINativeError(502, 'comfyui_upstream_unreachable', `ComfyUI connection failed (${code})`);
  }
  const body = await readUpstreamFetchBody(response, ComfyUI_NATIVE_MAX_JSON_BYTES);
  if (!response.ok) {
    throw new ComfyUINativeError(502, 'comfyui_upstream_error', `ComfyUI request failed: status ${response.status}`);
  }
  const html = body.toString('utf8');
  const bootstrap = `<script src="/comfyui${ComfyUI_NATIVE_BOOTSTRAP_PATH}"></script>`;
  const injected = /<head(?:\s[^>]*)?>/i.test(html)
    ? html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${bootstrap}`)
    : `${bootstrap}${html}`;
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(injected);
}

async function comfyJson(path: string, init: RequestInit = {}): Promise<unknown> {
  const target = comfyTarget();
  let response: globalThis.Response;
  try {
    response = await fetchWithUpstreamTimeout(
      `${target.baseUrl}${path}`,
      { ...init, headers: { ...target.headers, ...(init.headers as Record<string, string> | undefined) } },
      ComfyUI_NATIVE_PROVISION_TIMEOUT_MS,
    );
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string'
      ? error.code
      : error instanceof Error && error.name
        ? error.name
        : 'connection error';
    throw new ComfyUINativeError(502, 'comfyui_upstream_unreachable', `ComfyUI connection failed (${code})`);
  }

  const body = await readUpstreamFetchBody(response, ComfyUI_NATIVE_MAX_JSON_BYTES);
  let parsed: unknown = {};
  try {
    if (body.length > 0) parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new ComfyUINativeError(502, 'comfyui_invalid_response', `ComfyUI returned invalid JSON (${response.status})`);
  }
  if (!response.ok) {
    const detail = isRecord(parsed) ? parsed.message ?? parsed.error : `status ${response.status}`;
    throw new ComfyUINativeError(502, 'comfyui_upstream_error', `ComfyUI request failed: ${truncate(detail)}`);
  }
  return parsed;
}

async function listComfyUsers(): Promise<ComfyUsersResponse> {
  const response = await comfyJson('/users');
  if (!isRecord(response) || !isRecord(response.users)) {
    throw new ComfyUINativeError(
      503,
      'comfyui_multi_user_required',
      'ComfyUI must be started with --multi-user for the native ComfyUI workspace',
    );
  }
  return { users: response.users };
}

function userNameFor(apiKeyId: string): string {
  const suffix = crypto.createHash('sha256').update(apiKeyId).digest('hex').slice(0, 16);
  return `hub-${suffix}`;
}

async function provisionComfyUser(apiKeyId: string): Promise<string> {
  const { users } = await listComfyUsers();
  const expectedName = userNameFor(apiKeyId);
  const stored = getDb().prepare(`
    SELECT comfy_user_id AS comfyUserId
    FROM comfyui_users
    WHERE api_key_id = ?
  `).get(apiKeyId) as { comfyUserId?: string } | undefined;

  if (stored?.comfyUserId && Object.prototype.hasOwnProperty.call(users, stored.comfyUserId)) {
    return stored.comfyUserId;
  }

  const existing = Object.entries(users).find(([, name]) => name === expectedName)?.[0];
  if (existing) {
    getDb().prepare(`
      INSERT INTO comfyui_users (api_key_id, comfy_user_id, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(api_key_id) DO UPDATE SET comfy_user_id = excluded.comfy_user_id
    `).run(apiKeyId, existing, Date.now());
    return existing;
  }

  const created = await comfyJson('/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: expectedName }),
  });
  if (typeof created !== 'string' || !created || created.length > 200) {
    throw new ComfyUINativeError(502, 'comfyui_invalid_user_response', 'ComfyUI did not return a valid user id');
  }

  getDb().prepare(`
    INSERT INTO comfyui_users (api_key_id, comfy_user_id, created_at)
    VALUES (?, ?, ?)
    ON CONFLICT(api_key_id) DO UPDATE SET comfy_user_id = excluded.comfy_user_id
  `).run(apiKeyId, created, Date.now());
  return created;
}

export async function ensureComfyUser(apiKeyId: string): Promise<string> {
  const running = userProvisioning.get(apiKeyId);
  if (running) return running;
  const promise = provisionComfyUser(apiKeyId).finally(() => userProvisioning.delete(apiKeyId));
  userProvisioning.set(apiKeyId, promise);
  return promise;
}

function cookieValue(header: string | undefined): string | null {
  if (!header) return null;
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0) continue;
    const name = item.slice(0, separator).trim();
    if (name !== ComfyUI_NATIVE_COOKIE) continue;
    try {
      return decodeURIComponent(item.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function cookieHeader(request: Request): string {
  const secure = request.secure ? '; Secure' : '';
  return `${ComfyUI_NATIVE_COOKIE}=PLACEHOLDER; Path=/comfyui; Max-Age=${Math.floor(ComfyUI_NATIVE_SESSION_TTL_MS / 1000)}; HttpOnly; SameSite=Lax${secure}`;
}

function setSessionCookie(res: ExpressResponse, token: string, req: Request): void {
  res.setHeader('Set-Cookie', cookieHeader(req).replace('PLACEHOLDER', encodeURIComponent(token)));
}

function sessionForRequest(req: IncomingMessage): ComfyUINativeSession | null {
  const token = cookieValue(req.headers.cookie);
  if (!token) return null;
  const session = nativeSessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    nativeSessions.delete(token);
    return null;
  }
  const owner = getDb().prepare(`SELECT enabled FROM api_keys WHERE id = ?`).get(session.apiKeyId) as { enabled?: number } | undefined;
  if (!owner || !owner.enabled) {
    nativeSessions.delete(token);
    return null;
  }
  const apiKey = getApiKeyById(session.apiKeyId);
  if (!apiKey || (!isTrustedLanMode() && !canUseExtraProvider(apiKey, EXTRA_PROVIDER.comfyui))) {
    nativeSessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + ComfyUI_NATIVE_SESSION_TTL_MS;
  return session;
}

export async function createComfyUINativeSession(apiKeyId: string): Promise<{ path: string; token: string }> {
  const comfyUserId = await ensureComfyUser(apiKeyId);
  const token = crypto.randomBytes(32).toString('base64url');
  nativeSessions.set(token, {
    apiKeyId,
    comfyUserId,
    expiresAt: Date.now() + ComfyUI_NATIVE_SESSION_TTL_MS,
    clientIds: new Map(),
  });
  for (const [key, session] of nativeSessions) {
    if (session.expiresAt <= Date.now()) nativeSessions.delete(key);
  }
  return { path: COMFYUI_NATIVE_WORKSPACE_PATH, token };
}

export function authenticateComfyUINativeRequest(req: Request, res: ExpressResponse, next: NextFunction): void {
  try {
    comfyTarget();
    const session = sessionForRequest(req);
    if (!session) {
      res.status(401).json({ error: 'comfyui_native_session_required' });
      return;
    }
    const nativeReq = req as ComfyUINativeRequest;
    nativeReq.comfyUser = session.comfyUserId;
    nativeReq.apiKeyId = session.apiKeyId;
    nativeReq.nativeToken = cookieValue(req.headers.cookie)!;
    setSessionCookie(res, cookieValue(req.headers.cookie)!, req);
    next();
  } catch (error) {
    const nativeError = error instanceof ComfyUINativeError
      ? error
      : new ComfyUINativeError(503, 'comfyui_not_configured', 'ComfyUI is not configured');
    res.status(nativeError.statusCode).json({ error: nativeError.code, message: nativeError.message });
  }
}

/** Keep ComfyUI account creation and selection behind the Hub binding. */
async function readNativeJson(req: Request): Promise<unknown> {
  const bytes = await readNativeBytes(req, ComfyUI_NATIVE_MAX_JSON_BYTES, 'comfyui_prompt_too_large', 'Native ComfyUI request exceeds the 2 MB limit');
  try {
    return bytes.length > 0 ? JSON.parse(bytes.toString('utf8')) : {};
  } catch {
    throw new ComfyUINativeError(400, 'invalid_request', 'Native ComfyUI request must contain valid JSON');
  }
}

async function readNativeBytes(req: Request, limit: number, code: string, message: string): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(declared) && declared > limit) throw new ComfyUINativeError(413, code, message);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw new ComfyUINativeError(413, code, message);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function proxyNamespacedUpload(req: ComfyUINativeRequest, res: ExpressResponse): Promise<void> {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('multipart/form-data;')) {
    throw new ComfyUINativeError(400, 'comfyui_invalid_upload', 'Native ComfyUI uploads must use multipart form data');
  }
  let response: globalThis.Response;
  try {
    response = await nativeUpload(req, req.apiKeyId!, req.comfyUser);
  } catch (error) {
    if (error instanceof InputError) throw new ComfyUINativeError(
      error.code === 'upload_too_large' ? 413 : error.code === 'upload_limit_unknown' ? 503 : 400,
      error.code, error.message,
    );
    throw new ComfyUINativeError(502, 'comfyui_upstream_unreachable', 'ComfyUI upload failed');
  }
  const responseBody = await readUpstreamFetchBody(response, ComfyUI_NATIVE_MAX_JSON_BYTES);
  const responseType = response.headers.get('content-type');
  if (responseType) res.setHeader('Content-Type', responseType);
  res.setHeader('Cache-Control', 'no-store');
  res.status(response.status).send(responseBody);
}

async function serveFilteredObjectInfo(req: ComfyUINativeRequest, res: ExpressResponse): Promise<void> {
  const target = comfyTarget();
  let response: globalThis.Response;
  try {
    response = await fetchWithUpstreamTimeout(`${target.baseUrl}${req.path}`, {
      headers: {
        ...target.headers,
        ...(req.comfyUser ? { 'comfy-user': req.comfyUser } : {}),
      },
    }, ComfyUI_NATIVE_OBJECT_INFO_TIMEOUT_MS);
  } catch (error) {
    throw new ComfyUINativeError(502, 'comfyui_upstream_unreachable', `ComfyUI object metadata failed (${truncate(error)})`);
  }
  const body = await readUpstreamFetchBody(response, ComfyUI_NATIVE_MAX_OBJECT_INFO_BYTES);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new ComfyUINativeError(502, 'comfyui_invalid_response', 'ComfyUI returned invalid object metadata');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(response.status).json(filterImageUploadOptions(parsed, inputNamespaceFor(req.apiKeyId!)));
}

export async function comfyuiNativeWorkspaceBoundary(req: Request, res: ExpressResponse, next: NextFunction): Promise<void> {
  const nativeReq = req as ComfyUINativeRequest;
  const ownerId = nativeReq.apiKeyId;
  if (!ownerId) {
    res.status(401).json({ error: 'comfyui_native_session_required' });
    return;
  }
  if (req.path === '/user-select' || req.path.startsWith('/user-select/')) {
    res.redirect('/comfyui/');
    return;
  }
  if (req.path === ComfyUI_NATIVE_BOOTSTRAP_PATH && req.method === 'GET') {
    const id = nativeReq.comfyUser!;
    const name = userNameFor(ownerId);
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/javascript').send(
      `try{localStorage.setItem("Comfy.userId",${javascriptString(id)});localStorage.setItem("Comfy.userName",${javascriptString(name)})}catch{}`,
    );
    return;
  }
  if (req.path === '/' && req.method === 'GET') {
    try {
      await serveNativeIndex(nativeReq, res);
    } catch (error) {
      const known = error instanceof ComfyUINativeError;
      res.status(known ? error.statusCode : 500).json({
        error: known ? error.code : 'comfyui_native_error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (req.path === '/users') {
    if (req.method !== 'GET') {
      res.status(403).json({ error: 'comfyui_user_management_forbidden' });
      return;
    }
    const id = nativeReq.comfyUser;
    if (!id) {
      res.status(401).json({ error: 'comfyui_native_session_required' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ storage: 'server', users: { [id]: userNameFor(ownerId) } });
    return;
  }
  try {
    if (req.path === '/upload/image' && req.method === 'POST') {
      await proxyNamespacedUpload(nativeReq, res);
      return;
    }
    if (req.path.startsWith('/upload/') && req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(403).json({ error: 'comfyui_upload_operation_not_modeled' });
      return;
    }
    if ((req.path === '/object_info' || req.path.startsWith('/object_info/')) && req.method === 'GET') {
      await serveFilteredObjectInfo(nativeReq, res);
      return;
    }
    if (req.path === '/prompt' && req.method === 'POST') {
      const input = await readNativeJson(req);
      if (hasForeignInputReference(input, inputNamespaceFor(ownerId))) {
        throw new ComfyUINativeError(403, 'comfyui_input_not_owned', 'ComfyUI workflow references another workspace input');
      }
      const session = nativeReq.nativeToken ? nativeSessions.get(nativeReq.nativeToken) : undefined;
      const browserClientId = isRecord(input) && typeof input.client_id === 'string' ? input.client_id : 'default';
      let upstreamClientId = session?.clientIds.get(browserClientId);
      if (session && !upstreamClientId) {
        upstreamClientId = crypto.createHash('sha256')
          .update(`${nativeReq.nativeToken}:${browserClientId}`)
          .digest('hex');
        session.clientIds.set(browserClientId, upstreamClientId);
      }
      const payload = isRecord(input) ? { ...input, client_id: upstreamClientId ?? browserClientId } : input;
      const job = await submitComfyUIJob(ownerId, payload, 'native');
      res.json({ prompt_id: job.prompt_id ?? job.job_id });
      return;
    }
    if (req.path === '/queue' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.json(getComfyUINativeQueue(ownerId));
      return;
    }
    if (req.path === '/queue' && req.method === 'POST') {
      const body = await readNativeJson(req);
      const ids = isRecord(body) && Array.isArray(body.delete)
        ? body.delete.filter((value): value is string => typeof value === 'string')
        : [];
      if (ids.length === 0) {
        res.status(403).json({ error: 'comfyui_global_queue_action_forbidden' });
        return;
      }
      for (const idToCancel of ids) await cancelComfyUIJob(ownerId, idToCancel);
      res.json({});
      return;
    }
    if (req.path === '/interrupt' && req.method === 'POST') {
      const running = getComfyUINativeQueue(ownerId).queue_running[0];
      const visibleId = Array.isArray(running) && typeof running[1] === 'string' ? running[1] : '';
      if (!visibleId || !await cancelComfyUIJob(ownerId, visibleId)) {
        res.status(404).json({ error: 'comfyui_owned_job_not_found' });
        return;
      }
      res.json({});
      return;
    }
    if (req.path === '/history' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await getComfyUINativeHistory(ownerId));
      return;
    }
    if (req.path.startsWith('/history/') && req.method === 'GET') {
      const visibleId = decodeURIComponent(req.path.slice('/history/'.length));
      res.setHeader('Cache-Control', 'no-store');
      res.json(await getComfyUINativeHistory(ownerId, visibleId));
      return;
    }
    if ((req.path === '/history' && req.method !== 'GET') || req.path === '/free') {
      res.status(403).json({ error: 'comfyui_global_runtime_action_forbidden' });
      return;
    }
    if (isManagerPath(req.path)) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (isSafeManagerRead(req.path)) {
          next();
          return;
        }
        res.status(403).json({ error: 'comfyui_manager_operation_not_modeled' });
        return;
      }
      const capability = getDb().prepare(`
        SELECT enabled FROM api_key_capabilities
        WHERE api_key_id = ? AND capability = 'comfyui.plugins.manage'
      `).get(ownerId) as { enabled?: number } | undefined;
      if (!capability?.enabled) {
        res.status(403).json({ error: 'comfyui_plugin_management_forbidden' });
        return;
      }
      if (isComfyUIMaintenanceLocked()) {
        res.status(423).json({ error: 'comfyui_plugin_maintenance_locked' });
        return;
      }
      if (req.path === '/v2/manager/queue/task' && req.method === 'POST') {
        const action = managerPluginAction(await readNativeJson(req));
        const actorType = ownerId === TRUSTED_LAN_API_KEY_ID ? 'trusted-lan' : 'api-key';
        res.json(await applyComfyUIPluginAction(actorType, ownerId, action));
        return;
      }
      if (req.path === '/v2/manager/queue/start' && req.method === 'POST') {
        // The modeled Ops action above completes synchronously, so Manager's
        // follow-up "start queue" call is an intentional no-op.
        res.status(200).end();
        return;
      }
      if (/comfyui|core|model|terminal|shell|pip|git|snapshot|policy|channel|reboot|update_all|queue\/reset/i.test(req.path)) {
        res.status(403).json({ error: 'comfyui_admin_only_plugin_operation' });
        return;
      }
      res.status(403).json({ error: 'comfyui_manager_operation_not_modeled' });
      return;
    }
    if (req.path === '/view' && req.method === 'GET') {
      const filename = typeof req.query.filename === 'string' ? req.query.filename : '';
      const subfolder = typeof req.query.subfolder === 'string' ? req.query.subfolder : '';
      const type = typeof req.query.type === 'string' ? req.query.type : '';
      const ownedInput = type === 'input' && subfolder === inputNamespaceFor(ownerId);
      if (!filename || (!ownedInput && !canAccessComfyUIOutput(ownerId, filename, subfolder, type))) {
        res.status(404).json({ error: 'comfyui_output_not_found' });
        return;
      }
    }
  } catch (error) {
    const known = error instanceof ComfyUINativeError || error instanceof ComfyUIJobError;
    const status = known ? error.statusCode : 500;
    const code = known ? error.code : 'comfyui_native_error';
    res.status(status).json({ error: code, message: error instanceof Error ? error.message : String(error) });
    return;
  }
  next();
}

function prepareProxyHeaders(proxyReq: { removeHeader(name: string): void; setHeader(name: string, value: string): void }, req: IncomingMessage): void {
  const nativeReq = req as ComfyUINativeUpgradeRequest;
  proxyReq.removeHeader('authorization');
  proxyReq.removeHeader('x-api-key');
  proxyReq.removeHeader('cookie');
  proxyReq.removeHeader('comfy-user');
  if (nativeReq.comfyUser) proxyReq.setHeader('comfy-user', nativeReq.comfyUser);
  const target = resolveComfyUITarget();
  if (target?.headers.Authorization) proxyReq.setHeader('authorization', target.headers.Authorization);
}

function rewriteNativePath(path: string): string {
  if (path === '/comfyui') return '/';
  if (path.startsWith('/comfyui/')) return path.slice('/comfyui'.length) || '/';
  return path || '/';
}

const comfyuiNativeProxy: RequestHandler = createProxyMiddleware({
  target: 'http://127.0.0.1:9',
  changeOrigin: true,
  // WebSocket upgrades are attached explicitly by createRuntimeServer after
  // the same native session check. Leaving this false prevents the library's
  // automatic upgrade listener from bypassing that auth middleware.
  ws: false,
  router: () => resolveComfyUITarget()?.baseUrl || 'http://127.0.0.1:9',
  pathRewrite: (path) => rewriteNativePath(path),
  on: {
    proxyReq: (proxyReq, req) => prepareProxyHeaders(proxyReq, req),
    proxyReqWs: (proxyReq, req) => prepareProxyHeaders(proxyReq, req),
    error: (error, _req, res) => {
      if (res && 'headersSent' in res && !res.headersSent) {
        (res as ServerResponse).writeHead(502, { 'Content-Type': 'application/json' });
        (res as ServerResponse).end(JSON.stringify({
          error: 'comfyui_upstream_error',
          message: `ComfyUI upstream unavailable (${typeof (error as any).code === 'string' ? (error as any).code : 'connection error'})`,
        }));
      }
    },
  },
});

export const comfyuiNativeProxyMiddleware = comfyuiNativeProxy;

export function upgradeComfyUINativeWebSocket(req: IncomingMessage, socket: Socket, head: Buffer): boolean {
  if (!(req.url === '/comfyui' || req.url?.startsWith('/comfyui/'))) return false;
  const session = sessionForRequest(req);
  if (!session || !resolveComfyUITarget()) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  try {
    const url = new URL(req.url ?? '/comfyui/ws', 'http://hub.local');
    const browserClientId = url.searchParams.get('clientId') ?? url.searchParams.get('client_id') ?? 'default';
    let upstreamClientId = session.clientIds.get(browserClientId);
    if (!upstreamClientId) {
      upstreamClientId = crypto.createHash('sha256').update(`${cookieValue(req.headers.cookie)}:${browserClientId}`).digest('hex');
      session.clientIds.set(browserClientId, upstreamClientId);
    }
    if (url.searchParams.has('client_id')) url.searchParams.set('client_id', upstreamClientId);
    else url.searchParams.set('clientId', upstreamClientId);
    req.url = `${url.pathname}${url.search}`;
  } catch {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return true;
  }
  (req as ComfyUINativeUpgradeRequest).comfyUser = session.comfyUserId;
  const unsubscribe = onApiKeyChange(session.apiKeyId, () => {
    if (!sessionForRequest(req)) socket.destroy();
  });
  socket.once('close', unsubscribe);
  const untrack = trackUpgradedSocket(socket, upgraded => upgraded.destroy());
  socket.once('close', untrack);
  comfyuiNativeProxy.upgrade(req, socket, head);
  return true;
}

export function clearComfyUINativeSessionsForTests(): void {
  nativeSessions.clear();
  userProvisioning.clear();
}
