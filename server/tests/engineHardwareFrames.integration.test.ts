/**
 * Spec 63 slice 4: the Hub serves engine monitor/control over the
 * device-initiated connection. Frame bodies are the existing hub.hardware
 * proto JSON messages; the Hub never dials into the engine device.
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
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'engine-frames-'));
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

async function enrollEngineDevice(hostname: string, monitorOnly = false): Promise<{ id: string; token: string }> {
  const { createEngineEnrollment } = await import('../src/engineEnroll');
  const enrollment = createEngineEnrollment(hostname);
  const response = await fetch(`${base}/engine/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: enrollment.token, hostname, platform: 'Linux', profile: 'spark',
      ...(monitorOnly ? { monitorOnly } : { dataPlane: { baseUrl: 'http://100.64.0.9:8192', token: 'a'.repeat(64) } }) }),
  });
  expect(response.status).toBe(200);
  const { device_token: token } = await response.json();
  return { id: enrollment.id, token };
}

function statusResult() {
  return {
    role: 'CONTROLLER_ROLE_SPARK_HEAD',
    observed: { mode: 'HARDWARE_MODE_MINER_GLM', modeId: 'glm', classification: 'MODE_CLASSIFICATION_SINGLE_PROFILE', ready: true, services: { 'tensorfold-glm': 'SERVICE_STATE_ACTIVE', 'tensorfold-dsv41': 'SERVICE_STATE_INACTIVE' } },
    modes: [{ id: 'glm', label: 'GLM 5.3' }, { id: 'dsv41', label: 'DSV 4.1' }],
  };
}

function snapshotResult() {
  return { snapshot: {
    version: 1, sampledAt: Date.now(),
    host: { bootId: 'boot-frame' },
    cpu: { logicalCores: 8 },
    memory: { architecture: 'MEMORY_ARCHITECTURE_HOST_ONLY', usedBytes: 1000, totalBytes: 2000 },
  } };
}

/** A daemon-shaped socket: announces capabilities and answers hardware frames. */
async function connectDaemon(token: string, handlers: Record<string, () => unknown> = {})
  : Promise<{ socket: WebSocket; ops: string[] }> {
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  const ops: string[] = [];
  socket.on('message', raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== 'request' || !String(frame.op).startsWith('hardware.')) return;
    ops.push(frame.op);
    const handler = handlers[frame.op] ?? (() => { throw new Error('surface_unavailable'); });
    try {
      const result = handler() as { __frameError?: { code: string; message?: string } } | undefined;
      if (result && '__frameError' in result) {
        socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, ok: false, error: result.__frameError }));
        return;
      }
      socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, ok: true, result }));
    } catch (error) {
      socket.send(JSON.stringify({ v: 1, type: 'response', id: frame.id, ok: false, error: { code: String((error as Error).message) } }));
    }
  });
  socket.send(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: true }));
  return { socket, ops };
}

const settled = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));

it('shares one enrollment across independent model routes and accepts only declared service actions', async () => {
  const { id, token } = await enrollEngineDevice('multi');
  let running = false, free = 4096;
  const { socket, ops } = await connectDaemon(token, {
    'hardware.get_status': () => ({ ...statusResult(), modes: [], panel: {
      pools: [{ kind: 'unifiedMiB', total: 128000, free }],
      rows: [{ id: 'second', name: 'Second', isLlm: true, state: running ? 'running' : 'stopped', memoryBudget: { unifiedMiB: 2048 } }],
    } }),
    'hardware.set_service': () => ({ operation: { id: 'op', phase: 'start', state: running ? 'OPERATION_STATE_COMPLETE' : 'OPERATION_STATE_PENDING' } }),
  });
  try {
    socket.send(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: true,
      engines: [{ id: 'primary', name: 'Primary' }, { id: 'second', name: 'Second' }] }));
    await settled();
    const endpoints = await import('../src/selfHostEndpoints');
    const rows = endpoints.listSelfHostEndpointRecords();
    expect(rows.map(r => r.id)).toEqual([`engine:${id}`, `engine:${id}:second`]);
    expect(endpoints.getSelfHostEndpointRecord(rows[1].id)?.baseUrl).toBe(`${rows[0].baseUrl}/services/second`);
    const control = await import('../src/hardwareControl');
    const target = (await control.getHardwareControlStatus()).targets[0];
    expect(target.panel?.rows[0].memoryBudget.unifiedMiB).toBe(2048);
    await expect(control.startServiceOperation(target.targetId, { id: 'unknown', action: 'start' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(control.startServiceOperation(target.targetId, { id: 'second', action: 'start' })).resolves.toMatchObject({ state: 'pending' });
    free = 512;
    await expect(control.startServiceOperation(target.targetId, { id: 'second', action: 'start' })).rejects.toMatchObject({ statusCode: 409 });
    running = true;
    await expect(control.startServiceOperation(target.targetId, { id: 'second', action: 'start' })).resolves.toMatchObject({ state: 'complete' });
    expect(ops.filter(op => op === 'hardware.set_service')).toHaveLength(2);
    // Reload on the same connection: remove the old child and publish a new one.
    socket.send(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: true,
      engines: [{ id: 'primary', name: 'Primary' }, { id: 'third', name: 'Third' }] }));
    await expect.poll(() => endpoints.listSelfHostEndpointRecords().map(r => r.id))
      .toEqual([`engine:${id}`, `engine:${id}:third`]);
    socket.send(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: false }));
    await expect.poll(() => endpoints.listSelfHostEndpointRecords().map(r => r.id)).toEqual([`engine:${id}`]);
    await expect.poll(async () => (await control.getHardwareControlStatus()).targets).toEqual([]);
  } finally { socket.close(); await settled(); }
});

