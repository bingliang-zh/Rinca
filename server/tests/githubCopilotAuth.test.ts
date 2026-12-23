import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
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

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-github-copilot-auth-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: '',
    copilotPlan: '',
    setupAt: '2026-01-01T00:00:00.000Z',
    adminUsername: 'admin',
    adminPasswordHash: 'hash-that-must-survive',
    sessionEpoch: 1,
  }));
  vi.resetModules();
});

afterEach(() => {
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('GitHub Copilot Admin device auth', () => {
  it.each(['existing Admin setup', 'fresh Trusted LAN'])('stores Copilot credentials with %s and hides the token from status', async (mode) => {
    const credentialsFile = join(dataDir, 'credentials.json');
    const fresh = mode === 'fresh Trusted LAN';
    vi.stubEnv('TRUSTED_LAN_MODE', fresh ? '1' : '0');
    if (fresh) rmSync(credentialsFile);
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let tokenPolls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === 'https://github.com/login/device/code') {
        return jsonResponse({
          device_code: 'device-1',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 0,
        });
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        tokenPolls += 1;
        return jsonResponse({ access_token: 'gho_copilot_test', token_type: 'bearer' });
      }
      if (url === 'https://api.github.com/copilot_internal/user') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer gho_copilot_test');
        return jsonResponse({ copilot_plan: { plan: 'pro' } });
      }
      throw new Error(`unexpected fetch ${url}`);
    }));

    const auth = await import('../src/githubCopilotAuth');
    await expect(auth.startGitHubCopilotDeviceLogin()).resolves.toMatchObject({
      configured: false,
      status: 'pending',
      verificationUrl: 'https://github.com/login/device',
      userCode: 'ABCD-EFGH',
    });

    await vi.waitFor(async () => {
      await expect(auth.getGitHubCopilotLoginStatus()).resolves.toMatchObject({
        configured: true,
        status: 'connected',
        copilotPlan: 'pro',
      });
    });

    expect(tokenPolls).toBe(1);
    const stored = JSON.parse(readFileSync(join(dataDir, 'credentials.json'), 'utf8'));
    const copilot = { githubToken: 'gho_copilot_test', copilotPlan: 'pro' };
    if (fresh) {
      expect(stored).toEqual(copilot);
      expect(statSync(credentialsFile).mode & 0o777).toBe(0o600);
      expect((await import('../src/token')).hasCopilotCredentials()).toBe(true);
    } else {
      expect(stored).toMatchObject({ ...copilot, adminUsername: 'admin', adminPasswordHash: 'hash-that-must-survive' });
    }
    const status = await auth.getGitHubCopilotLoginStatus();
    expect(status).not.toHaveProperty('githubToken');
    expect(String(calls[0].init?.body)).toContain('client_id=Iv1.b507a08c87ecfe98');
    expect(String(calls[0].init?.body)).toContain('scope=read%3Auser');
  });

  it('disconnects Copilot without deleting Admin credentials', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
      githubToken: 'gho_existing',
      copilotPlan: 'pro',
      setupAt: '2026-01-01T00:00:00.000Z',
      adminUsername: 'admin',
      adminPasswordHash: 'hash-that-must-survive',
      sessionEpoch: 7,
    }));

    const auth = await import('../src/githubCopilotAuth');
    expect(await auth.getGitHubCopilotLoginStatus()).toMatchObject({
      configured: true,
      status: 'connected',
      copilotPlan: 'pro',
    });

    auth.clearGitHubCopilotAuth();
    const stored = JSON.parse(readFileSync(join(dataDir, 'credentials.json'), 'utf8'));
    expect(stored).toMatchObject({
      githubToken: '',
      copilotPlan: '',
      adminUsername: 'admin',
      adminPasswordHash: 'hash-that-must-survive',
      sessionEpoch: 7,
    });
    await expect(auth.getGitHubCopilotLoginStatus()).resolves.toMatchObject({
      configured: false,
      status: 'disconnected',
    });
  });

  it('cancels a pending device login without removing an existing subscription', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
      githubToken: 'gho_existing',
      copilotPlan: 'pro',
      setupAt: '2026-01-01T00:00:00.000Z',
      adminUsername: 'admin',
      adminPasswordHash: 'hash-that-must-survive',
      sessionEpoch: 7,
    }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://github.com/login/device/code') return jsonResponse({ device_code: 'device-pending', user_code: 'PENDING', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 0 });
      return jsonResponse({ error: 'authorization_pending' });
    }));
    const auth = await import('../src/githubCopilotAuth');

    await expect(auth.startGitHubCopilotDeviceLogin()).resolves.toMatchObject({ configured: true, status: 'pending' });
    auth.cancelGitHubCopilotDeviceLogin();
    await expect(auth.getGitHubCopilotLoginStatus()).resolves.toMatchObject({ configured: true, status: 'connected', copilotPlan: 'pro' });
  });
});
