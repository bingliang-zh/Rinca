/**
 * Spec 63 "Network mode and transport binding": a Hub runs exactly one mode
 * derived from its configuration. auth-on (the default) requires a managed
 * Headscale and serves the device surface over the tailnet only; auth-off
 * (TRUSTED_LAN_MODE=1) runs zero tailnet and rejects leftover Headscale
 * settings. This suite locks the mode gate at three points: startup
 * validation, the redeem-time dial address publication, and the arrival-
 * network gate on the device surface (headers never count).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDbForTests } from '../src/db';
import { hashPassword } from '../src/security';

const HEADSCALE = {
  HUB_HEADSCALE_LOGIN_URL: 'https://headscale.example.test',
  HUB_HEADSCALE_TOKEN_FILE: 'unused',
  HUB_HEADSCALE_USER_ID: '7',
  HUB_HEADSCALE_TAG: 'tag:engine',
} as const;

function stubHeadscale(apiOrigin: string, tokenFile: string): void {
  vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', HEADSCALE.HUB_HEADSCALE_LOGIN_URL);
  vi.stubEnv('HUB_HEADSCALE_API_URL', apiOrigin);
  vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', tokenFile);
  vi.stubEnv('HUB_HEADSCALE_USER_ID', HEADSCALE.HUB_HEADSCALE_USER_ID);
  vi.stubEnv('HUB_HEADSCALE_TAG', HEADSCALE.HUB_HEADSCALE_TAG);
}

describe('network mode startup validation', () => {
  let dir: string;
  let secretFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'network-mode-'));
    secretFile = join(dir, 'headscale-token');
    writeFileSync(secretFile, 'fixture-headscale-management-token');
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    delete process.env.TRUSTED_LAN_MODE;
    for (const key of ['HUB_HEADSCALE_LOGIN_URL', 'HUB_HEADSCALE_API_URL', 'HUB_HEADSCALE_TOKEN_FILE',
      'HUB_HEADSCALE_USER_ID', 'HUB_HEADSCALE_TAG']) delete process.env[key];
    vi.resetModules();
  });
  afterEach(() => {
    closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects an authenticated Hub without a managed Headscale as a configuration error', async () => {
    const { assertNetworkModeConfig } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).toThrowError(/headscale/i);
  });

  it('accepts an authenticated Hub with a complete Headscale configuration', async () => {
    stubHeadscale('http://127.0.0.1:1', secretFile);
    const { assertNetworkModeConfig, hubNetworkMode } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).not.toThrow();
    expect(hubNetworkMode()).toBe('auth-on');
  });

  it('accepts trusted-LAN mode running zero tailnet', async () => {
    vi.stubEnv('TRUSTED_LAN_MODE', '1');
    const { assertNetworkModeConfig, hubNetworkMode } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).not.toThrow();
    expect(hubNetworkMode()).toBe('auth-off');
  });

  it('rejects trusted-LAN mode with leftover Headscale settings as a configuration error', async () => {
    vi.stubEnv('TRUSTED_LAN_MODE', '1');
    stubHeadscale('http://127.0.0.1:1', secretFile);
    const { assertNetworkModeConfig } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).toThrowError(/trusted.?lan|headscale/i);
  });

  it('treats a partial Headscale configuration as an error in both modes', async () => {
    vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    const { assertNetworkModeConfig } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).toThrowError();
    vi.stubEnv('TRUSTED_LAN_MODE', '1');
    const { assertNetworkModeConfig: again } = await import('../src/networkMode');
    expect(() => again()).toThrowError();
  });
});

describe('hub tailnet dial address publication', () => {
  let dir: string;
  let secretFile: string;
  let headscale: Server;
  let headscaleOrigin = '';
  let hubNodes: Array<Record<string, unknown>>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'network-dial-'));
    secretFile = join(dir, 'headscale-token');
    writeFileSync(secretFile, 'fixture-headscale-management-token');
    hubNodes = [];
    const upstream = express();
    upstream.get('/api/v1/node', (_req, res) => res.json({ nodes: hubNodes }));
    headscale = upstream.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => headscale.once('listening', resolve));
    headscaleOrigin = `http://127.0.0.1:${(headscale.address() as { port: number }).port}`;
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    delete process.env.TRUSTED_LAN_MODE;
    delete process.env.HUB_TAILNET_DIAL_URL;
    stubHeadscale(headscaleOrigin, secretFile);
    vi.resetModules();
  });
  afterEach(async () => {
    await new Promise<void>(resolve => headscale.close(() => resolve()));
    closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips an earlier Hub with the same tag and publishes only the current instance', async () => {
    const { hubInstanceIdentity } = await import('../src/engineInstance');
    hubNodes.push(
      { name: 'compat-retired', tags: ['tag:hub'], ipAddresses: ['100.64.0.4'] },
      { name: `compat-${hubInstanceIdentity()}`, tags: ['tag:hub'], ipAddresses: ['100.64.9.9'], loggedOut: false },
    );
    const { resolveHubDialUrl } = await import('../src/networkMode');
    await expect(resolveHubDialUrl()).resolves.toBe('http://100.64.9.9');
  });

  it('resolves a 0.29-shaped node that carries no registration flags', async () => {
    // Headscale 0.29's REST payload has no registered/loggedOut fields at
    // all: the assigned tailnet address is the registration proof.
    const { hubInstanceIdentity } = await import('../src/engineInstance');
    hubNodes.push({ name: `compat-${hubInstanceIdentity()}`, tags: ['tag:hub'], ipAddresses: ['100.64.9.9'] });
    const { resolveHubDialUrl } = await import('../src/networkMode');
    await expect(resolveHubDialUrl()).resolves.toBe('http://100.64.9.9');
  });

  it('prefers the operator override over node resolution', async () => {
    vi.stubEnv('HUB_TAILNET_DIAL_URL', 'http://100.64.9.10:8443');
    hubNodes.push({ id: '9', tags: ['tag:hub'], ipAddresses: ['100.64.9.9'], registered: true, loggedOut: false });
    const { resolveHubDialUrl } = await import('../src/networkMode');
    await expect(resolveHubDialUrl()).resolves.toBe('http://100.64.9.10:8443');
  });

  it('rejects hostname overrides at startup rather than enrolling undialable devices', async () => {
    vi.stubEnv('HUB_TAILNET_DIAL_URL', 'https://hub.tail.example.test:8443');
    const { assertNetworkModeConfig, resolveHubDialUrl } = await import('../src/networkMode');
    expect(() => assertNetworkModeConfig()).toThrow('literal tailnet IPv4 address');
    await expect(resolveHubDialUrl()).rejects.toThrow('literal tailnet IPv4 address');
  });

  it('yields null when only the previous Hub instance is registered', async () => {
    hubNodes.push({ name: 'compat-retired', tags: ['tag:hub'], ipAddresses: ['100.64.0.4'] });
    const { resolveHubDialUrl } = await import('../src/networkMode');
    await expect(resolveHubDialUrl()).resolves.toBeNull();
  });

  it('is null on an auth-off Hub, which publishes no dial address', async () => {
    vi.stubEnv('TRUSTED_LAN_MODE', '1');
    vi.stubEnv('HUB_TAILNET_DIAL_URL', 'http://leftover.example.test');
    const { resolveHubDialUrl } = await import('../src/networkMode');
    await expect(resolveHubDialUrl()).resolves.toBeNull();
  });
});

describe('device-surface arrival network gate', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'network-gate-'));
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    delete process.env.TRUSTED_LAN_MODE;
    vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    vi.stubEnv('HUB_HEADSCALE_API_URL', 'http://127.0.0.1:1');
    vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', join(dir, 'hs-token'));
    writeFileSync(join(dir, 'hs-token'), 'fixture-headscale-management-token');
    vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
    vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:engine');
    vi.resetModules();
  });
  afterEach(() => {
    closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  type FakeReq = { socket: { localAddress?: string; remoteAddress?: string; server?: object }; headers: Record<string, string> };
  async function gate(req: FakeReq): Promise<{ status: number | null; body: unknown; passed: boolean }> {
    const { deviceNetworkGate } = await import('../src/networkMode');
    let status: number | null = null;
    let body: unknown = null;
    let passed = false;
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    };
    deviceNetworkGate(req as never, res as never, () => { passed = true; });
    return { status, body, passed };
  }

  it('refuses a plain-network arrival with 403 tailnet_required', async () => {
    const outcome = await gate({ socket: { localAddress: '127.0.0.1', remoteAddress: '203.0.113.5' }, headers: {} });
    expect(outcome.status).toBe(403);
    expect(outcome.body).toMatchObject({ error: 'tailnet_required' });
    expect(outcome.passed).toBe(false);
  });

  it('does not let forwarded headers fake a tailnet arrival', async () => {
    const outcome = await gate({
      socket: { localAddress: '127.0.0.1', remoteAddress: '203.0.113.5' },
      headers: { 'x-forwarded-for': '100.64.0.5', 'x-real-ip': '100.64.0.5' },
    });
    expect(outcome.status).toBe(403);
  });

  it('accepts arrival spliced in through the dedicated device-surface ingress server', async () => {
    // The ingress is a second structural proof: its loopback listener's only
    // acceptable peer is the tailnet ingress process, so arrival there IS a
    // tailnet arrival — decided by wiring, not by any address or header.
    const { hubDeviceIngressServer } = await import('../src/networkMode');
    const ingressServer = { [hubDeviceIngressServer]: true };
    const outcome = await gate({ socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', server: ingressServer }, headers: {} });
    expect(outcome.passed).toBe(true);
    // A plain-listener socket without the mark stays refused.
    await expect(gate({ socket: { localAddress: '127.0.0.1', remoteAddress: '203.0.113.5' }, headers: {} }))
      .resolves.toMatchObject({ passed: false });
  });

  it('accepts arrival on a listener bound to a tailnet address', async () => {
    const outcome = await gate({ socket: { localAddress: '100.64.0.2', remoteAddress: '203.0.113.5' }, headers: {} });
    expect(outcome.passed).toBe(true);
  });

  it('accepts arrival from a tailnet source address, including IPv4-mapped IPv6', async () => {
    await expect(gate({ socket: { localAddress: '::', remoteAddress: '100.64.0.7' }, headers: {} }))
      .resolves.toMatchObject({ passed: true });
    await expect(gate({ socket: { localAddress: '::', remoteAddress: '::ffff:100.64.0.7' }, headers: {} }))
      .resolves.toMatchObject({ passed: true });
  });

  it('is inert on an auth-off Hub', async () => {
    vi.stubEnv('TRUSTED_LAN_MODE', '1');
    const outcome = await gate({ socket: { localAddress: '127.0.0.1', remoteAddress: '192.168.1.10' }, headers: {} });
    expect(outcome.passed).toBe(true);
  });
});

describe('device surface and redeem over HTTP (mode binding end to end)', () => {
  let dir: string;
  let server: Server | null = null;
  let baseUrl = '';
  let headscale: Server;
  let hubNodes: Array<Record<string, unknown>>;

  async function startHub(extraEnv: Record<string, string> = {}): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), 'network-surface-'));
    writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    for (const [key, value] of Object.entries(extraEnv)) vi.stubEnv(key, value);
    hubNodes = [{ name: 'compat-retired', tags: ['tag:hub'], ipAddresses: ['100.64.0.4'] }];
    const upstream = express();
    upstream.use(express.json());
    upstream.post('/api/v1/preauthkey', (_req, res) => res.json({ preAuthKey: { id: '42', key: 'fixture-dial-surface-key-0001' } }));
    upstream.get('/api/v1/node', (_req, res) => res.json({ nodes: hubNodes }));
    let aclPolicy = '{}';
    upstream.put('/api/v1/policy', (req, res) => { aclPolicy = String(req.body?.policy ?? '{}'); res.sendStatus(204); });
    upstream.get('/api/v1/policy', (_req, res) => res.json({ policy: aclPolicy }));
    upstream.post('/api/v1/preauthkey/expire', (_req, res) => res.json({}));
    upstream.delete('/api/v1/node/:id', (_req, res) => res.json({}));
    headscale = upstream.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => headscale.once('listening', resolve));
    const hsOrigin = `http://127.0.0.1:${(headscale.address() as { port: number }).port}`;
    vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    vi.stubEnv('HUB_HEADSCALE_API_URL', hsOrigin);
    vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', join(dir, 'hs-token'));
    writeFileSync(join(dir, 'hs-token'), 'fixture-headscale-management-token');
    vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
    vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:engine');
    const { createApp } = await import('../src/server');
    server = createServer(createApp());
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = null;
    await new Promise<void>(resolve => headscale.close(() => resolve()));
    closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    vi.resetModules();
  });

  it('refuses transports arriving over the plain network on an auth-on Hub', async () => {
    await startHub();
    const response = await fetch(`${baseUrl}/api/fleet/device/transports`, {
      headers: { Authorization: 'Bearer not-even-valid' },
    });
    // The mode gate is the outermost gate: a plain-network arrival is refused
    // as a mode violation before (and instead of) token authentication.
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'tailnet_required' });
  });

  it('refuses an authenticated engine status poll arriving over the plain network', async () => {
    // Post-redeem device requests obey the mode binding even with a real
    // credential: the gate is the arrival network, evaluated before auth.
    await startHub();
    const { getDb } = await import('../src/db');
    getDb().prepare(`INSERT INTO engine_enrollments (id, token_hash, created_at, used_at, revoked_at)
      VALUES ('enr-poll', 'aabb', 1, 1, NULL)`).run();
    getDb().prepare(`INSERT INTO engine_devices (id, enrollment_id, name, platform, token_hash)
      VALUES ('dev-poll', 'enr-poll', 'spark', 'Linux', 'aabb')`).run();
    const response = await fetch(`${baseUrl}/engine/status`, {
      headers: { Authorization: 'Bearer ' + 'A'.repeat(43) },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'tailnet_required' });
  });

  it('serves transports over a plain listener on an auth-off Hub', async () => {
    await startHub({ TRUSTED_LAN_MODE: '1' });
    const response = await fetch(`${baseUrl}/api/fleet/device/transports`, {
      headers: { Authorization: 'Bearer not-even-valid' },
    });
    expect(response.status).toBe(401);
  });

  it('publishes the dial address in an auth-on fleet redeem and omits it on auth-off', async () => {
    await startHub();
    const { getDb } = await import('../src/db');
    getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
      VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
    const { createFleetEnrollment, fleetOwnerTag } = await import('../src/fleetEnrollments');
    const enrollment = createFleetEnrollment('key-a');
    // The device joins with THIS enrollment's admission key before redeem;
    // a same-tag node from an earlier enrollment does not qualify (spec 63).
    const admission = await fetch(`${baseUrl}/api/fleet/enroll/tailnet-key`, {
      method: 'POST', headers: { Authorization: `Bearer ${enrollment.token}` },
    });
    expect(admission.status).toBe(200);
    const { hubInstanceIdentity } = await import('../src/engineInstance');
    hubNodes.push({ name: `compat-${hubInstanceIdentity()}`, tags: ['tag:hub'], ipAddresses: ['100.64.9.9'] },
      { id: '55', preAuthKey: { id: '42' }, tags: [fleetOwnerTag('key-a')], ipAddresses: ['100.64.0.55'], registered: true, loggedOut: false });
    const response = await fetch(`${baseUrl}/api/fleet/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${enrollment.token}` },
      body: JSON.stringify({ hostname: 'dial-probe', platform: 'macOS', tailnetAddress: '100.64.0.55' }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { device_token: string; dial_url: string };
    expect(body.device_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.dial_url).toBe('http://100.64.9.9');
    expect(body).toMatchObject({ dial_peer: { name: `compat-${hubInstanceIdentity()}`, tag: 'tag:hub' } });
    const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
    expect((await confirmFleetDevice(baseUrl, body.device_token)).status).toBe(403);
    expect(getDb().prepare('SELECT used_at FROM fleet_enrollments').get()).toEqual({ used_at: null });

    // Mark a real loopback server as the same ingress surface the tsnet process splices to.
    const { createApp } = await import('../src/server');
    const { hubDeviceIngressServer } = await import('../src/networkMode');
    const ingress = Object.assign(createServer(createApp()), { [hubDeviceIngressServer]: true });
    await new Promise<void>(resolve => ingress.listen(0, '127.0.0.1', resolve));
    try {
      const deviceOrigin = `http://127.0.0.1:${(ingress.address() as { port: number }).port}`;
      expect((await confirmFleetDevice(deviceOrigin, body.device_token)).status).toBe(204);
      expect(getDb().prepare('SELECT used_at FROM fleet_enrollments').get()).toEqual({ used_at: expect.any(Number) });
    } finally { await new Promise<void>(resolve => ingress.close(() => resolve())); }
  });

  it('omits the dial address on an auth-off redeem', async () => {
    await startHub({ TRUSTED_LAN_MODE: '1' });
    for (const key of ['HUB_HEADSCALE_LOGIN_URL', 'HUB_HEADSCALE_API_URL', 'HUB_HEADSCALE_TOKEN_FILE',
      'HUB_HEADSCALE_USER_ID', 'HUB_HEADSCALE_TAG']) delete process.env[key];
    const { getDb } = await import('../src/db');
    getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
      VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
    const { createFleetEnrollment } = await import('../src/fleetEnrollments');
    const enrollment = createFleetEnrollment('key-a');
    const response = await fetch(`${baseUrl}/api/fleet/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${enrollment.token}` },
      body: JSON.stringify({ hostname: 'lan-probe', platform: 'macOS' }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.device_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.dial_url).toBeUndefined();
  });
});
