import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { engineContextHandler, engineBinaryHandler, engineEnrollmentEvents, engineEnrollmentStatusHandler, engineEnrollHandler, engineEnrollScriptHandler, engineServicesDocsHandler, engineTailnetKeyHandler, createEngineEnrollment, listEngineEnrollments, revokeEngineEnrollment } from '../src/engineEnroll';
import { authenticateFleetDevice } from '../src/fleetDevices';
import { engineInstanceConfig, hubInstanceIdentity } from '../src/engineInstance';
import * as engineHeadscale from '../src/engineHeadscale';
import { getSelfHostEndpointRecord, listSelfHostEndpoints } from '../src/selfHostEndpoints';
import { getHardwareTopology, resetHardwareMonitorConfigForTests } from '../src/hardwareMonitor';
import { getHardwareControlStatus, resetHardwareControlConfigForTests, startServiceOperation } from '../src/hardwareControl';


let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'engine-enroll-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  // Spec 63 mode binding: the suite drives auth-on Hubs by default (the
  // production default mode); the auth-off suites stub TRUSTED_LAN_MODE=1.
  vi.stubEnv('TRUSTED_LAN_MODE', '0');
  // A complete Headscale makes every test Hub an auth-on Hub: admissions
  // run the continuation protocol and redeems publish the dial address.
  // One Headscale in this suite, one fake node, every test.
  writeFileSync(join(dir, 'headscale.token'), 'fixture-management-token\n', { mode: 0o600 });
  vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
  vi.stubEnv('HUB_HEADSCALE_API_URL', 'http://127.0.0.1:1');
  vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', join(dir, 'headscale.token'));
  vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
  vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:preview-compat');
  vi.stubEnv('HUB_TAILNET_DIAL_URL', 'http://100.64.9.9');
  // Admission issuance and node ownership default to the healthy shape; the
  // one test that inspects the raw Headscale wire protocol overrides these
  // with its own upstream and its own spies.
  vi.spyOn(engineHeadscale, 'issueAdmissionKey').mockResolvedValue({ id: '42', key: 'a'.repeat(43) });
  vi.spyOn(engineHeadscale, 'admissionKeyNodeAddresses').mockResolvedValue(['100.64.0.9']);
  vi.spyOn(engineHeadscale, 'admissionKeyOwnsAddress').mockResolvedValue(true);
  vi.spyOn(engineHeadscale, 'revokeAdmissionKey').mockResolvedValue(undefined as never);
  vi.spyOn(engineHeadscale, 'expireAdmissionKey').mockResolvedValue(undefined as never);
  vi.spyOn(engineHeadscale, 'retireDeviceNode').mockResolvedValue(undefined as never);
});
afterEach(() => { resetHardwareMonitorConfigForTests(); resetHardwareControlConfigForTests(); vi.resetAllMocks(); closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

async function withEnroll(run: (enroll: (token: string, baseUrl?: string, profile?: string | null, proof?: string) => Promise<Response>, origin: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.post('/engine/enroll', engineEnrollHandler);
  app.get(['/enroll.sh', '/enroll.ps1'], engineEnrollScriptHandler);
  app.post('/engine/enroll/context', engineContextHandler);
  app.get('/engine/services/:file', engineServicesDocsHandler);
  app.get('/engine/binary', engineBinaryHandler);
  app.get('/engine/status', engineEnrollmentStatusHandler);
  app.post('/engine/status', engineEnrollmentStatusHandler);
  app.post('/engine/tailnet-key', engineTailnetKeyHandler);
  app.get('/enrollment-events', engineEnrollmentEvents);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: String(error) });
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const origin = `http://127.0.0.1:${address.port}`;
    // A device mints its admission once, then redeems (possibly replaying a
    // lost reply with the same proof); the harness mirrors that order.
    const admitted = new Set<string>();
    await run(async (token, baseUrl = 'http://100.64.0.9:8192', profile = 'rebecca', proof = 'c'.repeat(43)) => {
      // An auth-on device redeems through the continuation protocol (spec 63):
      // mint the admission with a continuation proof, then present the proof
      // and the Hub instance id at redeem. An auth-off device skips the
      // admission step entirely. Tests that stand for a different caller
      // pass their own proof.
      const authOn = process.env.TRUSTED_LAN_MODE !== '1';
      if (authOn && profile !== null && !admitted.has(token)) {
        const mint = await fetch(`${origin}/engine/tailnet-key`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Engine-Continuation': proof },
          body: JSON.stringify({ hubInstanceId: hubInstanceIdentity(), localNode: 'unregistered' }),
        });
        if (!mint.ok) return mint;
        admitted.add(token);
      }
      return fetch(`${origin}/engine/enroll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authOn && profile !== null ? { 'X-Engine-Continuation': proof } : {}) },
        body: JSON.stringify({ token, hostname: 'same-host', platform: 'Linux', profile,
          ...(authOn && profile !== null ? { hubInstanceId: hubInstanceIdentity() } : {}),
          ...(profile === null ? {} : { dataPlane: { baseUrl, token: 'a'.repeat(64) } }) }),
      });
    }, origin);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

it('serves the services skill, schema, and example without an enrollment token, but no private files', async () => {
  await withEnroll(async (_enroll, origin) => {
    const base = `${origin}/engine/services`;
    const skill = await fetch(`${base}/SKILL.md`);
    expect(skill.status).toBe(200);
    expect(skill.headers.get('content-type')).toContain('text/plain');
    const instructions = await skill.text();
    expect(instructions).toContain('$HOME/.rinca/engine/engine-services.json');
    expect(instructions).toContain('folder to search for engines and other services? [y/N]');
    const schema = await fetch(`${base}/config.schema.json`);
    expect(schema.status).toBe(200);
    expect(await schema.json()).toMatchObject({ type: 'object', required: ['version'],
      properties: { deviceName: { type: 'string' }, services: { type: 'array' } } });
    const exampleName = 'config.systemd-docker.example.json';
    expect(instructions).toContain(`(${exampleName})`);
    const example = await fetch(`${base}/${exampleName}`);
    expect(example.status).toBe(200);
    expect(example.headers.get('content-type')).toContain('application/json');
    expect(await example.json()).toMatchObject({ version: 1, services: expect.arrayContaining([
      expect.objectContaining({ id: 'basalt-qwen38-flash-next', isLlm: true }),
      expect.objectContaining({ id: 'comfyui', commands: expect.objectContaining({ start: 'docker start comfyui' }) }),
    ]) });
    const strata = 'config.windows-strata.example.json';
    expect(instructions).toContain(`(${strata})`);
    expect(await (await fetch(`${base}/${strata}`)).json()).toMatchObject({ version: 1, services: [{
      id: 'strata', name: 'Strata NemoChonk 95B (Windows)', isLlm: true, endpoint: 'http://127.0.0.1:47831',
      commands: { status: expect.stringContaining("-contains 'nemochonk-compact'") },
    }] });
    expect((await fetch(`${base}/engine-services.json`)).status).toBe(404);
    expect((await fetch(`${base}/..%2Fenroll.sh`)).status).toBe(404);
  });
});

it('keeps same-host Hub registrations independent without creating a Fleet device', async () => {
  await withEnroll(async (enroll, origin) => {
    const status = (token: string) => fetch(`${origin}/engine/status`, { headers: { Authorization: `Bearer ${token}` } });
    const one = createEngineEnrollment('one');
    const two = createEngineEnrollment('two');
    const credentials = await Promise.all([one, two].map(async ({ token }) => {
      const response = await enroll(token);
      expect(response.status).toBe(200);
      return (await response.json()).device_token as string;
    }));
    expect(one.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await enroll(one.token)).status).toBe(401);
    expect(getDb().prepare('SELECT token_hash FROM engine_enrollments WHERE id = ?').get(one.id))
      .toEqual({ token_hash: `used:${one.id}` });
    expect((await enroll(one.token, undefined, 'rebecca', 'z'.repeat(43))).status).toBe(401);
    expect(getDb().prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(authenticateFleetDevice(credentials[0])).toBeNull();
    expect((await status(one.token)).status).toBe(401);
    expect((await status('a'.repeat(64))).status).toBe(401);
    expect((await status(credentials[0])).status).toBe(204);
    const proof = createHmac('sha256', createHash('sha256').update(credentials[0]).digest())
      .update(`engine-retire:${hubInstanceIdentity()}:${one.id}:${two.id}`).digest('hex');
    const retire = (credential: string, fingerprint = proof) => fetch(`${origin}/engine/status`, {
      method: 'POST', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: one.id, hubInstanceId: hubInstanceIdentity(), enrollmentId: two.id, fingerprint }),
    });
    expect((await retire(credentials[1], '0'.repeat(64))).status).toBe(409);
    expect((await retire(credentials[0])).status).toBe(409);
    expect((await status(credentials[0])).status).toBe(204);
    expect((await retire(credentials[1])).status).toBe(204);
    expect((await retire(credentials[1])).status).toBe(204);
    expect((await status(credentials[0])).status).toBe(401);
    expect((await status(credentials[1])).status).toBe(204);
    expect(listEngineEnrollments().map(({ id }) => id)).toEqual([two.id]);
    expect(getDb().prepare('SELECT id, api_key FROM self_host_endpoints').all())
      .toEqual([{ id: `engine:${two.id}`, api_key: 'a'.repeat(64) }]);
    const pending = createEngineEnrollment('unused');
    expect(await revokeEngineEnrollment(pending.id)).toBe(true);
    expect((await enroll(pending.token)).status).toBe(401);
  });
});

it('records only the device-reported profile, without requiring a Hub-side catalog entry', async () => {
  await withEnroll(async (enroll) => {
    const { token } = createEngineEnrollment('unrelated to profile');
    expect(listEngineEnrollments()[0]).toMatchObject({ deviceName: null, profile: null, usedAt: null });
    expect((await enroll(token, undefined, null)).status).toBe(400);
    expect((await enroll(token, undefined, 'next-device')).status).toBe(200);
    expect(listEngineEnrollments()[0]).toMatchObject({ deviceName: 'same-host', profile: 'next-device' });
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
  const { id } = createEngineEnrollment('override');
  const db = getDb();
  db.prepare(`UPDATE engine_enrollments SET used_at = 1, device_id = id WHERE id = ?`).run(id);
  db.prepare(`INSERT INTO engine_devices (id, enrollment_id, name, platform, token_hash, hardware_origin)
    VALUES (?, ?, 'New name', 'Linux', 'override-hash', 'http://100.64.0.9:8192')`).run(id, id);
  db.prepare(`INSERT INTO self_host_endpoints(id, name, base_url, enabled, created_at, updated_at)
    VALUES (?, 'Compat', 'http://100.64.0.9:8192', 1, 1, 1)`).run(`engine:${id}`);
  expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: 'spark2', label: 'Existing Spark', groupId: 'rack' })]);
  expect(getHardwareTopology().endpoints).toEqual([expect.objectContaining({ id: `engine:${id}`, targetIds: ['spark2'] })]);
  expect((await getHardwareControlStatus()).targets).toEqual([]);
  await expect(startServiceOperation('spark2', { id: 'glm', action: 'start' })).rejects.toMatchObject({ message: 'hardware_control_target_not_found' });
  expect(await revokeEngineEnrollment(id)).toBe(true);
  expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: 'spark2', label: 'Existing Spark' })]);
  expect(getHardwareTopology().endpoints).toEqual([]);
  expect((await getHardwareControlStatus()).targets).toEqual([expect.objectContaining({ targetId: 'spark2' })]);
  expect(readFileSync(path, 'utf8')).toBe(config);
});

it('pushes enrollment snapshots on connect and revoke without revealing secrets', async () => {
  await withEnroll(async (_enroll, origin) => {
    const { id, token } = createEngineEnrollment('device');
    const response = await fetch(`${origin}/enrollment-events`);
    const events = response.body!.getReader();
    try {
      const decode = new TextDecoder();
      const initial = decode.decode((await events.read()).value);
      expect(initial).toContain(id);
      expect(initial).not.toContain(token);
      expect(await revokeEngineEnrollment(id)).toBe(true);
      expect(decode.decode((await events.read()).value)).toBe('data: {"enabled":true,"enrollments":[]}\n\n');
    } finally {
      await events.cancel();
    }
  });
});

it('keeps downloads public but consumes enrollment authorization permanently', async () => {
  mkdirSync(join(dir, 'hub-engine-daemon'));
  writeFileSync(join(dir, 'hub-engine-daemon', 'hub-engine-daemon-linux-arm64'), 'binary fixture');
  await withEnroll(async (enroll, origin) => {
    const { id, token } = createEngineEnrollment('device');
    const script = `${origin}/enroll.sh`;
    const binary = `${origin}/engine/binary?arch=arm64`;
    const context = () => fetch(`${origin}/engine/enroll/context`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect(await (await context()).json()).toMatchObject({ enrollmentId: id });
    const downloaded = await fetch(script);
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get('cache-control')).toBe('no-store');
    expect(await downloaded.text()).toContain(`HUB_ENGINE_HUB_URL='${origin}'`);
    expect(await (await fetch(binary)).text()).toBe('binary fixture');
    expect((await enroll(token)).status).toBe(200);
    expect((await context()).status).toBe(401);
    const resumed = await fetch(`${origin}/engine/tailnet-key`, {
      method: 'POST', headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        'X-Engine-Continuation': 'c'.repeat(43),
      }, body: JSON.stringify({ hubInstanceId: hubInstanceIdentity(), localNode: 'persisted' }),
    });
    expect(resumed.status).toBe(401);
    const stranger = await fetch(`${origin}/engine/tailnet-key`, {
      method: 'POST', headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        'X-Engine-Continuation': 'z'.repeat(43),
      }, body: JSON.stringify({ hubInstanceId: hubInstanceIdentity(), localNode: 'persisted' }),
    });
    expect(stranger.status).toBe(401);
    expect((await fetch(script)).status).toBe(200);
    expect((await fetch(binary)).status).toBe(200);
    await revokeEngineEnrollment(id);
    expect((await fetch(script)).status).toBe(200);
    expect((await fetch(binary)).status).toBe(200);
  });
});

it('serves the compressed daemon artifact and supports resumable byte ranges', async () => {
  const artifact = Buffer.from('managed daemon binary fixture');
  const binaryPath = join(dir, 'hub-engine-daemon', 'hub-engine-daemon-linux-amd64');
  mkdirSync(join(dir, 'hub-engine-daemon'));
  writeFileSync(binaryPath, artifact);
  writeFileSync(`${binaryPath}.gz`, gzipSync(artifact));
  await withEnroll(async (_enroll, origin) => {
    const { token } = createEngineEnrollment('device');
    const url = `${origin}/engine/binary?arch=amd64`;
    const head = await fetch(url, { method: 'HEAD' });
    expect(head.status).toBe(200);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/gzip');
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(gunzipSync(bytes)).toEqual(artifact);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(head.headers.get('x-engine-artifact-sha256')).toBe(digest);
    expect(response.headers.get('x-engine-artifact-sha256')).toBe(digest);
    const partial = await fetch(url, { headers: { Range: 'bytes=0-9' } });
    expect(partial.status).toBe(206);
    expect((await partial.arrayBuffer()).byteLength).toBe(10);
    const update = gzipSync(Buffer.from('different release'));
    writeFileSync(`${binaryPath}.gz`, update);
    const updated = await fetch(url, { method: 'HEAD' });
    expect(updated.headers.get('x-engine-artifact-sha256')).toBe(createHash('sha256').update(update).digest('hex'));
  });
});

it('rolls back registration and restores the token if endpoint insertion fails', async () => {
  await withEnroll(async (enroll) => {
    const { token } = createEngineEnrollment('device');
    const db = getDb();
    db.exec(`CREATE TRIGGER fail_endpoint BEFORE INSERT ON self_host_endpoints BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
    expect((await enroll(token)).status).toBe(500);
    expect(db.prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(listEngineEnrollments()[0].usedAt).toBeNull();
    db.exec('DROP TRIGGER fail_endpoint');
    const simultaneous = await Promise.all([enroll(token), enroll(token)]);
    expect(simultaneous.map(({ status }) => status).sort()).toEqual([200, 401]);
    expect(db.prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
    expect(listEngineEnrollments()[0].usedAt).not.toBeNull();
  });
});

it('uses the same ownerless enrollment in authenticated mode without allowing non-tailnet endpoints', async () => {
  await withEnroll(async (enroll, origin) => {
    const { token } = createEngineEnrollment('device');
    expect((await fetch(`${origin}/enroll.sh`)).status).toBe(200);
    expect((await enroll(token, 'http://127.0.0.1:8192')).status).toBe(400);
    expect((await enroll(token)).status).toBe(200);
    expect(getDb().prepare('SELECT id FROM api_keys').all()).toEqual([]);
    expect(getDb().prepare('SELECT id FROM fleet_devices').all()).toEqual([]);
  });
});

it('issues one private Headscale key per admission, binds enrollment to its node and revokes only that node', async () => {
  // This is the wire-protocol test: restore the real Headscale client on
  // its own fixture upstream instead of the suite-wide mocks.
  vi.mocked(engineHeadscale.issueAdmissionKey).mockRestore();
  vi.mocked(engineHeadscale.admissionKeyNodeAddresses).mockRestore();
  vi.mocked(engineHeadscale.admissionKeyOwnsAddress).mockRestore();
  vi.mocked(engineHeadscale.revokeAdmissionKey).mockRestore();
  vi.mocked(engineHeadscale.retireDeviceNode).mockRestore();
  // The retirement sweep is synchronous-ish for the wire test: zero grace,
  // and the assertions below wait for the in-flight sweep to land.
  vi.stubEnv('HUB_TAILNET_NODE_GRACE_MS', '0');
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
    // The key's node reappears with a fresh admission: an issued key is the
    // ownership promise the redeem step verifies.
    if (!liveNodes.some(node => node.id === '12')) {
      liveNodes.push({ id: '12', preAuthKey: { id: '42' }, tags: ['tag:preview-compat'], ipAddresses: ['100.64.0.9'] });
    }
    res.json({ preAuthKey: { id: '42', key: joinKey } });
  });
  const liveNodes = [
    { id: '10', name: 'compat-retired', preAuthKey: { id: '40' }, tags: ['tag:preview-hub'], ipAddresses: ['100.64.0.4'] },
    { id: '12', preAuthKey: { id: '42' }, tags: ['tag:preview-compat'], ipAddresses: ['100.64.0.9'] },
  ];
  upstream.get('/api/v1/node', (_req, res) => res.json({ nodes: liveNodes }));
  upstream.post('/api/v1/preauthkey/expire', (req, res) => { expect(req.body.id).toBe('42'); res.json({}); });
  upstream.delete('/api/v1/node/12', (_req, res) => {
    liveNodes.splice(liveNodes.findIndex(node => node.id === '12'), 1);
    res.json({});
  });
  const server = upstream.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing Headscale test address');
    vi.stubEnv('HUB_HEADSCALE_API_URL', `http://127.0.0.1:${address.port}`);
    vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', secretFile);
    vi.stubEnv('HUB_TAILNET_DIAL_URL', undefined);
    vi.stubEnv('HUB_HEADSCALE_HUB_TAG', 'tag:preview-hub');
    await withEnroll(async (_enroll, origin) => {
      const hubId = hubInstanceIdentity();
      const hubNode = { id: '11', name: `compat-${hubId}`, preAuthKey: { id: '41' }, tags: ['tag:preview-hub'], ipAddresses: ['100.64.0.5'] };
      liveNodes.push(hubNode);
      const { id, token } = createEngineEnrollment('device');
      // Spec 63 mode binding: every auth-on installer is the pairing
      // installer — embedded node, continuation protocol, with or without a
      // local Hub bridge.
      const ctx = await fetch(`${origin}/engine/enroll/context`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
      expect(await ctx.json()).toEqual({ loginUrl: 'https://headscale.example.test', hubInstanceId: hubId, enrollmentId: id });
      const script = await (await fetch(`${origin}/enroll.sh`)).text();
      expect(script).not.toContain(management);
      expect(script).not.toContain(token);
      const proof = 'p'.repeat(43);
      const mint = (credential: string, continuation = proof, localNode = 'unregistered') => fetch(`${origin}/engine/tailnet-key`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json', 'X-Engine-Continuation': continuation },
        body: JSON.stringify({ hubInstanceId: hubId, localNode }),
      });
      const redeem = (body: Record<string, unknown>, continuation?: string) => fetch(`${origin}/engine/enroll`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(continuation ? { 'X-Engine-Continuation': continuation } : {}) },
        body: JSON.stringify({ token, hostname: 'Fresh Spark', platform: 'Linux',
          dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) }, hubInstanceId: hubId, ...body }),
      });
      // A redeem before any admission: the joined node is unverifiable.
      expect((await redeem({})).status).toBe(409);
      expect((await mint('wrong')).status).toBe(401);
      const minted = await Promise.all([mint(token), mint(token, 'q'.repeat(43))]);
      expect(minted.map(reply => reply.status).sort()).toEqual([200, 409]);
      expect(await minted.find(reply => reply.ok)!.json()).toEqual({ state: 'join', key: joinKey });
      // A declared address the admission's node does not own is refused
      // without consuming the token.
      expect((await redeem({ dataPlane: { baseUrl: 'http://100.64.0.1:8192', token: 'a'.repeat(64) } }, proof)).status).toBe(409);
      // Inbound monitor/control credentials are retired: presenting any
      // hardware body is now a contract error (spec 63).
      expect((await redeem({ hardware: { monitorToken: 'm'.repeat(64) } }, proof)).status).toBe(400);
      expect((await redeem({ registrationReceipt: 'r'.repeat(43) }, proof)).status).toBe(400);
      const accepted = await redeem({}, proof);
      expect(accepted.status).toBe(200);
      const issued = await accepted.json() as { device_token: string; dial_url: string };
      expect(issued.device_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(issued.dial_url).toBe('http://100.64.0.5');
      expect(issued).toMatchObject({ dial_peer: { name: `compat-${hubId}`, tag: 'tag:preview-hub' } });
      // Auth-on redeems seal the token to the continuation holder: a lost
      // reply replays the same device token and dial address (spec 63).
      expect((await redeem({}, proof)).status).toBe(401);
      const replay = await redeem({ token: undefined, recoveryId: id }, proof);
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(issued);
      liveNodes.splice(liveNodes.indexOf(hubNode), 1);
      const noHub = await redeem({ token: undefined, recoveryId: id }, proof);
      expect(noHub.status).toBe(503);
      await expect(noHub.json()).resolves.toEqual({ error: 'hub_dial_address_unavailable' });
      liveNodes.push(hubNode);
      const deviceToken = issued.device_token;
      expect((await redeem({}, 'q'.repeat(43))).status).toBe(401);
      expect((await redeem({})).status).toBe(401);
      expect((await fetch(`${origin}/engine/status`, { headers: { Authorization: `Bearer ${deviceToken}` } })).status).toBe(204);
      expect(JSON.stringify(listEngineEnrollments())).not.toContain(deviceToken);
      expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: `engine-${id}`, label: 'Fresh Spark' })]);
      expect(getHardwareTopology().endpoints).toEqual([expect.objectContaining({ id: `engine:${id}`, targetIds: [`engine-${id}`] })]);
      // A consumed enrollment issues no further admission.
      expect((await mint(token)).status).toBe(401);
      expect(await revokeEngineEnrollment(id)).toBe(true);
      expect(getHardwareTopology().targets).toEqual([]);
      // Graceful retirement: expiry fenced the node synchronously; the
      // delete sweep runs after the (zero) grace window.
      await engineHeadscale.drainNodeRetirementsForTests();
      expect(requests.filter(line => line.startsWith('DELETE'))).toEqual(['DELETE /api/v1/node/12']);

      // A local Hub bridge rewrites the stored origin to the bridge; the
      // raw tailnet origin stays what the device declared (spec 63).
      vi.stubEnv('HUB_ENGINE_LINK_PORT', '19193');
      const link = engineInstanceConfig()!;
      expect(engineInstanceConfig()).toEqual(link);
      const managed = createEngineEnrollment('bridged pairing');
      expect((await mint(managed.token)).status).toBe(200);
      const finalized = await fetch(`${origin}/engine/enroll`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'X-Engine-Continuation': proof },
        body: JSON.stringify({ token: managed.token, hostname: 'Bridged Spark', platform: 'Linux', profile: 'spark',
          dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) }, hubInstanceId: link.hubId }),
      });
      expect(finalized.status).toBe(200);
      const linked = `http://127.0.0.1:${link.port}/__engine_link/${link.hubId}/100.64.0.9`;
      expect(getSelfHostEndpointRecord(`engine:${managed.id}`)?.baseUrl).toBe(linked);
      expect(listSelfHostEndpoints()).toEqual([expect.objectContaining({ id: `engine:${managed.id}`, baseUrl: 'http://100.64.0.9:8192' })]);
      vi.stubEnv('HUB_ENGINE_LINK_PORT', '');
      expect(() => getSelfHostEndpointRecord(`engine:${managed.id}`)).toThrow('engine_link_unavailable');
    });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});


