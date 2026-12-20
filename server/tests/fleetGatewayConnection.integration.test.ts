import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';
import { createGatewayReleaseDir, removeGatewayReleaseDir } from './helpers/fleetGatewayRelease';
import { paths } from '../src/paths';

it('connects the Gateway and runs a Pi request over TCP WebSocket', async () => {
  vi.resetModules();
  const gatewayDir = mkdtempSync(join(tmpdir(), 'fleet-gateway-'));
  const releaseDir = createGatewayReleaseDir();
  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', releaseDir);
  writeFileSync(join(releaseDir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  new DatabaseSync(join(releaseDir, 'hub.db')).close();
  const db = await import('../src/db');
  const server = (await import('../src/server')).createRuntimeServer();
  const { createKey } = await import('../src/auth');
  const { Gateway } = require('../../e2e/vendor/hub-fleet-gateway-legacy/index.js');
  const piState = { version: 'integration-test' };
  const gateway = new Gateway(gatewayDir, {
    log: () => {},
    createPiClient: async () => ({ start: async () => {}, getState: async () => piState, stop: async () => {} }),
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const key = createKey('gateway').key;
    const headers = { authorization: `Bearer ${key}` };
    const mint = await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers });
    const { token: enrollmentToken } = await mint.json();
    const metadata = { hostname: 'fixture-gateway', platform: 'Linux' };
    const staged = await fetch(`${base}${paths.fleet.enroll}`, { method: 'POST',
      headers: { authorization: `Bearer ${enrollmentToken}`, 'content-type': 'application/json' }, body: JSON.stringify(metadata) });
    expect(staged.status).toBe(200);
    const { device_token: token } = await staged.json();
    // The frozen test double consumes the resulting credential, not the modern enroll protocol.
    writeFileSync(join(gatewayDir, 'credentials.yaml'), `${base}: ${token}\n`, { mode: 0o600 });
    const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
    expect((await confirmFleetDevice(base, token, metadata)).status).toBe(204);
    writeFileSync(join(gatewayDir, 'config.yaml'), `hubs:\n  - url: ${base}\n    protocol: websocket\n`);
    await gateway.reload();
    await vi.waitFor(() => expect([...gateway.connections.values()][0].socket?.readyState).toBe(1), { timeout: 4000 });
    const { devices: [device] } = await (await fetch(`${base}/api/fleet/devices`, { headers })).json();
    expect(device.gatewayUpgradable).toBe(true);
    const state = await fetch(base + paths.fleet.devicesByIdPiState.replace(':id', device.id), { method: 'POST', headers });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject(piState);
    expect((await fetch(`${base}/api/fleet/devices/${device.id}`, { method: 'DELETE', headers })).status).toBe(204);
    await vi.waitFor(() => expect([...gateway.connections.values()][0].socket?.readyState).toBe(3));
  } finally {
    gateway.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(gatewayDir, { recursive: true, force: true });
    removeGatewayReleaseDir(releaseDir);
  }
}, 25000);
