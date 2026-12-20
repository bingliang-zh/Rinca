import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hashPassword } from '../src/security';
import { paths } from '../src/paths';

// Wire-level end-to-end: an owner API key fetches a device image through the
// real hub, the device answers `session.image` RPC chunks over its WebSocket,
// and the HTTP response reassembles the exact raster bytes.

let dir: string, base: string, server: Server;
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'fleet-image-e2e-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.close();
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  await import('../src/db');
  server = (await import('../src/server')).createRuntimeServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  for (const socket of openSockets) socket.terminate();
  openSockets.clear();
  await new Promise<void>(resolve => server.close(() => resolve()));
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const PNG_HEADER = '89504e470d0a1a0a';
const raster = (bytes: number) => Buffer.concat([Buffer.from(PNG_HEADER, 'hex'), Buffer.alloc(bytes - 8, 0x42)]);

async function onboardDevice(key: string) {
  const mint = await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  expect(mint.ok).toBe(true);
  const { token } = await mint.json();
  const response = await fetch(`${base}/api/fleet/enroll`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'verify-device', platform: 'macOS' }) });
  expect(response.ok).toBe(true);
  const device = (await response.json()).device_token as string;
  const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
  expect((await confirmFleetDevice(base, device, { hostname: 'verify-device', platform: 'macOS' })).status).toBe(204);
  return device;
}

const openSockets = new Set<WebSocket>();
function deviceResponder(token: string, png: Buffer, validImageId: string) {
  const requests: Array<{ op: string; params: any }> = [];
  const socket = new WebSocket(`ws://127.0.0.1:${(server!.address() as { port: number }).port}/api/fleet/device/connect`,
    { headers: { authorization: `Bearer ${token}` } });
  openSockets.add(socket);
  socket.on('close', () => openSockets.delete(socket));
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message?.type !== 'request') return;
    requests.push({ op: message.op, params: message.params });
    const { image, offset } = message.params ?? {};
    const size = Math.min(384 * 1024, png.length - offset);
    const ok = message.op === 'session.image' && image === validImageId && size > 0;
    socket.send(JSON.stringify({ v: 1, type: 'response', id: message.id, ok,
      ...(ok ? { result: { mimeType: 'image/png', bytes: png.length, data: png.subarray(offset, offset + size).toString('base64') } }
        : { error: { code: 'not_found', message: 'Image not found' } }) }));
  });
  return {
    requests,
    async connect() {
      await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    },
  };
}

it('serves a device session image to its owner, chunk by chunk, and nothing to anyone else', async () => {
  const { createKey } = await import('../src/auth');
  const owner = createKey('owner').key, stranger = createKey('stranger').key;
  const deviceToken = await onboardDevice(owner);
  const png = raster(384 * 1024 + 5); // Two RPC chunks: 384 KiB + 5 bytes.
  const imageId = `0-1-${'a'.repeat(64)}`;
  const device = deviceResponder(deviceToken, png, imageId);
  await device.connect();
  const { id: deviceId } = (await (await fetch(`${base}/api/fleet/devices`, { headers: { authorization: `Bearer ${owner}` } })).json()).devices[0];
  const url = `${base}/api/fleet/devices/${deviceId}/sessions/session-1/images/${imageId}`;

  const served = await fetch(url, { headers: { authorization: `Bearer ${owner}` } });
  expect(served.status).toBe(200);
  expect(Object.fromEntries([...served.headers]).valueOf()).toEqual(expect.objectContaining({
    'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  }));
  expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);
  expect(device.requests).toEqual([
    { op: 'session.image', params: { session: 'session-1', image: imageId, offset: 0 } },
    { op: 'session.image', params: { session: 'session-1', image: imageId, offset: 384 * 1024 } },
  ]);

  expect((await fetch(url, { headers: { authorization: `Bearer ${stranger}` } })).status).toBe(404);
  expect((await fetch(url.replace(imageId, `0-1-${'b'.repeat(64)}`), { headers: { authorization: `Bearer ${owner}` } })).status).toBe(404);
  expect((await fetch(`${base}/api/fleet/devices/${deviceId}/sessions/session-1/images/not-an-image`, { headers: { authorization: `Bearer ${owner}` } })).status).toBe(400);
});

it('reports 503 while the device is offline and recovers when it reconnects', async () => {
  const { createKey } = await import('../src/auth');
  const owner = createKey('owner').key;
  const deviceToken = await onboardDevice(owner);
  const { id: deviceId } = (await (await fetch(`${base}/api/fleet/devices`, { headers: { authorization: `Bearer ${owner}` } })).json()).devices[0];
  const url = `${base}/api/fleet/devices/${deviceId}/sessions/session-1/images/0-1-${'a'.repeat(64)}`;
  expect((await fetch(url, { headers: { authorization: `Bearer ${owner}` } })).status).toBe(503);

  const device = deviceResponder(deviceToken, raster(16), `0-1-${'a'.repeat(64)}`);
  await device.connect();
  expect((await fetch(url, { headers: { authorization: `Bearer ${owner}` } })).status).toBe(200);
});