it('enrolls a monitor-only device on an auth-on Hub with no data plane at all', async () => {
  // Spec 63 mode binding: monitorOnly omits the data plane on any network —
  // no base URL, no data token, no self-host endpoint — while the hardware
  // snapshot surface still enrolls and dials. The joined node is still
  // verified through the admission.
  const pending = createEngineEnrollment('worker');
  await withEnroll(async (_enroll, origin) => {
    const proof = 'c'.repeat(43);
    expect((await fetch(`${origin}/engine/tailnet-key`, {
      method: 'POST', headers: { Authorization: `Bearer ${pending.token}`, 'Content-Type': 'application/json', 'X-Engine-Continuation': proof },
      body: JSON.stringify({ hubInstanceId: hubInstanceIdentity(), localNode: 'unregistered' }),
    })).status).toBe(200);
    const redeem = (body: Record<string, unknown>) => fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Engine-Continuation': proof },
      body: JSON.stringify({ token: pending.token, hostname: 'spark worker', platform: 'Linux', profile: 'spark',
        hubInstanceId: hubInstanceIdentity(), ...body }),
    });
    const response = await redeem({ monitorOnly: true });
    expect(response.status).toBe(200);
    expect(listEngineEnrollments()[0]).toMatchObject({ deviceName: 'spark worker', profile: 'spark', usedAt: expect.any(Number) });
    expect(getSelfHostEndpointRecord(`engine:${pending.id}`)).toBeNull();
    expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: `engine-${pending.id}` })]);
    // Presenting a data plane alongside monitorOnly is a contract error.
    const extra = createEngineEnrollment('contradictory worker');
    expect((await fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: extra.token, hostname: 'contradictory worker', platform: 'Linux', profile: 'spark',
        monitorOnly: true, dataPlane: { baseUrl: 'http://100.64.0.10:8192', token: 'a'.repeat(64) } }),
    })).status).toBe(400);
  });
});

