/**
 * Unified fleet enrollment (spec 63): the Fleet UI mints a 24 h single-use
 * enrollment token bound to the authenticated owner key, the device redeems
 * it for a Hub-generated device token, and neither an API key nor a pairing
 * ceremony travels from the device. `/api/fleet/onboard` is retired.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { confirmFleetDevice } from './helpers/confirmFleetDevice';
import { createFleetEnrollment, fleetConfirmEnrollmentHandler, fleetEnrollHandler, fleetEnrollmentsRouter, listFleetEnrollments, revokeFleetEnrollment } from '../src/fleetEnrollments';
import { paths } from '../src/paths';

let dir: string;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleet-enroll-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('TRUSTED_LAN_MODE', '0');
  delete process.env.HUB_MAX_DEVICES_PER_KEY;
  delete process.env.HUB_MAX_PENDING_ENROLLMENTS_PER_KEY;
});
afterEach(() => { closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function appWith(owner: string | null) {
  const app = express();
  app.use(express.json());
  // The redeem route runs before fleet API-key auth: the credential it
  // carries is the enrollment token itself (or nothing on an auth-off Hub).
  app.post(paths.fleet.enroll, fleetEnrollHandler);
  app.post(paths.fleet.device.confirmEnrollment, fleetConfirmEnrollmentHandler);
  // Production mounts the enrollments router at the app root with the full
  // paths declared on each route; mirror that here.
  app.use((req, _res, next) => { if (req.path.startsWith(paths.fleet.enrollments)) (req as unknown as { apiKey?: { id: string } }).apiKey = owner === null ? undefined : { id: owner }; next(); }, fleetEnrollmentsRouter);
  const server = app.listen(0, '127.0.0.1');
  return server;
}

async function withServer(run: (origin: string) => Promise<void>) {
  getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled) VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
  const server = appWith('key-a');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    await run(`http://127.0.0.1:${address.port}`);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

const redeem = (origin: string, body: unknown, token?: string) => fetch(`${origin}${paths.fleet.enroll}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

it('mints a token for the authenticated session and redeems exactly one device token bound to that owner', async () => {
  await withServer(async (origin) => {
    const mint = await (await fetch(`${origin}${paths.fleet.enrollments}`, { method: 'POST' })).json();
    expect(mint.token).toMatch(TOKEN);
    expect(mint.expiresAt - mint.createdAt).toBe(24 * 60 * 60 * 1000);
    const response = await redeem(origin, { hostname: 'riko-mbp', platform: 'macOS' }, mint.token);
    expect(response.status).toBe(200);
    const { device_token: first } = await response.json();
    const { authenticateFleetDevice } = await import('../src/fleetDevices');
    const metadata = { hostname: 'riko-mbp', platform: 'macOS' };
    expect(authenticateFleetDevice(first)).toBeNull();
    expect((await confirmFleetDevice(origin, first, metadata, 2)).status).toBe(409);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM fleet_devices').get()).toEqual({ c: 0 });
    expect(getDb().prepare('SELECT used_at FROM fleet_enrollments').get()).toEqual({ used_at: null });
    const retried = await redeem(origin, metadata, mint.token);
    expect(retried.status).toBe(200);
    const { device_token: deviceToken } = await retried.json();
    expect(deviceToken).toMatch(TOKEN);
    expect((await confirmFleetDevice(origin, first, metadata)).status).toBe(401);
    expect((await confirmFleetDevice(origin, deviceToken, metadata)).status).toBe(204);
    expect((await confirmFleetDevice(origin, deviceToken, metadata)).status).toBe(204);
    const device = getDb().prepare('SELECT id, api_key_id, name, platform, token_hash FROM fleet_devices').get() as Record<string, string>;
    expect(device).toMatchObject({ api_key_id: 'key-a', name: 'riko-mbp', platform: 'macOS' });
    // Only the SHA-256 verifier is stored, and the enrollment token itself is not.
    expect(device.token_hash).not.toBe(deviceToken);
    expect(device.token_hash).toHaveLength(64);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM fleet_enrollments WHERE used_at IS NOT NULL').get()).toEqual({ c: 1 });
    // The minted token cannot be redeemed a second time.
    expect((await redeem(origin, { hostname: 'riko-mbp', platform: 'macOS' }, mint.token)).status).toBe(401);
    // The confirmed device token authenticates on the shared surface.
    expect(authenticateFleetDevice(deviceToken)).toEqual({ deviceId: device.id, ownerId: 'key-a' });
  });
});

it('rejects unknown, reused, revoked, and expired tokens without treating them as auth-off', async () => {
  await withServer(async (origin) => {
    const unknown = await redeem(origin, { hostname: 'x', platform: 'Linux' }, 'a'.repeat(43));
    expect(unknown.status).toBe(401);
    expect((await unknown.json()).error).toBe('invalid_enrollment_token');

    const mint = createFleetEnrollment('key-a');
    await revokeFleetEnrollment('key-a', mint.id);
    expect((await redeem(origin, { hostname: 'x', platform: 'Linux' }, mint.token)).status).toBe(401);

    const expired = createFleetEnrollment('key-a');
    getDb().prepare('UPDATE fleet_enrollments SET created_at = ? WHERE id = ?').run(Date.now() - 25 * 60 * 60 * 1000, expired.id);
    expect((await redeem(origin, { hostname: 'x', platform: 'Linux' }, expired.token)).status).toBe(401);
    // An authenticated Hub never mistakes an invalid token for auth-off: a
    // redeem without any token must not enroll either.
    expect((await redeem(origin, { hostname: 'x', platform: 'Linux' })).status).toBe(401);
  });
});

it('validates the device description and lists or revokes only the owner\'s enrollments', async () => {
  await withServer(async (origin) => {
    const mint = createFleetEnrollment('key-a');
    expect((await redeem(origin, { hostname: '  ', platform: 'macOS' }, mint.token)).status).toBe(400);
    expect((await redeem(origin, { hostname: 'ok', platform: 'iOS' }, mint.token)).status).toBe(400);
    const listed = await listFleetEnrollments('key-a');
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('token_hash');
    expect(listFleetEnrollments('key-b')).toHaveLength(0);
    expect(await revokeFleetEnrollment('key-b', mint.id)).toBe(false);
    expect(await revokeFleetEnrollment('key-a', mint.id)).toBe(true);
  });
});

it('caps pending enrollments and devices per key with env-overridable defaults', async () => {
  await withServer(async (origin) => {
    for (let i = 0; i < 5; i++) createFleetEnrollment('key-a');
    const overflow = await fetch(`${origin}${paths.fleet.enrollments}`, { method: 'POST' });
    expect(overflow.status).toBe(409);
    expect((await overflow.json()).error).toBe('enrollment_quota_exceeded');

    vi.stubEnv('HUB_MAX_PENDING_ENROLLMENTS_PER_KEY', '6');
    expect((await fetch(`${origin}${paths.fleet.enrollments}`, { method: 'POST' })).status).toBe(200);
    vi.unstubAllEnvs();

    vi.stubEnv('HUB_MAX_DEVICES_PER_KEY', '2');
    for (const _ of [1, 2]) {
      const mint = createFleetEnrollment('key-a');
      const staged = await redeem(origin, { hostname: 'cap', platform: 'Linux' }, mint.token);
      expect(staged.status).toBe(200);
      expect((await confirmFleetDevice(origin, (await staged.json()).device_token)).status).toBe(204);
    }
    const blocked = await redeem(origin, { hostname: 'cap', platform: 'Linux' }, createFleetEnrollment('key-a').token);
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error).toBe('device_quota_exceeded');
    // A redeemed token consumed by the quota guard stays consumable-free:
    // the rejected redeem must not leave a second device row behind.
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM fleet_devices').get()).toEqual({ c: 2 });
    vi.unstubAllEnvs();
  });
});

it('enrolls tokenless with the trusted-LAN owner while auth-off, outside token authentication', async () => {
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
  const server = appWith(null);
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const response = await redeem(origin, { hostname: 'lan-box', platform: 'Linux' });
    expect(response.status).toBe(200);
    const { TRUSTED_LAN_API_KEY_ID } = await import('../src/auth');
    expect((getDb().prepare('SELECT api_key_id FROM fleet_devices').get() as { api_key_id: string }).api_key_id).toBe(TRUSTED_LAN_API_KEY_ID);
    vi.stubEnv('TRUSTED_LAN_MODE', '0');
    expect((await redeem(origin, { hostname: 'lan-box', platform: 'Linux' })).status).toBe(401);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it('stores enrollment token hashes only and publishes device notices on redeem', async () => {
  await withServer(async (origin) => {
    const mint = createFleetEnrollment('key-a');
    const row = getDb().prepare('SELECT * FROM fleet_enrollments').get() as Record<string, unknown>;
    expect(row.token_hash).not.toBe(mint.token);
    expect(String(row.tag ?? '')).toMatch(/^tag:fleet-[a-f0-9]+$/);
    // The redeem path notifies the owner's browser (device list refresh).
    const notice = vi.fn();
    const { watchFleetNotice } = await import('../src/fleetBrowserEvents');
    const stop = watchFleetNotice('key-a', { kind: 'devices' }, notice);
    const staged = await redeem(origin, { hostname: 'notify-me', platform: 'macOS' }, mint.token);
    expect((await confirmFleetDevice(origin, (await staged.json()).device_token)).status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    expect(notice).toHaveBeenCalled();
  });
});
