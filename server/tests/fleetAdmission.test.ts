/**
 * Fleet tailnet admission (spec 63): the redeeming device receives a
 * single-use PreAuthKey carrying the DB-recorded per-owner tag, joins the
 * Hub-managed Headscale, and the Hub verifies the tagged node and address
 * before consuming the enrollment token. Unenroll logs the node out.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import * as fleetEnrollments from '../src/fleetEnrollments';
import * as networkMode from '../src/networkMode';
import { createFleetEnrollment, fleetEnrollHandler, fleetEnrollTailnetKeyHandler, fleetOwnerTag, revokeFleetEnrollment } from '../src/fleetEnrollments';
import { fleetDeviceRouter } from '../src/fleetDevices';
import { paths } from '../src/paths';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fleet-admission-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('TRUSTED_LAN_MODE', '0');
});
afterEach(() => { closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function appWith(owner: string) {
  const app = express();
  app.use(express.json());
  app.post(paths.fleet.enroll, fleetEnrollHandler);
  app.post(paths.fleet.enrollTailnetKey, fleetEnrollTailnetKeyHandler);
  app.use((req, _res, next) => { if (req.path.startsWith(paths.fleet.devices)) (req as unknown as { apiKey?: { id: string } }).apiKey = { id: owner }; next(); }, fleetDeviceRouter);
  const server = app.listen(0, '127.0.0.1');
  return server;
}

const management = 'fixture-headscale-admin-token';
const admissionKey = 'fixture-single-use-headscale-key';

/** A Headscale stand-in with one mutable node table, mirroring the engine fixture. */
function fakeHeadscale(tags: string[]) {
  const secretFile = join(dir, 'headscale-token');
  writeFileSync(secretFile, management);
  const requests: string[] = [];
  const nodes: Array<Record<string, unknown>> = [];
  const upstream = express();
  upstream.use(express.json());
  upstream.use((req, res, next) => {
    if (req.headers.authorization !== `Bearer ${management}`) { res.sendStatus(401); return; }
    requests.push(`${req.method} ${req.path}`);
    next();
  });
  upstream.post('/api/v1/preauthkey', (req, res) => {
    expect(req.body).toMatchObject({ user: '7', reusable: false, ephemeral: false });
    expect(req.body.aclTags).toEqual(tags);
    const expiry = Date.parse(req.body.expiration);
    expect(expiry).toBeGreaterThan(Date.now());
    expect(expiry).toBeLessThanOrEqual(Date.now() + 600_000);
    res.json({ preAuthKey: { id: '42', key: admissionKey } });
  });
  upstream.get('/api/v1/node', (_req, res) => res.json({ nodes }));
  upstream.post('/api/v1/preauthkey/expire', (req, res) => { expect(req.body.id).toBe('42'); res.json({}); });
  const fault = { deleting: false };
  upstream.delete('/api/v1/node/:id', (req, res) => {
    if (fault.deleting) { res.sendStatus(503); return; }
    const index = nodes.findIndex(node => node.id === req.params.id);
    if (index >= 0) nodes.splice(index, 1);
    res.json({});
  });
  const server = upstream.listen(0, '127.0.0.1');
  return { server, requests, nodes, fault };
}

async function withHeadscale(tags: string[], run: (origin: string, headscale: ReturnType<typeof fakeHeadscale>) => Promise<void>) {
  getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled) VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
  const headscale = fakeHeadscale(tags);
  await new Promise<void>(resolve => headscale.server.once('listening', resolve));
  const upstreamAddress = headscale.server.address();
  if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('missing Headscale fixture address');
  vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
  vi.stubEnv('HUB_HEADSCALE_API_URL', `http://127.0.0.1:${(upstreamAddress as { port: number }).port}`);
  vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', join(dir, 'headscale-token'));
  vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
  vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:engine');
  // The Hub's own tailnet node is fixture scenery here (spec 63 publishes
  // the dial address on every auth-on redeem); pin it via the override so
  // the mutable node table stays about device admissions only.
  vi.stubEnv('HUB_TAILNET_DIAL_URL', 'https://100.64.9.9');
  const app = appWith('key-a');
  try {
    await new Promise<void>(resolve => app.once('listening', resolve));
    const address = app.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    await run(`http://127.0.0.1:${address.port}`, headscale);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
    await new Promise<void>(resolve => headscale.server.close(() => resolve()));
  }
}