it('binds a LAN data plane on an auth-off Hub and rejects non-LAN shapes', async () => {
  // Spec 63: auth-off engines declare a reachable LAN IPv4; the Hub checks
  // the address shape, and an auth-off Hub runs zero tailnet, so a CGNAT
  // address there is not a device that skipped admission — it is wrong.
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
  const lan = createEngineEnrollment('lan engine');
  const publicIp = createEngineEnrollment('public engine');
  const cgnat = createEngineEnrollment('stale tailnet engine');
  await withEnroll(async (enroll, origin) => {
    const send = (token: string, baseUrl: string) => fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, hostname: 'engine', platform: 'Linux', profile: 'rebecca',
        dataPlane: { baseUrl, token: 'a'.repeat(64) } }),
    });
    expect((await send(lan.token, 'http://192.168.7.30:8192')).status).toBe(200);
    expect(getSelfHostEndpointRecord(`engine:${lan.id}`)?.baseUrl).toBe('http://192.168.7.30:8192');
    expect((await send(publicIp.token, 'http://8.8.8.8:8192')).status).toBe(400);
    expect((await send(cgnat.token, 'http://100.64.0.9:8192')).status).toBe(400);
  });
});

it('replays a committed LAN enrollment only to the installer holding its original proof', async () => {
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
  const { id, token } = createEngineEnrollment('lan retry');
  const proof = 'c'.repeat(43);
  await withEnroll(async (_enroll, origin) => {
    const submit = (continuation: string) => fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Engine-Continuation': continuation },
      body: JSON.stringify({ token, hostname: 'engine', platform: 'Linux', profile: 'rebecca',
        dataPlane: { baseUrl: 'http://192.168.7.30:8192', token: 'a'.repeat(64) } }),
    });
    expect((await submit(token)).status).toBe(400);
    const initial = await submit(proof);
    expect(initial.status).toBe(200);
    expect((await fetch(`${origin}/enroll.sh`)).status).toBe(200);
    expect((await submit('')).status).toBe(401);
    expect((await submit('z'.repeat(43))).status).toBe(401);
    expect((await submit(proof)).status).toBe(401);
    const recover = (key: string) => fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'X-Engine-Continuation': key },
      body: JSON.stringify({ recoveryId: id }),
    });
    expect((await recover('x'.repeat(43))).status).toBe(401);
    const retry = await recover(proof);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(await initial.json());
    expect(getDb().prepare('SELECT count(*) AS n FROM engine_devices').get()).toEqual({ n: 1 });
    await revokeEngineEnrollment(id);
    expect((await recover(proof)).status).toBe(401);
  });
});

