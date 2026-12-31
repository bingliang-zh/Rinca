import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let dataDir: string;
let server: Server | null = null;
let baseUrl = '';
const realFetch = globalThis.fetch.bind(globalThis);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}

async function startApp(): Promise<void> {
  const { createApp } = await import('../src/server');
  server = createServer(createApp());
  baseUrl = await listen(server);
}

function writeCredentials(): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    githubToken: '',
    copilotPlan: '',
    setupAt: new Date().toISOString(),
    adminUsername: 'admin',
    adminPasswordHash: hashPassword('pw'),
    sessionEpoch: 1,
  }));
}

function cookieFrom(res: Response): string {
  return res.headers.get('set-cookie')?.split(';')[0] ?? '';
}

async function scrapeLogin(cookie?: string): Promise<{ cookie: string; csrf: string }> {
  const page = await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual', ...(cookie ? { headers: { cookie } } : {}) });
  const updatedCookie = cookieFrom(page) || cookie || '';
  const html = await page.text();
  const csrf = html.match(/name="csrfToken" value="([^"]+)"/)?.[1] ?? '';
  if (!csrf) throw new Error('missing csrf token');
  return { cookie: updatedCookie, csrf };
}

async function postLogin(username: string, password: string, csrf: string, cookie: string): Promise<Response> {
  return realFetch(`${baseUrl}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      cookie,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ username, password, csrfToken: csrf }),
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-login-ui-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  writeCredentials();
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  try {
    const db = await import('../src/db');
    db.closeDbForTests();
  } catch {
    // ignore cleanup import failures
  }
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('admin login failure feedback', () => {
  it('rejects Admin login gracefully for a provider-only credentials file', async () => {
    writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({ githubToken: 'test-token', copilotPlan: 'pro' }));
    await startApp();
    const { cookie, csrf } = await scrapeLogin();
    const result = await postLogin('admin', '', csrf, cookie);
    expect(result.status).toBe(302);
    expect(result.headers.get('location')).toBe('/admin/login?error=credentials');
  });
  it('renders the bare login form without an error banner', async () => {
    await startApp();
    const res = await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('name="csrfToken"');
    expect(html).not.toContain('Incorrect username or password');
    expect(html).toContain('id="admin-secret-input"');
    expect(html).toContain('src="/app/secret-input/field.js"');
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;utf8,');
    expect(html).toContain('viewBox%3D%220%200%2032%2032%22'); // svg is percent-encoded in the data URI
  });

  it('shows the credentials banner for ?error=credentials and ignores unknown values', async () => {
    await startApp();
    const errored = await realFetch(`${baseUrl}/admin/login?error=credentials`, { redirect: 'manual' });
    expect(errored.status).toBe(200);
    expect(await errored.text()).toContain('Incorrect username or password');

    const bogus = await realFetch(`${baseUrl}/admin/login?error=bogus`, { redirect: 'manual' });
    expect(bogus.status).toBe(200);
    expect(await bogus.text()).not.toContain('Incorrect username or password');

    // The error page keeps the favicon link so the tab icon never regresses.
    expect(await (await realFetch(`${baseUrl}/admin/login?error=credentials`, { redirect: 'manual' })).text())
      .toContain('<link rel="icon" type="image/svg+xml"');
  });

  it('redirects failed logins to ?error=credentials and the page shows the banner', async () => {
    await startApp();
    const { cookie, csrf } = await scrapeLogin();

    const failed = await postLogin('admin', 'wrong-password', csrf, cookie);
    expect(failed.status).toBe(302);
    expect(failed.headers.get('location')).toBe('/admin/login?error=credentials');

    const landed = await realFetch(`${baseUrl}/admin/login?error=credentials`, {
      redirect: 'manual',
      headers: { cookie },
    });
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain('Incorrect username or password');

    // A correct password still logs in (error param never changes auth logic).
    const ok = await postLogin('admin', 'pw', csrf, cookie);
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toBe('/admin');
  });

  it('disables the submit button on submit to prevent double posting', async () => {
    await startApp();
    const html = await (await realFetch(`${baseUrl}/admin/login`, { redirect: 'manual' })).text();
    expect(html).toContain("addEventListener('submit'");
    expect(html).toContain('b.disabled=true');
  });

  it('renders the rate-limit banner on the login form (429) after exhausting the limit', async () => {
    await startApp();
    const { cookie, csrf } = await scrapeLogin();

    // 5 failed attempts exhaust the 5/15min limiter for this IP.
    for (let i = 0; i < 5; i += 1) {
      const res = await postLogin('admin', 'wrong', csrf, cookie);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/admin/login?error=credentials');
    }

    // The 6th attempt is blocked even with the correct password, and the
    // block is rendered as the login form + banner, not a plain-text body.
    const blocked = await postLogin('admin', 'pw', csrf, cookie);
    expect(blocked.status).toBe(429);
    const blockedHtml = await blocked.text();
    expect(blockedHtml).toContain('Too many login attempts');
    expect(blockedHtml).toContain('name="csrfToken"');
    expect(blockedHtml).toContain('id="admin-secret-input"');
  });
});
