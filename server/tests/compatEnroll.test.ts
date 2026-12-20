import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { compatBinaryHandler, compatEnrollmentEvents, compatEnrollmentStatusHandler, compatEnrollHandler, compatEnrollScriptHandler, compatTailnetKeyHandler, createCompatEnrollment, listCompatEnrollments, revokeCompatEnrollment } from '../src/compatEnroll';
import { authenticateFleetDevice } from '../src/fleetDevices';
import { verifyCompatReadiness } from '../src/compatReadiness';
import { compatLinkConfig } from '../src/compatLink';
import * as compatHeadscale from '../src/compatHeadscale';
import { getSelfHostEndpointRecord, listSelfHostEndpoints } from '../src/selfHostEndpoints';
import { getHardwareTopology, resetHardwareMonitorConfigForTests } from '../src/hardwareMonitor';
import { getHardwareControlStatus, resetHardwareControlConfigForTests, startHardwareControlOperation } from '../src/hardwareControl';

vi.mock('../src/compatReadiness', () => ({ verifyCompatReadiness: vi.fn() }));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'compat-enroll-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
});
afterEach(() => { resetHardwareMonitorConfigForTests(); resetHardwareControlConfigForTests(); vi.resetAllMocks(); closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

async function withEnroll(run: (enroll: (token: string, baseUrl?: string, profile?: string | null) => Promise<Response>, origin: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.post('/device-compat/enroll', compatEnrollHandler);
  app.get('/device-compat/enroll.sh', compatEnrollScriptHandler);
  app.get('/device-compat/binary', compatBinaryHandler);
  app.get('/device-compat/status', compatEnrollmentStatusHandler);
  app.post('/device-compat/tailnet-key', compatTailnetKeyHandler);
  app.get('/enrollment-events', compatEnrollmentEvents);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: String(error) });
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const origin = `http://127.0.0.1:${address.port}`;
    await run((token, baseUrl = 'http://100.64.0.9:8192', profile = 'rebecca') => fetch(`${origin}/device-compat/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, hostname: 'same-host', platform: 'Linux', profile, dataPlane: { baseUrl, token: 'a'.repeat(64) } }),
    }), origin);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

it('keeps same-host Hub registrations independent without creating a Fleet device', async () => {
  await withEnroll(async (enroll, origin) => {
    const status = (token: string) => fetch(`${origin}/device-compat/status`, { headers: { Authorization: `Bearer ${token}` } });
    const one = createCompatEnrollment('one');
    const two = createCompatEnrollment('two');
    const credentials = await Promise.all([one, two].map(async ({ token }) => {
      const response = await enroll(token);
      expect(response.status).toBe(200);
      return (await response.json()).registration_token as string;
    }));
    expect((await enroll(one.token)).status).toBe(401);
    expect(getDb().prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(authenticateFleetDevice(credentials[0])).toBeNull();
    expect((await status(one.token)).status).toBe(401);
    expect((await status('a'.repeat(64))).status).toBe(401);
    expect((await status(credentials[0])).status).toBe(204);
    expect(await revokeCompatEnrollment(one.id)).toBe(true);
    expect((await status(credentials[0])).status).toBe(401);
    expect((await status(credentials[1])).status).toBe(204);
    expect(listCompatEnrollments().map(({ id }) => id)).toEqual([two.id]);
    expect(getDb().prepare('SELECT id, api_key FROM self_host_endpoints').all())
      .toEqual([{ id: `device-compat:${two.id}`, api_key: 'a'.repeat(64) }]);
    const pending = createCompatEnrollment('unused');
    expect(await revokeCompatEnrollment(pending.id)).toBe(true);
    expect((await enroll(pending.token)).status).toBe(401);
  });
});

it('records only the device-reported profile, without requiring a Hub-side catalog entry', async () => {
  await withEnroll(async (enroll) => {
    const { token } = createCompatEnrollment('unrelated to profile');
    expect(listCompatEnrollments()[0]).toMatchObject({ deviceName: null, profile: null, usedAt: null });
    expect((await enroll(token, undefined, null)).status).toBe(400);
    expect((await enroll(token, undefined, 'next-device')).status).toBe(200);
    expect(listCompatEnrollments()[0]).toMatchObject({ deviceName: 'same-host', profile: 'next-device' });
  });
});

it('overrides a unique matching manual card without editing its configuration or inheriting control', async () => {
  const path = join(dir, 'runtime.json');
  const tokenFile = join(dir, 'card-token');
  writeFileSync(tokenFile, 't'.repeat(64));
  const config = JSON.stringify({ monitor: { groups: [{ id: 'rack', label: 'Rack', kind: 'standalone' }],
    targets: [{ id: 'spark2', groupId: 'rack', label: 'Existing Spark', baseUrl: 'http://100.64.0.9:8192', filesystems: ['/'], tokenFile }] },
    control: { targets: [{ id: 'spark2', baseUrl: 'http://127.0.0.1:1', tokenFile }] } });
  writeFileSync(path, config);
  vi.stubEnv('HARDWARE_CONTROL_CONFIG_FILE', path);
  const { id } = createCompatEnrollment('override');
  const db = getDb();
  db.prepare(`UPDATE device_compat_enrollments SET used_at = 1, device_name = 'New name',
    monitor_token = ?, hardware_origin = 'http://100.64.0.9:8192' WHERE id = ?`).run('m'.repeat(64), id);
  db.prepare(`INSERT INTO self_host_endpoints(id, name, base_url, enabled, created_at, updated_at)
    VALUES (?, 'Compat', 'http://100.64.0.9:8192', 1, 1, 1)`).run(`device-compat:${id}`);
  expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: 'spark2', label: 'Existing Spark', groupId: 'rack' })]);
  expect(getHardwareTopology().endpoints).toEqual([expect.objectContaining({ id: `device-compat:${id}`, targetIds: ['spark2'] })]);
  expect((await getHardwareControlStatus()).targets).toEqual([]);
  await expect(startHardwareControlOperation('spark2', 'glm')).rejects.toMatchObject({ message: 'hardware_control_not_configured' });
  expect(await revokeCompatEnrollment(id)).toBe(true);
  expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: 'spark2', label: 'Existing Spark' })]);
  expect(getHardwareTopology().endpoints).toEqual([]);
  expect((await getHardwareControlStatus()).targets).toEqual([expect.objectContaining({ targetId: 'spark2' })]);
  expect(readFileSync(path, 'utf8')).toBe(config);
});

it('pushes enrollment snapshots on connect and revoke without revealing secrets', async () => {
  await withEnroll(async (_enroll, origin) => {
    const { id, token } = createCompatEnrollment('device');
    const response = await fetch(`${origin}/enrollment-events`);
    const events = response.body!.getReader();
    try {
      const decode = new TextDecoder();
      const initial = decode.decode((await events.read()).value);
      expect(initial).toContain(id);
      expect(initial).not.toContain(token);
      expect(await revokeCompatEnrollment(id)).toBe(true);
      expect(decode.decode((await events.read()).value)).toBe('data: {"enabled":true,"enrollments":[]}\n\n');
    } finally {
      await events.cancel();
    }
  });
});

it('serves the installer and binary only while the enrollment is usable', async () => {
  mkdirSync(join(dir, 'compat'));
  writeFileSync(join(dir, 'compat', 'device-compat-linux-arm64'), 'binary fixture');
  await withEnroll(async (enroll, origin) => {
    const { token } = createCompatEnrollment('device');
    const script = `${origin}/device-compat/enroll.sh?token=${token}`;
    const binary = `${origin}/device-compat/binary?arch=arm64&token=${token}`;
    const downloaded = await fetch(script);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('cache-control')).toBe('no-store');
    expect(await downloaded.text()).toContain(`DEVICE_COMPAT_HUB_URL='${origin}'`);
    expect(await (await fetch(binary)).text()).toBe('binary fixture');
    expect((await enroll(token)).status).toBe(200);
    expect((await fetch(script)).status).toBe(403);
    expect((await fetch(binary)).status).toBe(403);
  });
});

it('rolls back registration and restores the token if endpoint insertion fails', async () => {
  await withEnroll(async (enroll) => {
    const { token } = createCompatEnrollment('device');
    const db = getDb();
    db.exec(`CREATE TRIGGER fail_endpoint BEFORE INSERT ON self_host_endpoints BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
    expect((await enroll(token)).status).toBe(500);
    expect(db.prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(listCompatEnrollments()[0].usedAt).toBeNull();
    db.exec('DROP TRIGGER fail_endpoint');
    const simultaneous = await Promise.all([enroll(token), enroll(token)]);
    expect(simultaneous.map(({ status }) => status).sort()).toEqual([200, 401]);
    expect(db.prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(listCompatEnrollments()[0].usedAt).not.toBeNull();
  });
});

it('uses the same ownerless enrollment in authenticated mode without allowing non-tailnet endpoints', async () => {
  vi.stubEnv('TRUSTED_LAN_MODE', '0');
  await withEnroll(async (enroll, origin) => {
    const { token } = createCompatEnrollment('device');
    expect((await fetch(`${origin}/device-compat/enroll.sh?token=${token}`)).status).toBe(200);
    expect((await enroll(token, 'http://127.0.0.1:8192')).status).toBe(400);
    expect((await enroll(token)).status).toBe(200);
    expect(getDb().prepare('SELECT id FROM api_keys').all()).toEqual([]);
    expect(getDb().prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
  });
});

it('issues one private Headscale key, binds enrollment to its node and revokes only that node', async () => {
  const management = 'fixture-headscale-admin-token';
  const joinKey = 'fixture-single-use-headscale-key';
  const secretFile = join(dir, 'headscale-token');
  writeFileSync(secretFile, management);
  const requests: string[] = [];
  const upstream = express();
  upstream.use(express.json());
  upstream.use((req, res, next) => {
    if (req.headers.authorization !== `Bearer ${management}`) { res.sendStatus(401); return; }
    requests.push(`${req.method} ${req.path}`);
    next();
  });
  upstream.post('/api/v1/preauthkey', (req, res) => {
    expect(req.body).toMatchObject({ user: '7', reusable: false, ephemeral: false, aclTags: ['tag:preview-compat'] });
    const expiry = Date.parse(req.body.expiration);
    expect(expiry).toBeGreaterThan(Date.now());
    expect(expiry).toBeLessThanOrEqual(Date.now() + 600_000);
    res.json({ preAuthKey: { id: '42', key: joinKey } });
  });
  upstream.get('/api/v1/node', (_req, res) => res.json({ nodes: [
    { id: '11', preAuthKey: { id: '41' }, tags: ['tag:preview-hub'], ipAddresses: ['100.64.0.1'] },
    { id: '12', preAuthKey: { id: '42' }, tags: ['tag:preview-compat'], ipAddresses: ['100.64.0.9'] },
  ] }));
  upstream.post('/api/v1/preauthkey/expire', (req, res) => { expect(req.body.id).toBe('42'); res.json({}); });
  upstream.delete('/api/v1/node/12', (_req, res) => res.json({}));
  const server = upstream.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing Headscale test address');
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_API_URL', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TOKEN_FILE', secretFile);
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_USER_ID', '7');
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TAG', 'tag:preview-compat');
    await withEnroll(async (enroll, origin) => {
      const { id, token } = createCompatEnrollment('device');
      const script = await (await fetch(`${origin}/device-compat/enroll.sh?token=${token}`)).text();
      expect(script).toContain("DEVICE_COMPAT_HEADSCALE_LOGIN_URL='https://headscale.example.test'");
      expect(script).not.toContain(management);
      expect((await enroll(token)).status).toBe(409);
      const mint = (credential: string) => fetch(`${origin}/device-compat/tailnet-key`, { method: 'POST', headers: { Authorization: `Bearer ${credential}` } });
      expect((await mint('wrong')).status).toBe(401);
      const minted = await Promise.all([mint(token), mint(token)]);
      expect(minted.map(reply => reply.status).sort()).toEqual([200, 409]);
      expect(await minted.find(reply => reply.ok)!.text()).toBe(joinKey);
      expect((await enroll(token, 'http://100.64.0.1:8192')).status).toBe(409);
      const monitorToken = 'm'.repeat(64);
      const controlToken = 'c'.repeat(64);
      const registrationReceipt = 'r'.repeat(43);
      const complete = (control = controlToken) => fetch(`${origin}/device-compat/enroll`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, hostname: 'Fresh Spark', platform: 'Linux', profile: 'spark',
          dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) },
          hardware: { monitorToken, controlToken: control }, registrationReceipt }),
      });
      expect((await complete(monitorToken)).status).toBe(400);
      expect(verifyCompatReadiness).not.toHaveBeenCalled();
      vi.mocked(verifyCompatReadiness).mockRejectedValueOnce(new Error('monitor failed'));
      expect((await complete()).status).toBe(502);
      expect(getHardwareTopology().targets).toEqual([]);
      expect(listCompatEnrollments()[0].usedAt).toBeNull();
      const accepted = await complete();
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ registration_token: registrationReceipt });
      expect((await complete()).status).toBe(401);
      expect((await fetch(`${origin}/device-compat/status`, { headers: { Authorization: `Bearer ${registrationReceipt}` } })).status).toBe(204);
      expect(JSON.stringify(listCompatEnrollments())).not.toContain(registrationReceipt);
      expect(verifyCompatReadiness).toHaveBeenLastCalledWith("http://100.64.0.9:8192", monitorToken, controlToken, false);
      expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: `compat-${id}`, label: 'Fresh Spark' })]);
      expect(getHardwareTopology().endpoints).toEqual([expect.objectContaining({ id: `device-compat:${id}`, targetIds: [`compat-${id}`] })]);
      expect((await mint(token)).status).toBe(401);
      expect(await revokeCompatEnrollment(id)).toBe(true);
      expect(getHardwareTopology().targets).toEqual([]);
      expect(requests.filter(line => line.startsWith('DELETE'))).toEqual(['DELETE /api/v1/node/12']);

      vi.stubEnv('DEVICE_COMPAT_LINK_PORT', '19193');
      const link = compatLinkConfig()!;
      expect(compatLinkConfig()).toEqual(link);
      const managed = createCompatEnrollment('isolated pairing');
      const proof = 'p'.repeat(43);
      const admission = await fetch(`${origin}/device-compat/tailnet-key`, { method: 'POST',
        headers: { Authorization: `Bearer ${managed.token}`, 'Content-Type': 'application/json', 'X-Compat-Continuation': proof },
        body: JSON.stringify({ hubInstanceId: link.hubId, localNode: 'unregistered' }),
      });
      expect(admission.status).toBe(200);
      expect(await admission.json()).toEqual({ state: 'join', key: joinKey });
      const finish = (hubInstanceId?: string) => fetch(`${origin}/device-compat/enroll`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'X-Compat-Continuation': proof },
        body: JSON.stringify({ token: managed.token, hostname: 'Managed Spark', platform: 'Linux', profile: 'spark',
          dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) }, hardware: { monitorToken }, hubInstanceId }),
      });
      expect((await finish()).status).toBe(400);
      expect((await finish('different-hub')).status).toBe(400);
      expect((await finish(link.hubId)).status).toBe(200);
      const linked = `http://127.0.0.1:${link.port}/__compat_link/${link.hubId}/100.64.0.9`;
      expect(verifyCompatReadiness).toHaveBeenLastCalledWith(linked, monitorToken, null, false);
      expect(getSelfHostEndpointRecord(`device-compat:${managed.id}`)?.baseUrl).toBe(linked);
      expect(listSelfHostEndpoints()).toEqual([expect.objectContaining({ id: `device-compat:${managed.id}`, baseUrl: 'http://100.64.0.9:8192' })]);
      vi.stubEnv('DEVICE_COMPAT_LINK_PORT', '');
      expect(() => getSelfHostEndpointRecord(`device-compat:${managed.id}`)).toThrow('compat_link_unavailable');
    });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