it.each([['darwin', 'macOS'], ['windows', 'Windows']])('serves and enrolls %s without falling back to Linux', async (os, platform) => {
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
  const { token, id } = createEngineEnrollment('desktop');
  mkdirSync(join(dir, 'hub-engine-daemon'), { recursive: true });
  writeFileSync(join(dir, 'hub-engine-daemon', `hub-engine-daemon-${os}-arm64${os === 'windows' ? '.exe' : ''}`), os);
  await withEnroll(async (_, origin) => {
    const binary = `${origin}/engine/binary?arch=arm64&os=`;
    expect((await fetch(binary + 'unknown')).status).toBe(400);
    expect(await (await fetch(binary + os)).text()).toBe(os);
    const script = await (await fetch(`${origin}/enroll.${os === 'windows' ? 'ps1' : 'sh'}`)).text();
    expect(script).not.toMatch(/Read-Host|Device (usage:|profile \(|name \[)|HUB_ENGINE_(HOST|STATIC_PROFILE)/i);
    expect(script).toContain(`os=${os}`);
    expect(script).toContain(os === 'windows' ? 'Register-ScheduledTask' : 'launchctl');
    const response = await fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, hostname: 'desktop', platform, monitorOnly: true }),
    });
    expect(response.status).toBe(200);
    expect(getDb().prepare('SELECT platform FROM engine_devices WHERE enrollment_id=?').get(id)).toEqual({ platform });
  });
});

it('enrolls a monitor-only device on an auth-off Hub without any data plane', async () => {
  vi.stubEnv('TRUSTED_LAN_MODE', '1');
  const pending = createEngineEnrollment('lan worker');
  await withEnroll(async (enroll, origin) => {
    const response = await fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: pending.token, hostname: 'lan worker', platform: 'Linux', profile: 'spark', monitorOnly: true }),
    });
    expect(response.status).toBe(200);
    expect(getSelfHostEndpointRecord(`engine:${pending.id}`)).toBeNull();
    expect(getHardwareTopology().targets).toEqual([expect.objectContaining({ id: `engine-${pending.id}` })]);
  });
});
