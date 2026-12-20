import * as fs from 'fs';
import * as path from 'path';
import { awaitWithAbort, fetchWithUpstreamTimeout } from './upstream';
import { oauthUserAgent, parseOAuthJsonResponse, writeSecureJsonFile } from './oauthHelpers';

export const OPENAI_CODEX_ISSUER = 'https://auth.openai.com';
export const OPENAI_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
export const OPENAI_CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

const DEVICE_USERCODE_URL = `${OPENAI_CODEX_ISSUER}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${OPENAI_CODEX_ISSUER}/api/accounts/deviceauth/token`;
const TOKEN_URL = `${OPENAI_CODEX_ISSUER}/oauth/token`;
const DEVICE_VERIFICATION_URL = `${OPENAI_CODEX_ISSUER}/codex/device`;
const DEVICE_REDIRECT_URI = `${OPENAI_CODEX_ISSUER}/deviceauth/callback`;
const REFRESH_SKEW_MS = 120_000;
const DEVICE_TIMEOUT_MS = 15 * 60_000;
const POLL_SAFETY_MS = 3_000;

interface StoredAuth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId?: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

type LoginState = 'pending' | 'connected' | 'error';

interface PendingLogin {
  deviceAuthId: string;
  userCode: string;
  intervalMs: number;
  expiresAt: number;
}

export interface OpenAiCodexLoginStatus {
  configured: boolean;
  status: 'disconnected' | LoginState;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  accountId?: string;
  error?: string;
}

let pendingLogin: PendingLogin | null = null;
let lastLoginState: { status: LoginState; error?: string } | null = null;
let refreshPromise: Promise<StoredAuth> | null = null;

function dataDir(): string {
  return process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
}

function authPath(): string {
  return path.join(dataDir(), 'openai-codex-auth.json');
}

function readAuth(): StoredAuth | null {
  try {
    const raw = JSON.parse(fs.readFileSync(authPath(), 'utf8')) as Partial<StoredAuth>;
    if (
      typeof raw.accessToken !== 'string' ||
      typeof raw.refreshToken !== 'string' ||
      typeof raw.expiresAt !== 'number'
    ) return null;
    return {
      accessToken: raw.accessToken,
      refreshToken: raw.refreshToken,
      expiresAt: raw.expiresAt,
      accountId: typeof raw.accountId === 'string' ? raw.accountId : undefined,
    };
  } catch {
    return null;
  }
}

function writeAuth(auth: StoredAuth): void {
  writeSecureJsonFile(authPath(), auth);
}

function claimPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function accountIdFromToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const claims = claimPayload(token);
  if (!claims) return undefined;
  const nested = claims['https://api.openai.com/auth'];
  if (typeof claims.chatgpt_account_id === 'string') return claims.chatgpt_account_id;
  if (nested && typeof nested === 'object' && typeof (nested as any).chatgpt_account_id === 'string') {
    return (nested as any).chatgpt_account_id;
  }
  const organizations = claims.organizations;
  if (Array.isArray(organizations) && typeof organizations[0]?.id === 'string') return organizations[0].id;
  return undefined;
}

function accountIdFromTokens(tokens: TokenResponse, fallback?: string): string | undefined {
  return accountIdFromToken(tokens.id_token) || accountIdFromToken(tokens.access_token) || fallback;
}

async function exchangeAuthorizationCode(code: string, verifier: string): Promise<TokenResponse> {
  const response = await fetchWithUpstreamTimeout(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: DEVICE_REDIRECT_URI,
      client_id: OPENAI_CODEX_CLIENT_ID,
      code_verifier: verifier,
    }).toString(),
  });
  const body = await parseOAuthJsonResponse(response);
  if (!response.ok) throw new Error(`OpenAI Codex token exchange failed (${response.status})`);
  return body as TokenResponse;
}

async function refreshAuth(auth: StoredAuth): Promise<StoredAuth> {
  const response = await fetchWithUpstreamTimeout(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
      client_id: OPENAI_CODEX_CLIENT_ID,
    }).toString(),
  });
  const body = await parseOAuthJsonResponse(response) as TokenResponse;
  if (!response.ok || typeof body.access_token !== 'string') {
    throw new Error(`OpenAI Codex token refresh failed (${response.status})`);
  }
  const next: StoredAuth = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token || auth.refreshToken,
    expiresAt: Date.now() + Math.max(60, body.expires_in || 3600) * 1000,
    accountId: accountIdFromTokens(body, auth.accountId),
  };
  writeAuth(next);
  return next;
}