it('enrolls a monitor-only device without probing models or metrics', async () => {
  // The worker reports a monitor token, so the hub still binds its hardware
  // origin through Headscale; the model and metric probes are what disappear.
  vi.stubEnv('DEVICE_COMPAT_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
  vi.stubEnv('DEVICE_COMPAT_HEADSCALE_API_URL', 'http://127.0.0.1:19193');
  vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TOKEN_FILE', join(dir, 'headscale.token'));
  vi.stubEnv('DEVICE_COMPAT_HEADSCALE_USER_ID', '7');
  vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TAG', 'tag:preview-compat');
  writeFileSync(join(dir, 'headscale.token'), 'secret\n', { mode: 0o600 });
  vi.spyOn(compatHeadscale, 'compatKeyOwnsAddress').mockResolvedValue(true);
  const pending = createCompatEnrollment('worker');
  getDb().prepare(`UPDATE device_compat_enrollments SET tailnet_key_id = '42' WHERE id = ?`).run(pending.id);
  await withEnroll(async (enroll, origin) => {
    const { token } = pending;
    const response = await fetch(`${origin}/device-compat/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, hostname: 'spark worker', platform: 'Linux', profile: 'spark', monitorOnly: true,
        dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) }, hardware: { monitorToken: 'm'.repeat(64) } }),
    });
    expect(response.status).toBe(200);
    expect(verifyCompatReadiness).toHaveBeenCalledWith("http://100.64.0.9:8192", "m".repeat(64), null, true);
    expect(listCompatEnrollments()[0]).toMatchObject({ deviceName: 'spark worker', profile: 'spark', usedAt: expect.any(Number) });
    expect(getSelfHostEndpointRecord(`device-compat:${pending.id}`)).toBeNull();
    expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: `compat-${pending.id}` })]);
  });
});
