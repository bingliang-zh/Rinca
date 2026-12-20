import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode(payload)}.`;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-openai-codex-auth-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
});

afterEach(() => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.OPENAI_CODEX_AUTH_FILE;
  vi.unstubAllGlobals();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('OpenAI Codex ChatGPT subscription auth', () => {
  it('runs device login, exchanges the authorization code, and stores private refresh state', async () => {
    const accessToken = jwt({ chatgpt_account_id: 'acct_plus' });
    const idToken = jwt({
      chatgpt_account_id: 'acct_plus',
      email: 'plus@example.test',
    });
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/api/accounts/deviceauth/usercode')) {
        return jsonResponse({ device_auth_id: 'device-1', user_code: 'ABCD-EFGH', interval: '0' });
      }
      if (url.endsWith('/api/accounts/deviceauth/token')) {
        return jsonResponse({ authorization_code: 'auth-code-1', code_verifier: 'verifier-1' });
      }
      if (url.endsWith('/oauth/token')) {
        return jsonResponse({
          access_token: accessToken,
          refresh_token: 'refresh-1',
          id_token: idToken,
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const auth = await import('../src/openaiCodexAuth');
    const started = await auth.startOpenAiCodexDeviceLogin();
    expect(started).toMatchObject({
      status: 'pending',
      verificationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-EFGH',
    });

    await vi.waitFor(async () => {
      await expect(auth.getOpenAiCodexLoginStatus()).resolves.toMatchObject({
        configured: true,
        status: 'connected',
        accountId: 'acct_plus',
      });
    });

    const credential = await auth.getOpenAiCodexCredential();
    expect(credential).toEqual({ accessToken, accountId: 'acct_plus' });
    const stored = JSON.parse(readFileSync(join(dataDir, 'openai-codex-auth.json'), 'utf8'));
    expect(stored).toMatchObject({ refreshToken: 'refresh-1', accountId: 'acct_plus' });
    expect(stored).not.toHaveProperty('email');
    expect(calls.map((call) => call.url)).toEqual([
      'https://auth.openai.com/api/accounts/deviceauth/usercode',
      'https://auth.openai.com/api/accounts/deviceauth/token',
      'https://auth.openai.com/oauth/token',
    ]);
    expect(String(calls[2].init?.body)).toContain('code=auth-code-1');
    expect(String(calls[2].init?.body)).toContain('redirect_uri=https%3A%2F%2Fauth.openai.com%2Fdeviceauth%2Fcallback');
  });

  it('refreshes a soon-to-expire token once and sends the account header', async () => {
    const auth = await import('../src/openaiCodexAuth');
    const accessToken = jwt({ chatgpt_account_id: 'acct_refresh' });
    const idToken = jwt({ chatgpt_account_id: 'acct_refresh' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/oauth/token')) {
        return jsonResponse({ access_token: accessToken, refresh_token: 'refresh-2', id_token: idToken, expires_in: 3600 });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
    await auth.saveOpenAiCodexAuthForTests({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      accountId: 'acct_refresh',
      expiresAt: Date.now() + 1000,
    });

    const headers = await auth.getOpenAiCodexRequestHeaders();
    expect(headers).toMatchObject({
      Authorization: `Bearer ${accessToken}`,
      'ChatGPT-Account-Id': 'acct_refresh',
    });
  });

  it('reports refresh failures as an admin reconnect state', async () => {
    const auth = await import('../src/openaiCodexAuth');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 401)));
    await auth.saveOpenAiCodexAuthForTests({
      accessToken: 'expired-access',
      refreshToken: 'expired-refresh',
      accountId: 'acct_expired',
      expiresAt: Date.now() - 1,
    });

    await expect(auth.getOpenAiCodexCredential()).rejects.toThrow('token refresh failed');
    await expect(auth.getOpenAiCodexLoginStatus()).resolves.toMatchObject({
      configured: true,
      status: 'error',
      accountId: 'acct_expired',
    });
  });

  it('cancels a pending device login without removing an existing subscription', async () => {
    const auth = await import('../src/openaiCodexAuth');
    await auth.saveOpenAiCodexAuthForTests({ accessToken: 'existing-access', refreshToken: 'existing-refresh', expiresAt: Date.now() + 3_600_000 });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/api/accounts/deviceauth/usercode')) return jsonResponse({ device_auth_id: 'device-pending', user_code: 'PENDING', interval: 0 });
      return jsonResponse({}, 403);
    }));

    await expect(auth.startOpenAiCodexDeviceLogin()).resolves.toMatchObject({ status: 'pending' });
    auth.cancelOpenAiCodexDeviceLogin();
    await expect(auth.getOpenAiCodexLoginStatus()).resolves.toMatchObject({ configured: true, status: 'connected' });
  });
});