const admission = (origin: string, token: string) => fetch(`${origin}${paths.fleet.enrollTailnetKey}`, {
  method: 'POST', headers: { authorization: `Bearer ${token}` },
});
const redeem = (origin: string, token: string, body: Record<string, unknown>) => fetch(`${origin}${paths.fleet.enroll}`, {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify(body),
});

it('declines admission with 404 when the Hub manages no Headscale', async () => {
  getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled) VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
  const app = appWith('key-a');
  try {
    await new Promise<void>(resolve => app.once('listening', resolve));
    const address = app.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const { token } = createFleetEnrollment('key-a');
    const response = await admission(`http://127.0.0.1:${address.port}`, token);
    expect(response.status).toBe(404);
  } finally {
    await new Promise<void>(resolve => app.close(() => resolve()));
  }
});

it('mints the per-owner tagged key, replays it, and redeems only for the joined node address', async () => {
  const ownerTag = fleetOwnerTag('key-a');
  await withHeadscale([ownerTag], async (origin, headscale) => {
    const { id, token } = createFleetEnrollment('key-a');
    expect(ownerTag).toMatch(/^tag:fleet-[a-f0-9]{16}$/);

    const granted = await admission(origin, token);
    expect(granted.status).toBe(200);
    expect(await granted.json()).toEqual({ login_url: 'https://headscale.example.test', key: admissionKey });
    // An unjoined key replays to the same enrollment-token holder verbatim.
    const replay = await admission(origin, token);
    expect(await replay.json()).toEqual({ login_url: 'https://headscale.example.test', key: admissionKey });

    const device = { hostname: 'mac-laptop', platform: 'macOS' };
    expect((await redeem(origin, token, device)).status).toBe(409);
    expect((await redeem(origin, token, { ...device, tailnetAddress: '203.0.113.9' })).status).toBe(409);
    headscale.nodes.push({ id: '12', preAuthKey: { id: '42' }, tags: [ownerTag], ipAddresses: ['100.64.0.9'] });
    expect((await redeem(origin, token, { ...device, tailnetAddress: '100.64.0.8' })).status).toBe(409);
    const enrolled = await redeem(origin, token, { ...device, tailnetAddress: '100.64.0.9' });
    expect(enrolled.status).toBe(200);
    // Spec 63 mode binding: the auth-on redeem response also carries the
    // Hub's tailnet dial address beside the device token.
    expect(await enrolled.json()).toMatchObject({
      device_token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      dial_url: 'https://100.64.9.9',
    });
    // The sealed admission box is consumed with the token; the key id stays
    // on the enrollment row as the unenroll logout handle.
    const row = getDb().prepare('SELECT used_at, device_id, tailnet_key_id, tailnet_key_box, tailnet_key_expires_at FROM fleet_enrollments WHERE id = ?').get(id) as Record<string, unknown>;
    expect(row.used_at).not.toBeNull();
    expect(row.device_id).not.toBeNull();
    expect(row.tailnet_key_id).toBe('42');
    expect(row.tailnet_key_box).toBeNull();
    expect(row.tailnet_key_expires_at).toBeNull();
  });
});

it('retains the retirement through a DB reopen and retries a failed Headscale logout', async () => {
  const ownerTag = fleetOwnerTag('key-a');
  await withHeadscale([ownerTag], async (origin, headscale) => {
    const { token } = createFleetEnrollment('key-a');
    await admission(origin, token);
    headscale.nodes.push({ id: '12', preAuthKey: { id: '42' }, tags: [ownerTag], ipAddresses: ['100.64.0.9'] });
    const enrolled = await redeem(origin, token, { hostname: 'mac-laptop', platform: 'macOS', tailnetAddress: '100.64.0.9' });
    expect(enrolled.status).toBe(200);
    const deviceId = getDb().prepare('SELECT id FROM fleet_devices').get() as { id: string };

    // Graceful retirement: the DELETE sweep lands after the (zero) grace
    // window, so the assertion drains the in-flight sweep first.
    vi.stubEnv('HUB_TAILNET_NODE_GRACE_MS', '0');
    const removed = await fetch(`${origin}${paths.fleet.devices}/${deviceId.id}`, { method: 'DELETE' });
    expect(removed.status).toBe(204);
    const { drainNodeRetirementsForTests } = await import('../src/engineHeadscale');
    headscale.fault.deleting = true;
    await drainNodeRetirementsForTests();
    expect(headscale.nodes).toHaveLength(1);
    closeDbForTests();
    expect(getDb().prepare('SELECT key_id, tag FROM tailnet_node_retirements').get()).toEqual({ key_id: '42', tag: ownerTag });
    headscale.fault.deleting = false;
    getDb().prepare('UPDATE tailnet_node_retirements SET not_before = 0').run();
    await drainNodeRetirementsForTests();
    expect(getDb().prepare('SELECT key_id FROM tailnet_node_retirements').get()).toBeUndefined();
    expect(headscale.requests).toContain('POST /api/v1/preauthkey/expire');
    expect(headscale.requests).toContain('DELETE /api/v1/node/12');
    expect(headscale.nodes).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS c FROM fleet_devices').get()).toEqual({ c: 0 });
  });
});