it('requests snapshots over the device connection and validates the contract', async () => {
  const { id, token } = await enrollEngineDevice('spark-snap');
  const { socket, ops } = await connectDaemon(token, { 'hardware.get_snapshot': snapshotResult });
  const { engineHardwareConnection, engineHardwareMonitorReady } = await import('../src/engineHardwareFrames');
  await settled();
  expect(engineHardwareMonitorReady(id)).toBe(true);
  const snapshot = await engineHardwareConnection(id)!.getSnapshot() as any;
  expect(ops).toEqual(['hardware.get_snapshot']);
  expect(snapshot.host.bootId).toBe('boot-frame');
  socket.close();
  await settled();
  expect(engineHardwareMonitorReady(id)).toBe(false);
});

it('auto-grants mode control when an enrolled device announces control and keeps Admin revocation across reconnects', async () => {
  const { id, token } = await enrollEngineDevice('spark-auto-control');
  const { socket } = await connectDaemon(token);
  const { listEngineEnrollments, setEngineControlScope } = await import('../src/engineEnroll');
  await settled();
  expect(listEngineEnrollments().find(row => row.id === id)?.controlEnabled).toBe(true);

  expect(setEngineControlScope(id, false)).toBe(true);
  expect(listEngineEnrollments().find(row => row.id === id)?.controlEnabled).toBeUndefined();
  socket.close();
  await settled();

  const reconnected = await connectDaemon(token);
  await settled();
  expect(listEngineEnrollments().find(row => row.id === id)?.controlEnabled).toBeUndefined();
  expect(setEngineControlScope(id, true)).toBe(true);
  expect(listEngineEnrollments().find(row => row.id === id)?.controlEnabled).toBe(true);
  reconnected.socket.close();
});

it('shows monitor-only workers on the panel without control, even with a stale grant and an older daemon', async () => {
  const { id, token } = await enrollEngineDevice('spark-monitor-worker', true);
  const { getDb } = await import('../src/db');
  const { getHardwareTopology } = await import('../src/hardwareMonitor');
  const { getHardwareControlStatus, startServiceOperation } = await import('../src/hardwareControl');
  const { setEngineControlScope } = await import('../src/engineEnroll');
  const { engineHardwareConnection, engineHardwareControlReady, engineHardwareMonitorReady } = await import('../src/engineHardwareFrames');

  getDb().prepare('UPDATE engine_devices SET control_enabled = 1 WHERE id = ?').run(id);
  const targetId = `engine-${id}`;
  expect(getHardwareTopology().targets).toEqual(expect.arrayContaining([expect.objectContaining({ id: targetId })]));
  expect((await getHardwareControlStatus()).targets.map(target => target.targetId)).not.toContain(targetId);

  // Older worker daemons could announce control despite registering monitorOnly.
  const { socket, ops } = await connectDaemon(token, {
    'hardware.get_snapshot': snapshotResult,
    'hardware.get_status': statusResult,
  });
  try {
    await expect.poll(() => engineHardwareMonitorReady(id)).toBe(true);
    expect(engineHardwareControlReady(id)).toBe(false);
    expect(setEngineControlScope(id, true)).toBe(false);
    expect((await getHardwareControlStatus()).targets.map(target => target.targetId)).not.toContain(targetId);
    await expect(startServiceOperation(targetId, { id: 'dsv41', action: 'stop' })).rejects.toMatchObject({ statusCode: 404 });
    expect(await engineHardwareConnection(id)!.getSnapshot()).toMatchObject({ host: { bootId: 'boot-frame' } });
    expect(ops).toEqual(['hardware.get_snapshot']);
  } finally {
    socket.close();
  }
});

it('does not auto-grant mode control when an enrolled device announces no control surface', async () => {
  const { id, token } = await enrollEngineDevice('spark-no-control');
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  socket.send(JSON.stringify({ v: 1, type: 'event', op: 'engine.capabilities', monitor: true, control: false }));
  const { listEngineEnrollments } = await import('../src/engineEnroll');
  await settled();
  expect(listEngineEnrollments().find(row => row.id === id)?.controlEnabled).toBeUndefined();
  socket.close();
});