async function completeDeviceLogin(pending: PendingLogin): Promise<void> {
  try {
    let deviceResult: { authorization_code?: string; code_verifier?: string } | null = null;
    while (Date.now() < pending.expiresAt) {
      if (pendingLogin !== pending) return;
      const response = await fetchWithUpstreamTimeout(DEVICE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': oauthUserAgent() },
        body: JSON.stringify({ device_auth_id: pending.deviceAuthId, user_code: pending.userCode }),
      });
      if (response.ok) {
        deviceResult = await parseOAuthJsonResponse(response);
        break;
      }
      if (response.status !== 403 && response.status !== 404) {
        throw new Error(`OpenAI Codex device authorization failed (${response.status})`);
      }
      await new Promise((resolve) => setTimeout(resolve, pending.intervalMs + POLL_SAFETY_MS));
    }
    if (!deviceResult?.authorization_code || !deviceResult.code_verifier) {
      throw new Error('OpenAI Codex device authorization timed out');
    }
    const tokens = await exchangeAuthorizationCode(deviceResult.authorization_code, deviceResult.code_verifier);
    if (pendingLogin !== pending) return;
    if (!tokens.access_token || !tokens.refresh_token) throw new Error('OpenAI Codex token response was incomplete');
    writeAuth({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + Math.max(60, tokens.expires_in || 3600) * 1000,
      accountId: accountIdFromTokens(tokens),
    });
    lastLoginState = { status: 'connected' };
  } catch (err) {
    if (pendingLogin === pending) {
      lastLoginState = { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    if (pendingLogin === pending) pendingLogin = null;
  }
}

export function hasOpenAiCodexCredentials(): boolean {
  return !!readAuth();
}

export async function startOpenAiCodexDeviceLogin(): Promise<OpenAiCodexLoginStatus> {
  if (pendingLogin) return getOpenAiCodexLoginStatus();
  const response = await fetchWithUpstreamTimeout(DEVICE_USERCODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': oauthUserAgent() },
    body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
  });
  const body = await parseOAuthJsonResponse(response);
  if (!response.ok) throw new Error(`OpenAI Codex device login could not start (${response.status})`);
  if (typeof body.device_auth_id !== 'string' || typeof body.user_code !== 'string') {
    throw new Error('OpenAI Codex device login response was incomplete');
  }
  const intervalSeconds = Math.max(1, Number.parseInt(String(body.interval ?? '5'), 10) || 5);
  pendingLogin = {
    deviceAuthId: body.device_auth_id,
    userCode: body.user_code,
    intervalMs: intervalSeconds * 1000,
    expiresAt: Date.now() + DEVICE_TIMEOUT_MS,
  };
  lastLoginState = { status: 'pending' };
  void completeDeviceLogin(pendingLogin);
  return getOpenAiCodexLoginStatus();
}

export async function getOpenAiCodexLoginStatus(): Promise<OpenAiCodexLoginStatus> {
  const stored = readAuth();
  if (pendingLogin) {
    return {
      configured: !!stored,
      status: 'pending',
      verificationUrl: DEVICE_VERIFICATION_URL,
      userCode: pendingLogin.userCode,
      expiresAt: pendingLogin.expiresAt,
      accountId: stored?.accountId,
    };
  }
  if (lastLoginState?.status === 'error') {
    return {
      configured: !!stored,
      status: 'error',
      accountId: stored?.accountId,
      error: lastLoginState.error,
    };
  }
  if (stored) return { configured: true, status: 'connected', accountId: stored.accountId };
  return { configured: false, status: 'disconnected' };
}

export async function getOpenAiCodexCredential(signal?: AbortSignal): Promise<{ accessToken: string; accountId?: string }> {
  signal?.throwIfAborted();
  const stored = readAuth();
  if (!stored) throw new Error('OpenAI Codex is not connected. Connect a ChatGPT subscription from the Admin dashboard.');
  if (stored.expiresAt > Date.now() + REFRESH_SKEW_MS) {
    return { accessToken: stored.accessToken, accountId: stored.accountId };
  }
  if (!refreshPromise) {
    refreshPromise = refreshAuth(stored).finally(() => { refreshPromise = null; });
  }
  try {
    const refreshed = await awaitWithAbort(refreshPromise, signal);
    return { accessToken: refreshed.accessToken, accountId: refreshed.accountId };
  } catch (err) {
    signal?.throwIfAborted();
    lastLoginState = { status: 'error', error: err instanceof Error ? err.message : String(err) };
    throw err;
  }
}

export async function getOpenAiCodexRequestHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
  const credential = await getOpenAiCodexCredential(signal);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.accessToken}`,
    Originator: 'ai-proxy-hub',
    'User-Agent': oauthUserAgent(),
  };
  if (credential.accountId) headers['ChatGPT-Account-Id'] = credential.accountId;
  return headers;
}

export function clearOpenAiCodexAuth(): void {
  try { fs.rmSync(authPath(), { force: true }); } catch { /* best effort */ }
  pendingLogin = null;
  lastLoginState = null;
}

/** Cancel only an in-flight device login, preserving an existing subscription. */
export function cancelOpenAiCodexDeviceLogin(): void {
  pendingLogin = null;
  if (lastLoginState?.status === 'pending') lastLoginState = null;
}

/** Test-only persistence hook; it does not expose credentials through an HTTP route. */
export async function saveOpenAiCodexAuthForTests(auth: StoredAuth): Promise<void> {
  writeAuth(auth);
}
