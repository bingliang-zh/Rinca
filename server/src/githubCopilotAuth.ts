import * as fs from 'fs';
import * as path from 'path';
import { clearCopilotModelCatalogCache } from './copilotModels';
import { clearCopilotTokenCache } from './token';
import { fetchWithUpstreamTimeout } from './upstream';
import { oauthUserAgent, parseOAuthJsonResponse, writeSecureJsonFile } from './oauthHelpers';
import { isTrustedLanMode } from './trustedLanMode';

export const GITHUB_COPILOT_OAUTH_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
export const GITHUB_COPILOT_DEVICE_URL = 'https://github.com/login/device';

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';
const DEVICE_TIMEOUT_MS = 15 * 60_000;
const SLOW_DOWN_MS = 5_000;

interface StoredCredentials {
  githubToken?: string;
  copilotPlan?: string;
  [key: string]: unknown;
}

interface PendingLogin {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
  expiresAt: number;
}

type LoginState = 'pending' | 'connected' | 'error';

export interface GitHubCopilotLoginStatus {
  configured: boolean;
  status: 'disconnected' | LoginState;
  verificationUrl?: string;
  userCode?: string;
  expiresAt?: number;
  copilotPlan?: string;
  error?: string;
}

let pendingLogin: PendingLogin | null = null;
let lastLoginState: { status: LoginState; error?: string } | null = null;

function dataDir(): string {
  return process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
}

function credentialsPath(): string {
  return path.join(dataDir(), 'credentials.json');
}

function readCredentials(forWrite = false): StoredCredentials | null {
  try {
    const stored = JSON.parse(fs.readFileSync(credentialsPath(), 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid credentials');
    return stored as StoredCredentials;
  } catch (error) {
    if (forWrite && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Could not read the existing credentials file. It was not changed.');
    }
    return null;
  }
}

function writeCredentials(credentials: StoredCredentials): void {
  writeSecureJsonFile(credentialsPath(), credentials);
}

function hasSavedToken(credentials = readCredentials()): boolean {
  return typeof credentials?.githubToken === 'string' && credentials.githubToken.trim().length > 0;
}

async function requestDeviceCode(): Promise<PendingLogin> {
  const response = await fetchWithUpstreamTimeout(DEVICE_CODE_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': oauthUserAgent(),
    },
    body: new URLSearchParams({
      client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
      scope: 'read:user',
    }).toString(),
  });
  const body = await parseOAuthJsonResponse(response);
  if (!response.ok) throw new Error(`GitHub Copilot device login could not start (${response.status})`);
  if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string') {
    throw new Error('GitHub Copilot device login response was incomplete');
  }
  const expiresIn = Math.max(60, Number(body.expires_in) || 900);
  const intervalSeconds = Math.max(1, Number(body.interval) || 5);
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl: typeof body.verification_uri === 'string' ? body.verification_uri : GITHUB_COPILOT_DEVICE_URL,
    intervalMs: intervalSeconds * 1000,
    expiresAt: Date.now() + Math.min(expiresIn * 1000, DEVICE_TIMEOUT_MS),
  };
}

async function fetchCopilotPlan(accessToken: string): Promise<string> {
  const response = await fetchWithUpstreamTimeout(COPILOT_USER_URL, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': oauthUserAgent(),
    },
  });
  const body = await parseOAuthJsonResponse(response);
  if (!response.ok) throw new Error(`GitHub Copilot plan lookup failed (${response.status})`);
  const plan = body?.copilot_plan?.plan ?? body?.plan;
  return typeof plan === 'string' && plan.trim() ? plan : 'unknown';
}

async function completeDeviceLogin(pending: PendingLogin): Promise<void> {
  try {
    let intervalMs = pending.intervalMs;
    while (Date.now() < pending.expiresAt) {
      if (pendingLogin !== pending) return;
      const response = await fetchWithUpstreamTimeout(ACCESS_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': oauthUserAgent(),
        },
        body: new URLSearchParams({
          client_id: GITHUB_COPILOT_OAUTH_CLIENT_ID,
          device_code: pending.deviceCode,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }).toString(),
      });
      const body = await parseOAuthJsonResponse(response);
      if (typeof body.access_token === 'string' && body.access_token.trim()) {
        const copilotPlan = await fetchCopilotPlan(body.access_token);
        if (pendingLogin !== pending) return;
        const credentials = readCredentials(true);
        if (!credentials && !isTrustedLanMode()) {
          throw new Error('Admin credentials are not initialized. Run the initial setup first.');
        }
        writeCredentials({ ...credentials, githubToken: body.access_token, copilotPlan });
        clearCopilotTokenCache();
        clearCopilotModelCatalogCache();
        lastLoginState = { status: 'connected' };
        return;
      }

      const error = typeof body.error === 'string' ? body.error : null;
      if (error === 'authorization_pending') {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        continue;
      }
      if (error === 'slow_down') {
        intervalMs += SLOW_DOWN_MS;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        continue;
      }
      if (error === 'expired_token') throw new Error('GitHub Copilot device authorization expired');
      if (error === 'access_denied') throw new Error('GitHub Copilot authorization was denied');
      throw new Error(`GitHub Copilot device authorization failed${error ? ` (${error})` : ''}`);
    }
    throw new Error('GitHub Copilot device authorization timed out');
  } catch (err) {
    if (pendingLogin === pending) {
      lastLoginState = { status: 'error', error: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    if (pendingLogin === pending) pendingLogin = null;
  }
}

export function hasGitHubCopilotCredentials(): boolean {
  return hasSavedToken();
}

export async function startGitHubCopilotDeviceLogin(): Promise<GitHubCopilotLoginStatus> {
  if (pendingLogin) return getGitHubCopilotLoginStatus();
  const pending = await requestDeviceCode();
  pendingLogin = pending;
  lastLoginState = { status: 'pending' };
  void completeDeviceLogin(pending);
  return getGitHubCopilotLoginStatus();
}

export async function getGitHubCopilotLoginStatus(): Promise<GitHubCopilotLoginStatus> {
  const credentials = readCredentials();
  const configured = hasSavedToken(credentials);
  if (pendingLogin) {
    return {
      configured,
      status: 'pending',
      verificationUrl: pendingLogin.verificationUrl,
      userCode: pendingLogin.userCode,
      expiresAt: pendingLogin.expiresAt,
      copilotPlan: credentials?.copilotPlan,
    };
  }
  if (lastLoginState?.status === 'error') {
    return { configured, status: 'error', copilotPlan: credentials?.copilotPlan, error: lastLoginState.error };
  }
  if (configured) return { configured: true, status: 'connected', copilotPlan: credentials?.copilotPlan };
  return { configured: false, status: 'disconnected' };
}

export function clearGitHubCopilotAuth(): void {
  pendingLogin = null;
  lastLoginState = null;
  const credentials = readCredentials();
  if (credentials) {
    writeCredentials({ ...credentials, githubToken: '', copilotPlan: '' });
  }
  clearCopilotTokenCache();
  clearCopilotModelCatalogCache();
}

/** Cancel only an in-flight device login, preserving an existing subscription. */
export function cancelGitHubCopilotDeviceLogin(): void {
  pendingLogin = null;
  if (lastLoginState?.status === 'pending') lastLoginState = null;
}
