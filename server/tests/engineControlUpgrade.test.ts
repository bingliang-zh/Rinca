import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { engineInstanceConfig } from '../src/engineInstance';
import { engineControlUpgradeHandler, mintControlUpgrade } from '../src/engineControlUpgrade';
import { verifyEngineControl } from '../src/engineReadiness';
import { listEngineEnrollments } from '../src/engineEnroll';

vi.mock('../src/engineReadiness', () => ({ verifyEngineControl: vi.fn() }));
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

it('verifies a Rebecca control grant once without replacing the existing pairing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'compat-control-'));
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
  vi.stubEnv('HUB_ENGINE_LINK_PORT', '19193');
  const hub = engineInstanceConfig()!;
  const id = randomUUID();
  const receipt = secret();
  const data = secret();
  const credential = secret();
  const address = 'http://100.64.0.19:8192';
  const db = getDb();
  db.prepare(`INSERT INTO engine_enrollments (id, token_hash, created_at, used_at, registration_token_hash,
    device_name, device_profile, monitor_token, hardware_origin, hardware_hub_id, tailnet_key_id)
    VALUES (?, ?, 10, 20, ?, 'Rebecca', 'rebecca', ?, ?, ?, '41')`).run(id, hash(secret()), hash(receipt), secret(), address, hub.hubId);
  db.prepare('INSERT INTO self_host_endpoints (id,name,base_url,api_key,created_at,updated_at) VALUES (?,?,?,?,11,22)')
    .run(`engine:${id}`, 'Rebecca', address, data);
  const before = db.prepare('SELECT * FROM self_host_endpoints').all();
  expect(listEngineEnrollments()[0].canEnableControl).toBe(true);
  const first = mintControlUpgrade(id)!;
  const grant = mintControlUpgrade(id)!;
  const app = express().use(express.json()).post('/control', engineControlUpgradeHandler);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('missing listener');
    const publish = (token = grant, bearer = receipt, controlToken = credential, enrollmentId = id) =>
      fetch(`http://127.0.0.1:${bound.port}/control`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant: token, controlToken, hubInstanceId: hub.hubId, enrollmentId }),
      });
    expect((await publish(first)).status).toBe(403);
    expect((await publish(grant, secret())).status).toBe(403);
    expect((await publish(grant, receipt, credential, randomUUID())).status).toBe(403);
    expect((await publish(grant, receipt, data)).status).toBe(400);
    expect(verifyEngineControl).not.toHaveBeenCalled();
    vi.mocked(verifyEngineControl).mockResolvedValueOnce(['strata']);
    expect((await publish()).status).toBe(502);
    expect(listEngineEnrollments()[0].canEnableControl).toBe(true);
    vi.mocked(verifyEngineControl).mockResolvedValue(['strata', 'basalt-comfyui', 'tensorfold', 'basalt']);
    expect((await publish()).status).toBe(204);
    expect(verifyEngineControl).toHaveBeenLastCalledWith(`http://127.0.0.1:19193/__engine_link/${hub.hubId}/100.64.0.19`, credential);
    expect((await publish()).status).toBe(204);
    expect((await publish(grant, receipt, secret())).status).toBe(409);
    expect(mintControlUpgrade(id)).toBeNull();
    expect(listEngineEnrollments()[0].canEnableControl).toBeUndefined();
    expect(db.prepare('SELECT * FROM self_host_endpoints').all()).toEqual(before);
    expect(db.prepare('SELECT used_at, tailnet_key_id, control_grant_hash FROM engine_enrollments').get())
      .toMatchObject({ used_at: 20, tailnet_key_id: '41', control_grant_hash: null });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    vi.resetAllMocks(); closeDbForTests(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
  }
});
