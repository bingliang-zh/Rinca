import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { verifyCompatReadiness } from '../src/compatReadiness';

const monitorPath = '/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot';
const controlPath = '/hub.hardware.control.v1.HardwareControlService/GetStatus';

it('probes only the hardware snapshot, never models or metrics, and rejects stale or unauthorized telemetry', async () => {
  const requests: string[] = [];
  let stale = false;
  const server = createServer((req, res) => {
    req.resume();
    const path = req.url ?? '';
    requests.push(`${req.method} ${path}`);
    const expected = path === monitorPath ? 'monitor' : path === controlPath ? 'control' : 'inference';
    if (req.headers.authorization !== `Bearer ${expected}`) {
      res.writeHead(401).end();
      return;
    }
    const now = Date.now();
    let body: unknown;
    if (path === '/v1/models') body = { data: [{ id: 'model' }] };
    else if (path === '/metrics') body = { version: 1, backend: 'strata', sampled_at: new Date(now).toISOString(),
      phase: 'idle', running: 0, running_basis: 'engine', queued: null, capacity: null,
      decode: { tokens_per_second: null, peak_60_seconds: null, measured_at: null, basis: null },
      prefill: { tokens_per_second: null, peak_60_seconds: null, measured_at: null, basis: null } };
    else if (path === monitorPath) body = { snapshot: { version: 1, sampledAt: now - (stale ? 70_000 : 0),
      host: { bootId: 'boot-1' }, cpu: { logicalCores: 1 }, memory: { architecture: 1 } } };
    else { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture address');
    const origin = `http://127.0.0.1:${address.port}`;
    await expect(verifyCompatReadiness(origin, 'monitor', null)).resolves.toBeUndefined();
    expect(requests.slice().sort()).toEqual([`POST ${monitorPath}`]);
    stale = true;
    await expect(verifyCompatReadiness(origin, 'monitor', null)).rejects.toThrow('device_snapshot_stale');
    stale = false;
    await expect(verifyCompatReadiness(origin, 'inference', null)).rejects.toThrow();
    await expect(verifyCompatReadiness(origin, 'monitor', 'control')).rejects.toThrow();
    expect(requests).toContain(`POST ${controlPath}`);
    expect(requests.some(request => request.includes('SetMode'))).toBe(false);
    // An engine mid-restart answers models and metrics with errors; readiness
    // must not care.
    expect(requests.some(request => request.includes('/v1/models'))).toBe(false);
    expect(requests.some(request => request.includes('/metrics'))).toBe(false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('probes the same snapshot for a monitor-only device', async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    requests.push(`${req.method} ${req.url ?? ''}`);
    if (req.headers.authorization !== 'Bearer monitor') {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      snapshot: { version: 1, sampledAt: Date.now(), host: { bootId: 'boot-1' },
        cpu: { logicalCores: 1, powerDrawWatts: null }, memory: { architecture: 2 } },
    }));
  }).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture address');
    await verifyCompatReadiness(`http://127.0.0.1:${address.port}`, 'monitor', null, true);
    expect(requests).toEqual([`POST ${monitorPath}`]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
