/**
 * Spec 63 slice 2: the Fleet device-connection surface (transports discovery,
 * WebSocket connect, revoke/unenroll, live-connection registry) dispatches
 * tokens from both enrollment tables. Engine tokens are Hub-generated at
 * finalize and authenticate the dialed connection exactly like fleet tokens.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hashPassword } from '../src/security';

let dir: string, base: string, server: Server;
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'device-connection-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  await import('../src/db');
  server = (await import('../src/server')).createRuntimeServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

/** Complete an engine enrollment like the daemon does: finalize without tailnet binding. */
async function enrollEngineDevice(hostname = 'spark-01'): Promise<{ id: string; token: string }> {
  const { createEngineEnrollment, revokeEngineEnrollment } = await import('../src/engineEnroll');
  const enrollment = createEngineEnrollment(hostname);
  const response = await fetch(`${base}/engine/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: enrollment.token, hostname, platform: 'Linux', profile: 'spark',
      dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) } }),
  });
  expect(response.status).toBe(200);
  const { device_token: token } = await response.json();
  return { id: enrollment.id, token };
}

async function adminSession(): Promise<{ cookie: string; csrf: string }> {
  const login = await fetch(`${base}/admin/login`, { redirect: 'manual' });
  const first = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  const csrf = (await login.text()).match(/name="csrfToken" value="([^"]+)"/)![1];
  const response = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual',
    headers: { cookie: first, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'admin', password: 'pw', csrfToken: csrf }),
  });
  const cookie = response.headers.get('set-cookie')?.split(';')[0] || first;
  const fresh = await fetch(`${base}/admin/api/csrf`, { headers: { cookie } });
  return { cookie, csrf: (await fresh.json()).csrfToken };
}

it('authenticates an engine device token on the shared transports and connect surface', async () => {
  const { authenticateDeviceConnection } = await import('../src/fleetDevices');
  const { id, token } = await enrollEngineDevice();
  expect(authenticateDeviceConnection(token)).toEqual({ kind: 'engine', deviceId: id, ownerId: id });
  const advertised = await (await fetch(`${base}/api/fleet/device/transports`, { headers: { authorization: `Bearer ${token}` } })).json();
  expect(advertised).toEqual({ protocol_version: 1, transports: ['websocket'] });
  const { fleetConnections } = await import('../src/fleetConnections');
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); socket.once('unexpected-response', (_r, res) => reject(new Error(`upgrade ${res.statusCode}`))); });
    // The shared connection registry tracks the engine device like a fleet one.
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(fleetConnections.get(id)).toBeDefined();
    // The device event plane is shared too: a revision event is accepted and
    // recorded, not rejected as an unknown op.
    socket.send(JSON.stringify({ v: 1, type: 'event', op: 'gateway.revision', revision: 'a'.repeat(64) }));
    await new Promise<void>(resolve => setTimeout(resolve, 50));
    expect(fleetConnections.revision(id)).toBe('a'.repeat(64));
    expect(socket.readyState).toBe(socket.OPEN);
  } finally {
    socket.close();
  }
});

it('revokes an engine token through the device surface and kills its live connection', async () => {
  const { authenticateDeviceConnection } = await import('../src/fleetDevices');
  const { fleetConnections } = await import('../src/fleetConnections');
  const { id, token } = await enrollEngineDevice('spark-kill');
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await new Promise<void>(resolve => setTimeout(resolve, 50));
  expect(fleetConnections.get(id)).toBeDefined();

  expect((await fetch(`${base}/api/fleet/device/revoke`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(204);
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  expect(await closed).toBe(1008);
  expect(fleetConnections.get(id)).toBeUndefined();
  expect(authenticateDeviceConnection(token)).toBeNull();
  // The row survives (Admin lifecycle owns removal); only the credential cleared.
  expect((await import('../src/engineEnroll')).listEngineEnrollments().map(e => e.id)).toContain(id);
});

it('admin enrollment revoke kicks the live engine connection authoritatively', async () => {
  const { authenticateDeviceConnection } = await import('../src/fleetDevices');
  const { fleetConnections } = await import('../src/fleetConnections');
  const { id, token } = await enrollEngineDevice('spark-admin');
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await new Promise<void>(resolve => setTimeout(resolve, 50));

  const { cookie, csrf } = await adminSession();
  const revoked = await fetch(`${base}/admin/api/engine/enrollments/${id}`, {
    method: 'DELETE', headers: { cookie, 'x-csrf-token': csrf },
  });
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ ok: true });
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  expect(await closed).not.toBe(1000);
  expect(authenticateDeviceConnection(token)).toBeNull();
  expect(fleetConnections.get(id)).toBeUndefined();
});

it('lets an engine device unenroll itself, removing the device and endpoint', async () => {
  const { authenticateDeviceConnection } = await import('../src/fleetDevices');
  const { id, token } = await enrollEngineDevice('spark-self');
  expect((await fetch(`${base}/api/fleet/device/unenroll`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })).status).toBe(204);
  expect(authenticateDeviceConnection(token)).toBeNull();
  const { listEngineEnrollments } = await import('../src/engineEnroll');
  expect(listEngineEnrollments().map(e => e.id)).not.toContain(id);
  const { listSelfHostEndpoints } = await import('../src/selfHostEndpoints');
  expect(listSelfHostEndpoints().map(e => e.id)).not.toContain(`engine:${id}`);
});

it('keeps fleet and engine device rows addressable through joint dispatch without collisions', async () => {
  const { authenticateDeviceConnection } = await import('../src/fleetDevices');
  const { createKey } = await import('../src/auth');
  const key = createKey('joint').key;
  const mint = await (await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).json();
  const redeemed = await (await fetch(`${base}/api/fleet/enroll`, { method: 'POST',
    headers: { authorization: `Bearer ${mint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'laptop', platform: 'macOS' }) })).json();
  const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
  expect((await confirmFleetDevice(base, redeemed.device_token, { hostname: 'laptop', platform: 'macOS' })).status).toBe(204);
  const fleet = authenticateDeviceConnection(redeemed.device_token);
  const engine = await enrollEngineDevice('spark-joint');
  expect(fleet).toMatchObject({ kind: 'fleet', ownerId: expect.any(String) });
  expect(authenticateDeviceConnection(engine.token)).toMatchObject({ kind: 'engine', deviceId: engine.id });
  expect(authenticateDeviceConnection('n'.repeat(43))).toBeNull();
});
