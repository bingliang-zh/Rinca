import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { compatEnrollHandler, compatEnrollmentStatusHandler, compatTailnetKeyHandler, createCompatEnrollment, revokeCompatEnrollment } from '../src/compatEnroll';
import { compatLinkConfig } from '../src/compatLink';
import { verifyCompatReadiness } from '../src/compatReadiness';

vi.mock('../src/compatReadiness', () => ({ verifyCompatReadiness: vi.fn() }));

it('replays a saved grant, repairs only an orphaned node, fences a raced commit and retries revoked-node cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'compat-admission-'));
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
  fixture.get('/api/v1/node', (_req, res) => res.json({ nodes: [...nodes].map(([id, address]) => ({ id, preAuthKey: { id },
    ipAddresses: [address], tags: ['tag:compat'] })) }));
  fixture.post('/api/v1/preauthkey/expire', (req, res) => { expired.push(req.body.id); res.json({}); });
  fixture.delete('/api/v1/node/:id', (req, res) => {
    if (failCleanup) { res.sendStatus(503); return; }
    removed.push(req.params.id);
    nodes.delete(req.params.id);
    res.json({});
  });
  fixture.post('/device-compat/tailnet-key', compatTailnetKeyHandler);
  fixture.post('/device-compat/enroll', compatEnrollHandler);
  fixture.get('/device-compat/status', compatEnrollmentStatusHandler);
  const server = fixture.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test server');
    const origin = `http://127.0.0.1:${address.port}`;
    vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_API_URL', origin);
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TOKEN_FILE', secretFile);
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_USER_ID', '7');
    vi.stubEnv('DEVICE_COMPAT_HEADSCALE_TAG', 'tag:compat');
    vi.stubEnv('DEVICE_COMPAT_LINK_PORT', '19193');
    const { hubId } = compatLinkConfig()!;
    const proof = 'p'.repeat(43);
    const { id, token } = createCompatEnrollment('interrupted device');
    nodes.set('777', '100.64.0.77'); // unrelated node even though it carries the same tag
    const claim = (localNode = 'unregistered', continuation = proof, bearer = token) => fetch(`${origin}/device-compat/tailnet-key`, {
      method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'X-Compat-Continuation': continuation, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hubInstanceId: hubId, localNode }),
    });
    expect(await (await claim()).json()).toEqual({ state: 'join', key: key(41) });
    let row = getDb().prepare('SELECT * FROM device_compat_enrollments WHERE id = ?').get(id);
    expect(JSON.stringify(row)).not.toContain(proof);
    expect(JSON.stringify(row)).not.toContain(key(41));
    expect(await (await claim()).json()).toEqual({ state: 'join', key: key(41) });
    expect((await claim('unregistered', 'q'.repeat(43))).status).toBe(403);
    expect(nextId).toBe(41);
    nodes.set('41', '100.64.0.8');
    expect(await (await claim('persisted')).json()).toEqual({ state: 'joined', addresses: ['100.64.0.8'] });
    expect(removed).toEqual([]);

    const receipt = 'r'.repeat(43);
    const enroll = (ip: string) => fetch(`${origin}/device-compat/enroll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Compat-Continuation': proof },
      body: JSON.stringify({ token, hostname: 'Spark', platform: 'Linux', profile: 'spark', hubInstanceId: hubId, registrationReceipt: receipt,
        hardware: { monitorToken: 'm'.repeat(43) }, dataPlane: { baseUrl: `http://${ip}:8192`, token: 'd'.repeat(43) } }),
    });
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const verifying = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(verifyCompatReadiness).mockImplementationOnce(async () => { entered(); await blocked; });
    const staleCommit = enroll('100.64.0.8');
    await verifying;
    try {
      expect(await (await claim()).json()).toEqual({ state: 'join', key: key(42) });
      expect(removed).toEqual(['41']);
      expect(expired).toEqual(['41']);
      expect(nodes.has('777')).toBe(true);
    } finally { release(); }
    expect((await staleCommit).status).toBe(401);
    expect(getDb().prepare('SELECT id FROM self_host_endpoints').all()).toEqual([]);

    nodes.set('42', '100.64.0.9');
    expect((await enroll('100.64.0.9')).status).toBe(200);
    row = getDb().prepare('SELECT continuation_token_hash, tailnet_key_box FROM device_compat_enrollments WHERE id = ?').get(id);
    expect(row).toEqual({ continuation_token_hash: null, tailnet_key_box: null });
    failCleanup = true;
    await expect(revokeCompatEnrollment(id)).rejects.toThrow();
    const status = () => fetch(`${origin}/device-compat/status`, { headers: { Authorization: `Bearer ${receipt}` } });
    expect((await status()).status).toBe(401);
    expect((await claim()).status).toBe(401);
    expect(getDb().prepare('SELECT id FROM self_host_endpoints').all()).toEqual([]);
    failCleanup = false;
    expect(await revokeCompatEnrollment(id)).toBe(true);
    expect(removed).toEqual(['41', '42']);
    expect([...nodes.keys()]).toEqual(['777']);

    const stale = createCompatEnrollment('expired');
    getDb().prepare('UPDATE device_compat_enrollments SET created_at = 1 WHERE id = ?').run(stale.id);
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
