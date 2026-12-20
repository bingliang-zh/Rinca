import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { engineEnrollHandler, engineEnrollmentStatusHandler, engineTailnetKeyHandler, createEngineEnrollment, revokeEngineEnrollment } from '../src/engineEnroll';
import { engineInstanceConfig } from '../src/engineInstance';

it('replays a saved grant, repairs only an orphaned node, fences a raced commit and retries revoked-node cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'engine-admission-'));
  const secretFile = join(dir, 'headscale-token');
  writeFileSync(secretFile, 'fixture-headscale-management');
  const nodes = new Map<string, string>();
  const removed: string[] = [];
  const expired: string[] = [];
  let nextId = 40;
  let failCleanup = false;
  const key = (id: number) => `fixture-owned-managed-admission-${id}`;
  const fixture = express();
  fixture.use(express.json());
  fixture.post('/api/v1/preauthkey', (_req, res) => { ++nextId; res.json({ preAuthKey: { id: `${nextId}`, key: key(nextId) } }); });
  // A controlled delay here lets a test hold the enrollment inside the
  // address-verification step, the way the retired readiness probe used to.
  let holdNodeLookup = false;
  let nodeLookupEntered = false;
  let releaseNodeLookup = () => undefined as () => void;
  let blockNodeLookup: Promise<void> = Promise.resolve();
  const resetBlock = () => {
    blockNodeLookup = new Promise<void>(resolve => { releaseNodeLookup = () => { resolve(); return () => {}; }; });
  };
  resetBlock();
  fixture.get('/api/v1/node', async (_req, res) => {
    if (holdNodeLookup) { nodeLookupEntered = true; await blockNodeLookup; }
    res.json({ nodes: [...nodes].map(([id, address]) => ({ id, preAuthKey: { id },
      ipAddresses: [address], tags: ['tag:compat'] })) });
  });
  fixture.post('/api/v1/preauthkey/expire', (req, res) => { expired.push(req.body.id); res.json({}); });
  fixture.delete('/api/v1/node/:id', (req, res) => {
    if (failCleanup) { res.sendStatus(503); return; }
    removed.push(req.params.id);
    nodes.delete(req.params.id);
    res.json({});
  });
  fixture.post('/engine/tailnet-key', engineTailnetKeyHandler);
  fixture.post('/engine/enroll', engineEnrollHandler);
  fixture.get('/engine/status', engineEnrollmentStatusHandler);
  const server = fixture.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test server');
    const origin = `http://127.0.0.1:${address.port}`;
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    vi.stubEnv('HUB_HEADSCALE_API_URL', origin);
    vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', secretFile);
    vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
    vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:compat');
    vi.stubEnv('HUB_TAILNET_DIAL_URL', 'https://100.64.9.9');
    vi.stubEnv('HUB_ENGINE_LINK_PORT', '19193');
    const { hubId } = engineInstanceConfig()!;
    const proof = 'p'.repeat(43);
    const { id, token } = createEngineEnrollment('interrupted device');
    nodes.set('777', '100.64.0.77'); // unrelated node even though it carries the same tag
    const claim = (localNode = 'unregistered', continuation = proof, bearer = token) => fetch(`${origin}/engine/tailnet-key`, {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'X-Engine-Continuation': continuation, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubInstanceId: hubId, localNode }),
    });
    expect(await (await claim()).json()).toEqual({ state: 'join', key: key(41) });
    let row = getDb().prepare('SELECT * FROM engine_enrollments WHERE id = ?').get(id);
    expect(JSON.stringify(row)).not.toContain(proof);
    expect(JSON.stringify(row)).not.toContain(key(41));
    expect(await (await claim()).json()).toEqual({ state: 'join', key: key(41) });
    expect((await claim('unregistered', 'q'.repeat(43))).status).toBe(403);
    expect(nextId).toBe(41);
    nodes.set('41', '100.64.0.8');
    expect(await (await claim('persisted')).json()).toEqual({ state: 'joined', addresses: ['100.64.0.8'] });
    expect(removed).toEqual([]);

    let receipt = '';
    const enroll = (ip: string) => fetch(`${origin}/engine/enroll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Engine-Continuation': proof },
      // Managed devices present no inbound credentials (spec 63).
      body: JSON.stringify({ token, hostname: 'Spark', platform: 'Linux', profile: 'spark', hubInstanceId: hubId,
        dataPlane: { baseUrl: `http://${ip}:8192`, token: 'd'.repeat(43) } }),
    }).then(async (response) => {
      if (response.ok) receipt = (await response.clone().json()).device_token;
      return response;
    });
    holdNodeLookup = true;
    const staleCommit = enroll('100.64.0.8');
    while (!nodeLookupEntered) await new Promise<void>(resolve => setTimeout(resolve, 5));
    holdNodeLookup = false;
    try {
      expect(await (await claim()).json()).toEqual({ state: 'join', key: key(42) });
      expect(removed).toEqual(['41']);
      expect(expired).toEqual(['41']);
      expect(nodes.has('777')).toBe(true);
    } finally { releaseNodeLookup(); }
    // The admission moved underneath the in-flight enrollment: the address is
    // no longer bound to this enrollment's key, so the Hub refuses the commit.
    expect((await staleCommit).status).toBe(409);
    expect(getDb().prepare('SELECT id FROM self_host_endpoints').all()).toEqual([]);

    nodes.set('42', '100.64.0.9');
    expect((await enroll('100.64.0.9')).status).toBe(200);
    row = getDb().prepare('SELECT continuation_token_hash, tailnet_key_box FROM engine_enrollments WHERE id = ?').get(id);
    expect(row).toEqual({ continuation_token_hash: null, tailnet_key_box: null });
    // Graceful retirement (retireDeviceNode): the synchronous fence is the
    // key expiry — a failed delete sweep never revives the row, so revoke
    // succeeds and the node sweep retries in the background.
    vi.stubEnv('HUB_TAILNET_NODE_GRACE_MS', '0');
    failCleanup = true;
    expect(await revokeEngineEnrollment(id)).toBe(true);
    const status = () => fetch(`${origin}/engine/status`, { headers: { Authorization: `Bearer ${receipt}` } });
    expect((await status()).status).toBe(401);
    expect((await claim()).status).toBe(401);
    expect(getDb().prepare('SELECT id FROM self_host_endpoints').all()).toEqual([]);
    failCleanup = false;
    const { drainNodeRetirementsForTests } = await import('../src/engineHeadscale');
    await drainNodeRetirementsForTests();
    expect(removed).toEqual(['41', '42']);
    expect([...nodes.keys()]).toEqual(['777']);

    const stale = createEngineEnrollment('expired');
    getDb().prepare('UPDATE engine_enrollments SET created_at = 1 WHERE id = ?').run(stale.id);
    expect((await claim('unregistered', proof, stale.token)).status).toBe(401);
    expect(nextId).toBe(42);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.resetAllMocks();
    closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
