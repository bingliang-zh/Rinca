/**
 * Spec 63: the rendered policy travels to Headscale on every enrollment
 * completion and device removal, and reflects the current tables.
 */
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { createFleetEnrollment, fleetEnrollHandler, fleetEnrollTailnetKeyHandler } from '../src/fleetEnrollments';
import { currentTailnetPolicy, syncTailnetPolicy } from '../src/tailnetPolicySync';
import { fleetOwnerTag } from '../src/fleetEnrollments';

let dir: string, fixture: express.Express, server: ReturnType<express.Express['listen']>, origin: string;
let policies: string[];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tailnet-sync-'));
  const secretFile = join(dir, 'token');
  writeFileSync(secretFile, 'fixture-headscale-token-value');
  policies = [];
  fixture = express();
  fixture.use(express.json());
  fixture.put('/api/v1/policy', (req, res) => { policies.push(String(req.body?.policy)); res.sendStatus(204); });
  // Headscale stores and echoes back the last accepted document for read-back.
  fixture.get('/api/v1/policy', (_req, res) => res.json({ policy: policies.at(-1) ?? '{}' }));
  fixture.post('/api/v1/preauthkey', (_req, res) => res.json({ preAuthKey: { id: '42', key: 'fixture-admission-key-0123' } }));
  server = fixture.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('HUB_HEADSCALE_LOGIN_URL', 'https://headscale.example.test');
  vi.stubEnv('HUB_HEADSCALE_API_URL', origin);
  vi.stubEnv('HUB_HEADSCALE_TOKEN_FILE', secretFile);
  vi.stubEnv('HUB_HEADSCALE_USER_ID', '7');
  vi.stubEnv('HUB_HEADSCALE_TAG', 'tag:engine');
  // The Hub's own tailnet node is fixture scenery (spec 63 publishes the
  // dial address on auth-on redeems); pin it via the override.
  vi.stubEnv('HUB_TAILNET_DIAL_URL', 'https://100.64.9.9');
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});

it('syncs the rendered policy to Headscale on demand', async () => {
  expect(await syncTailnetPolicy()).toBe(true);
  expect(policies.length).toBeGreaterThan(0);
  expect(JSON.parse(policies.at(-1)!).acls.some((rule: { dst: string[] }) => rule.dst.includes('tag:engine:8192'))).toBe(true);
});

it('fleet enrollment completion publishes the new owner tag into the policy', async () => {
  getDb().prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, enabled)
    VALUES ('owner-1', 'owner', 'hash-1', 'p', ?, 1)`).run(Date.now());
  const enrollment = createFleetEnrollment('owner-1');
  fixture.get('/api/v1/node', (_req, res) => res.json({ nodes: [
    { id: '12', preAuthKey: { id: '42' }, tags: [fleetOwnerTag('owner-1')], ipAddresses: ['100.64.0.9'] },
  ] }));
  const app = express();
  app.use(express.json());
  app.post('/enroll', fleetEnrollHandler);
  app.post('/enroll/tailnet-key', fleetEnrollTailnetKeyHandler);
  const listener = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => listener.once('listening', resolve));
    const base = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;
    // The device joins with its tagged admission key before redeem (spec 63).
    expect((await fetch(`${base}/enroll/tailnet-key`, { method: 'POST',
      headers: { authorization: `Bearer ${enrollment.token}` } })).status).toBe(200);
    const result = await fetch(`${base}/enroll`, { method: 'POST',
      headers: { authorization: `Bearer ${enrollment.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hostname: 'laptop', platform: 'macOS', tailnetAddress: '100.64.0.9' }) });
    expect(result.status).toBe(200);
  } finally {
    await new Promise<void>(resolve => listener.close(() => resolve()));
  }
  expect(policies.length).toBeGreaterThan(0);
  expect(policies.at(-1)).toContain(fleetOwnerTag('owner-1'));
  expect(currentTailnetPolicy()).toContain(fleetOwnerTag('owner-1'));
});

it('without a configured Headscale the sync is a no-op', async () => {
  for (const name of ['HUB_HEADSCALE_LOGIN_URL', 'HUB_HEADSCALE_API_URL', 'HUB_HEADSCALE_TOKEN_FILE', 'HUB_HEADSCALE_USER_ID', 'HUB_HEADSCALE_TAG']) delete process.env[name];
  expect(await syncTailnetPolicy()).toBe(false);
  expect(policies).toEqual([]);
});

it('pending fleet enrollments keep their owner tag in the rendered document', () => {
  const db = getDb();
  db.prepare(`INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, enabled)
    VALUES ('owner-p', 'pending', 'hash-p', 'p', ?, 1)`).run(Date.now());
  createFleetEnrollment('owner-p');
  expect(currentTailnetPolicy()).toContain(fleetOwnerTag('owner-p'));
  db.prepare('DELETE FROM fleet_enrollments WHERE api_key_id = ?').run('owner-p');
  expect(currentTailnetPolicy()).not.toContain(fleetOwnerTag('owner-p'));
});
