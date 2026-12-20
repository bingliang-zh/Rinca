import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let dir: string;
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'fleet-http3-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.close();
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  await import('../src/db');
});
afterEach(async () => {
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});
it('accepts only authenticated RFC 9220 sockets and closes on owner change', async () => {
  const { createKey, updateKey } = await import('../src/auth');
  const owner = createKey('h3');
  const token = 'a'.repeat(43);
  const db = (await import('../src/db')).getDb();
  db.prepare('INSERT INTO fleet_devices (id, api_key_id, name, platform, token_hash) VALUES (?, ?, ?, ?, ?)')
    .run('device', owner.id, 'riko', 'macOS', (await import('node:crypto')).createHash('sha256').update(token).digest('hex'));
  const { fleetConnections } = await import('../src/fleetConnections');
  const { createFleetHttp3Handlers } = await import('../src/fleetHttp3');
  const handlers = createFleetHttp3Handlers();
  const socket = (path = '/api/fleet/device/connect', credential = token, id = 'socket') => ({
    id, path, headers: { get: (name: string) => name === 'authorization' ? `Bearer ${credential}` : null },
    send: vi.fn(async (_message: string) => true), close: vi.fn(async () => true),
  });
  expect(handlers.webSocket(socket('/other'))).toBe(false);
  expect(handlers.webSocket(socket('/api/fleet/device/connect', 'invalid'))).toBe(false);
  const active = socket();
  expect(handlers.webSocket(active)).toBe(true);
  const list = fleetConnections.get('device')!.listSessions!({ limit: 2 });
  const { id, op, params } = JSON.parse(active.send.mock.calls[0][0]);
  expect({ op, params }).toMatchObject({ op: 'sessions.list', params: { limit: 2 } });
  const reply = JSON.stringify({ v: 1, id, type: 'response', ok: true, result: { sessions: [] } });
  handlers.webSocketMessage(active, reply);
  await expect(list).resolves.toEqual({ sessions: [] });
  const abandoned = fleetConnections.get('device')!.listSessions!({});
  const replacement = socket(undefined, undefined, 'new');
  expect(handlers.webSocket(replacement)).toBe(true);
  await expect(abandoned).rejects.toThrow();
  expect(active.close).toHaveBeenCalled();
  handlers.webSocketClose(active);
  expect(fleetConnections.get('device')).toBeDefined();
  updateKey(owner.id, { enabled: false });
  expect(replacement.close).toHaveBeenCalled();
  handlers.webSocketClose(replacement);
  expect(fleetConnections.get('device')).toBeUndefined();
});

it('rejects invalid HTTP/3 ports before advertising QUIC', async () => {
  process.env.FLEET_HTTP3_PUBLIC_HOST = 'hub.example.com';
  process.env.FLEET_HTTP3_PUBLIC_PORT = '65536';
  process.env.FLEET_HTTP3_CERT_FILE = 'cert';
  process.env.FLEET_HTTP3_KEY_FILE = 'key';
  const { startFleetHttp3 } = await import('../src/fleetHttp3');
  await expect(startFleetHttp3()).resolves.toBe(false);
  process.env.FLEET_HTTP3_PUBLIC_PORT = 'not-a-port';
  await expect(startFleetHttp3()).resolves.toBe(false);
  process.env.FLEET_HTTP3_PUBLIC_PORT = '443';
  process.env.FLEET_HTTP3_PORT = 'not-a-port';
  await expect(startFleetHttp3()).resolves.toBe(false);
  delete process.env.FLEET_HTTP3_PUBLIC_HOST;
  delete process.env.FLEET_HTTP3_PUBLIC_PORT;
  delete process.env.FLEET_HTTP3_PORT;
  delete process.env.FLEET_HTTP3_CERT_FILE;
  delete process.env.FLEET_HTTP3_KEY_FILE;
});