it('does not invoke device cleanup without an owner match', async () => {
  await withHeadscale([], async origin => {
    const cleanup = vi.spyOn(fleetEnrollments, 'logoutFleetDeviceNode').mockResolvedValue(false);
    try {
      expect((await fetch(`${origin}${paths.fleet.devices}/missing`, { method: 'DELETE' })).status).toBe(404);
      expect(cleanup).not.toHaveBeenCalled();
    } finally { cleanup.mockRestore(); }
  });
});

it('checks the device limit after concurrent dial discovery and preserves the rejected token', async () => {
  const ownerTag = fleetOwnerTag('key-a');
  vi.stubEnv('HUB_MAX_DEVICES_PER_KEY', '1');
  await withHeadscale([ownerTag], async (origin, headscale) => {
    headscale.nodes.push({ id: '12', tags: [ownerTag], ipAddresses: ['100.64.0.9'] });
    const wait = Promise.withResolvers<string>();
    let waiting = 0;
    const dial = vi.spyOn(networkMode, 'resolveHubDialUrl').mockImplementation(() => {
      if (++waiting === 2) wait.resolve('https://100.64.9.9');
      return wait.promise;
    });
    try {
      const tokens = [createFleetEnrollment('key-a').token, createFleetEnrollment('key-a').token];
      const results = await Promise.all(tokens.map(token => redeem(origin, token, { hostname: 'device', platform: 'Linux', tailnetAddress: '100.64.0.9' })));
      expect(results.map(result => result.status).sort()).toEqual([200, 409]);
      expect(await results.find(result => result.status === 409)?.json()).toEqual({ error: 'device_quota_exceeded' });
      expect(getDb().prepare('SELECT COUNT(*) AS c FROM fleet_enrollments WHERE used_at IS NULL').get()).toEqual({ c: 1 });
    } finally { dial.mockRestore(); }
  });
});

it('revoking a pending enrollment retires a node that already joined with it', async () => {
  const ownerTag = fleetOwnerTag('key-a');
  getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled) VALUES ('key-a', 'owner', 'h', 'h', 1, NULL, 1)`).run();
  const headscale = fakeHeadscale([ownerTag]);
  await new Promise<void>(resolve => headscale.server.once('listening', resolve));
  const upstreamAddress = headscale.server.address();
  if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('missing Headscale fixture address');
  vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
  vi.stubEnv('HUB_HEADSCALE_API_URL', `http://127.0.0.1:${(upstreamAddress as { port: number }).port}`);
  vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', join(dir, 'headscale-token'));
  vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
  vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:engine');
  const { id, token } = createFleetEnrollment('key-a');
  const granted = await new Promise<Response>(async resolve => {
    const app = express();
    app.post(paths.fleet.enrollTailnetKey, fleetEnrollTailnetKeyHandler);
    const server = app.listen(0, '127.0.0.1', async () => {
      const address = server.address() as { port: number };
      resolve(await admission(`http://127.0.0.1:${address.port}`, token));
      await new Promise<void>(close => server.close(() => close()));
    });
  });
  expect(granted.status).toBe(200);
  headscale.nodes.push({ id: '12', preAuthKey: { id: '42' }, tags: [ownerTag], ipAddresses: ['100.64.0.9'] });
  expect(await revokeFleetEnrollment('key-a', id)).toBe(true);
  expect(headscale.requests).toContain('DELETE /api/v1/node/12');
  expect(headscale.nodes).toEqual([]);
  await new Promise<void>(resolve => headscale.server.close(() => resolve()));
});