it('removes the connection when the hub revokes the device token', async () => {
  const { id, token } = await enrollEngineDevice('spark-revoked');
  await connectDaemon(token, { 'hardware.get_snapshot': snapshotResult });
  const { engineHardwareConnection } = await import('../src/engineHardwareFrames');
  await settled();
  expect(engineHardwareConnection(id)).not.toBeNull();
  const revoke = await fetch(`${base}/api/fleet/device/revoke`, {
    method: 'POST', headers: { authorization: `Bearer ${token}` } });
  expect(revoke.status).toBe(204);
  await settled();
  expect(engineHardwareConnection(id)).toBeNull();
});

it('rejects contract-invalid snapshot results and cleans up on disconnect', async () => {
  const { id, token } = await enrollEngineDevice('spark-bad');
  const { socket } = await connectDaemon(token, { 'hardware.get_snapshot': () => ({ snapshot: { version: 2 } }) });
  const { engineHardwareConnection } = await import('../src/engineHardwareFrames');
  await settled();
  await expect(engineHardwareConnection(id)!.getSnapshot()).rejects.toBeDefined();
  socket.close();
  await settled();
  expect(engineHardwareConnection(id)).toBeNull();
});

it('keeps the frame plane isolated between engine and fleet devices', async () => {
  const engine = await enrollEngineDevice('spark-shared');
  const { createKey } = await import('../src/auth');
  const key = createKey('frame-owner').key;
  const mint = await (await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).json();
  const redeemed = await (await fetch(`${base}/api/fleet/enroll`, { method: 'POST',
    headers: { authorization: `Bearer ${mint.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'macbook', platform: 'macOS' }) })).json();
  const fleetToken = redeemed.device_token as string;
  const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
  expect((await confirmFleetDevice(base, fleetToken, { hostname: 'macbook', platform: 'macOS' })).status).toBe(204);
  const engineSocket = await connectDaemon(engine.token, { 'hardware.get_snapshot': snapshotResult });
  const fleetSocket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${fleetToken}` } });
  await new Promise<void>((resolve, reject) => { fleetSocket.once('open', resolve); fleetSocket.once('error', reject); });
  const { engineHardwareConnection } = await import('../src/engineHardwareFrames');
  const { authenticateFleetDevice } = await import('../src/fleetDevices');
  await settled();
  expect(engineHardwareConnection(engine.id)).not.toBeNull();
  expect(engineHardwareConnection(authenticateFleetDevice(fleetToken)!.deviceId)).toBeNull();
  // A hardware request rides only the engine socket.
  const snapshot = await engineHardwareConnection(engine.id)!.getSnapshot();
  expect(snapshot).toBeTruthy();
  engineSocket.socket.close(); fleetSocket.close();
});

it('a replaced daemon connection keeps the newer registration when the old one closes', async () => {
  const { id, token } = await enrollEngineDevice('spark-reconnect');
  const first = await connectDaemon(token, { 'hardware.get_snapshot': snapshotResult });
  const { engineHardwareConnection, engineHardwareMonitorReady } = await import('../src/engineHardwareFrames');
  await settled();
  expect(engineHardwareMonitorReady(id)).toBe(true);
  // The daemon reconnects while the Hub still holds the stale socket. attach
  // replaces the registration; closing the stale socket afterwards must not
  // evict the newer connection.
  const second = await connectDaemon(token, { 'hardware.get_snapshot': snapshotResult });
  await settled();
  first.socket.terminate();
  await settled();
  expect(engineHardwareConnection(id)).not.toBeNull();
  expect(engineHardwareMonitorReady(id)).toBe(true);
  const snapshot = await engineHardwareConnection(id)!.getSnapshot() as any;
  expect(snapshot.host.bootId).toBe('boot-frame');
  second.socket.close();
  await settled();
  expect(engineHardwareConnection(id)).toBeNull();
});

it('a device operation refusal keeps its HTTP semantics through the frame plane', async () => {
  const { id, token } = await enrollEngineDevice('spark-pending');
  // The Go control surface answers a refused service action as an aborted Connect
  // error whose message is the business code; the frame must carry both so
  // startServiceOperation can answer 409 operation_pending, the same
  // answer the retired dial-in path produced.
  const { socket } = await connectDaemon(token, {
    'hardware.set_service': () => ({ __frameError: { code: 'aborted', message: 'operation_pending' } }),
    'hardware.get_status': () => ({ ...statusResult(), panel: { pools: [], rows: [{ id: 'model', name: 'Model', state: 'running' }] } }),
  });
  const { engineHardwareMonitorReady, engineHardwareConnection } = await import('../src/engineHardwareFrames');
  await settled();
  expect(engineHardwareMonitorReady(id)).toBe(true);
  const { setEngineControlScope } = await import('../src/engineEnroll');
  expect(setEngineControlScope(id, true)).toBe(true);
  const { startServiceOperation } = await import('../src/hardwareControl');
  const error = await startServiceOperation(`engine-${id}`, { id: 'model', action: 'stop' })
    .then(() => null, (cause: any) => cause);
  socket.close();
  expect(error).toMatchObject({ name: 'HardwareControlError', statusCode: 409, message: 'operation_pending' });
});
