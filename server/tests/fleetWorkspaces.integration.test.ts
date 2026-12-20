import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';

let getDb: typeof import('../src/db').getDb;

let dir: string, base: string, server: Server;
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'fleet-workspaces-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  const db = new DatabaseSync(join(dir, 'hub.db'));
  db.exec("CREATE TABLE workspace_state (api_key_id TEXT NOT NULL, name TEXT NOT NULL CHECK (name IN ('shell')), data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (api_key_id, name));"); db.close();
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
  ({ getDb } = await import('../src/db'));
  server = createServer((await import('../src/server')).createApp());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/fleet`;
});
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});
it('migrates one default and isolates workspace layouts, names, deletion and owners', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('a'), b = createKey('b');
  const req = (key: string, path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const old = { root: { type: 'pane', id: 'old', view: 'devices' } };
  const { closeDbForTests } = await import('../src/db'); closeDbForTests();
  const legacy = new DatabaseSync(join(dir, 'hub.db'));
  legacy.exec(`CREATE TABLE workspace_state (api_key_id TEXT, name TEXT, data TEXT, updated_at INTEGER, PRIMARY KEY (api_key_id, name));
    CREATE TABLE workspace_transaction_clients (api_key_id TEXT, client_id TEXT, sequence INTEGER, PRIMARY KEY (api_key_id, client_id));`);
  legacy.prepare('INSERT INTO workspace_state VALUES (?, ?, ?, ?)').run(a.id, 'shell', JSON.stringify(old), 42);
  legacy.prepare('INSERT INTO workspace_transaction_clients VALUES (?, ?, ?)').run(a.id, 'legacy', 3);
  legacy.close();
  const [one, again] = await Promise.all([req(a.key, '/workspaces'), req(a.key, '/workspaces')]);
  expect(one.status).toBe(200);
  const list = await one.json(), repeat = await again.json();
  expect(list.workspaces).toHaveLength(1); expect(repeat.defaultId).toBe(list.defaultId);
  expect(list.defaultId).toMatch(/^[0-9a-f-]{36}$/);
  expect(await (await req(a.key, `/workspaces/${list.defaultId}/pane-tree`)).json()).toEqual(old);
  expect(getDb().prepare('SELECT workspace_id, sequence FROM fleet_workspace_clients WHERE api_key_id = ?').get(a.id)).toEqual({ workspace_id: list.defaultId, sequence: 3 });
  expect((await req(a.key, '/shell')).status).toBe(404);
  expect((await req(a.key, '/shell', 'PUT', {})).status).toBe(404);
  expect((await req(a.key, '/shell/events')).status).toBe(404);
  expect((await req(a.key, '/shell/transactions', 'POST', {})).status).toBe(404);
  const created = await (await req(a.key, '/workspaces', 'POST', {})).json();
  expect(created.name).not.toBe(list.workspaces[0].name);
  expect((await req(a.key, `/workspaces/${created.id}`, 'PATCH', { name: `  ${list.workspaces[0].name.toUpperCase()}  ` })).status).toBe(409);
  expect((await req(a.key, `/workspaces/${created.id}`, 'PATCH', { name: 'Personal' })).status).toBe(200);
  const duplicate = await (await req(a.key, '/workspaces', 'POST', { copyFrom: list.defaultId })).json();
  expect(await (await req(a.key, `/workspaces/${duplicate.id}/pane-tree`)).json()).toEqual(old);
  expect((await req(a.key, `/workspaces/${duplicate.id}`, 'DELETE')).status).toBe(200);
  expect((await req(b.key, `/workspaces/${created.id}/pane-tree`)).status).toBe(404);
  const change = { path: [], before: { present: true, value: null }, after: { present: true, value: { root: { id: 'new' } } } };
  expect((await req(a.key, `/workspaces/${created.id}/pane-tree/transactions`, 'POST', { clientId: 'client', sequence: 1, changes: [change] })).status).toBe(200);
  expect(await (await req(a.key, `/workspaces/${list.defaultId}/pane-tree`)).json()).toEqual(old);
  expect((await req(a.key, `/workspaces/${created.id}`, 'DELETE')).status).toBe(200);
  expect((await req(a.key, `/workspaces/${created.id}/pane-tree`)).status).toBe(404);
  expect((await req(a.key, `/workspaces/${list.defaultId}`, 'DELETE')).status).toBe(200);
  const empty = await req(a.key, '/workspaces');
  expect(empty.status).toBe(200);
  expect(await empty.json()).toEqual({ workspaces: [], defaultId: '' });
  const first = await (await req(a.key, '/workspaces', 'POST', {})).json();
  expect(await (await req(a.key, `/workspaces/${first.id}/pane-tree`)).json()).toBeNull();
});

it('persists tab order without rewriting workspace layouts', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('order');
  const req = (path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const created = [] as Array<{ id: string; name: string }>;
  for (let index = 0; index < 3; index++) created.push(await (await req('/workspaces', 'POST', {})).json());
  const statesBefore = Object.fromEntries((getDb().prepare('SELECT id, data FROM fleet_workspaces WHERE api_key_id = ?').all(a.id) as Array<{ id: string; data: string | null }>).map(row => [row.id, row.data]));
  expect((await req(`/workspaces/${created[2].id}/reorder`, 'POST', { targetId: created[0].id, after: false })).status).toBe(200);
  const ordered = await (await req('/workspaces')).json();
  expect(ordered.workspaces.map((item: { id: string }) => item.id)).toEqual([created[2].id, created[0].id, created[1].id]);
  const rows = getDb().prepare('SELECT id, data, position FROM fleet_workspaces WHERE api_key_id = ? ORDER BY position').all(a.id) as Array<{ id: string; data: string | null; position: number }>;
  expect(rows.map(row => row.position)).toEqual([0, 1, 2]);
  expect(Object.fromEntries(rows.map(row => [row.id, row.data]))).toEqual(statesBefore);
  const appended = await (await req('/workspaces', 'POST', {})).json();
  expect((await (await req('/workspaces')).json()).workspaces.at(-1).id).toBe(appended.id);
});

it('broadcasts layout changes only to clients watching the same workspace', async () => {
  const { createKey } = await import('../src/auth');
  const key = createKey('events').key, headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const list = { defaultId: (await (await fetch(`${base}/workspaces`, { method: 'POST', headers, body: '{}' })).json()).id };
  const other = await (await fetch(`${base}/workspaces`, { method: 'POST', headers, body: '{}' })).json();
  const first = new AbortController(), second = new AbortController();
  const [a, b] = await Promise.all([list.defaultId, other.id].map((id, i) =>
    fetch(`${base}/workspaces/${id}/pane-tree/events`, { headers, signal: [first, second][i].signal })));
  const ar = a.body!.getReader(), br = b.body!.getReader();
  try {
    await Promise.all([ar.read(), br.read()]);
    const changes = [{ path: [], before: { present: true, value: null }, after: { present: true, value: { root: {} } } }];
    const response = await fetch(`${base}/workspaces/${list.defaultId}/pane-tree/transactions`, { method: 'POST', headers,
      body: JSON.stringify({ clientId: 'stream', sequence: 1, changes }) });
    expect(response.status).toBe(200);
    expect(new TextDecoder().decode((await ar.read()).value)).toContain('data:');
    expect(await Promise.race([br.read().then(() => 'event', () => 'closed'), new Promise(resolve => setTimeout(() => resolve('none'), 100))])).toBe('none');
  } finally { first.abort(); second.abort(); }
});
it('scopes transaction sequences to each workspace and preserves same-workspace conflicts', async () => {
  const { createKey } = await import('../src/auth');
  const key = createKey('transactions').key, headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const list = { defaultId: (await (await fetch(`${base}/workspaces`, { method: 'POST', headers, body: '{}' })).json()).id };
  const other = await (await fetch(`${base}/workspaces`, { method: 'POST', headers, body: '{}' })).json();
  const submit = (id: string, clientId: string, value: string) => fetch(`${base}/workspaces/${id}/pane-tree/transactions`, {
    method: 'POST', headers, body: JSON.stringify({ clientId, sequence: 1, changes: [{ path: [], before: { present: true, value: null }, after: { present: true, value: { root: value } } }] }),
  });
  expect((await submit(list.defaultId, 'same-client', 'first')).status).toBe(200);
  expect((await submit(other.id, 'same-client', 'second')).status).toBe(200);
  expect((await submit(list.defaultId, 'other-client', 'conflict')).status).toBe(409);
  expect(await (await fetch(`${base}/workspaces/${list.defaultId}/pane-tree`, { headers })).json()).toEqual({ root: 'first' });
  expect(await (await fetch(`${base}/workspaces/${other.id}/pane-tree`, { headers })).json()).toEqual({ root: 'second' });
});


async function enroll(key: string, body: { hostname: string; platform: string }): Promise<{ device_token: string }> {
  const mint = await fetch(`${base}/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  expect(mint.status).toBe(200);
  const { token } = await mint.json();
  const redeemed = await fetch(`${base}/enroll`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(redeemed.status).toBe(200);
  const pairing = await redeemed.json();
  const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');
  expect((await confirmFleetDevice(new URL(base).origin, pairing.device_token, body)).status).toBe(204);
  return pairing;
}

it('isolates devices by key and revokes credentials when the owning key is disabled or deleted', async () => {
  const { createKey, deleteKey, updateKey } = await import('../src/auth');
  const a = createKey('device-a'), b = createKey('device-b');
  const req = (key: string, path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const { device_token: token } = await enroll(a.key, { hostname: 'riko', platform: 'macOS' });
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const { authenticateFleetDevice } = await import('../src/fleetDevices');
  expect(authenticateFleetDevice(token)?.ownerId).toBe(a.id);
  expect(authenticateFleetDevice(a.key)).toBeNull();
  const device = (await (await req(a.key, '/devices')).json()).devices[0];
  expect((await (await req(b.key, '/devices')).json()).devices).toEqual([]);
  expect((await req(b.key, `/devices/${device.id}`, 'DELETE')).status).toBe(404);
  expect((await req(a.key, `/devices/${device.id}`, 'PATCH', { name: 'Studio' })).status).toBe(200);
  await req(a.key, '/workspaces', 'POST', {});
  updateKey(a.id, { enabled: false });
  expect(authenticateFleetDevice(token)).toBeNull();
  expect((await req(token, '/device/revoke', 'POST')).status).toBe(401);
  updateKey(a.id, { enabled: true });
  deleteKey(a.id);
  expect(authenticateFleetDevice(token)).toBeNull();
  expect((await req(token, '/device/revoke', 'POST')).status).toBe(401);
  expect(getDb().prepare('SELECT count(*) AS n FROM fleet_workspaces WHERE api_key_id = ?').get(a.id)).toEqual({ n: 0 });
});

it('revokes or deletes only the chosen device without removing its workspace', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('device-lifecycle');
  const req = (credential: string, path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const first = await enroll(a.key, { hostname: 'host', platform: 'Linux' }), second = await enroll(a.key, { hostname: 'host', platform: 'Linux' });
  const devices = (await (await req(a.key, '/devices')).json()).devices;
  const workspace = await (await req(a.key, '/workspaces', 'POST', {})).json();
  expect((await req(first.device_token, '/device/revoke', 'POST')).status).toBe(204);
  expect((await req(first.device_token, '/device/revoke', 'POST')).status).toBe(401);
  expect((await req(a.key, `/devices/${devices[1].id}`, 'DELETE')).status).toBe(204);
  expect((await req(second.device_token, '/device/revoke', 'POST')).status).toBe(401);
  expect((await req(a.key, `/workspaces/${workspace.id}/pane-tree`)).status).toBe(200);
});

it('preserves distinct user and device authentication after root router mounting', async () => {
  const { createKey } = await import('../src/auth');
  const key = createKey('boundaries').key;
  const headers = (credential: string) => ({ authorization: `Bearer ${credential}`, 'content-type': 'application/json' });
  expect((await fetch(`${base}/devices`)).status).toBe(401);
  expect((await fetch(`${base}/devices?provider=x&providerIsNull=1`, { headers: headers(key) })).status).toBe(200);
  const { device_token: token } = await enroll(key, { hostname: 'host', platform: 'Linux' });
  expect((await fetch(`${base}/devices`, { headers: headers(token) })).status).toBe(401);
  expect((await fetch(`${base}/device/transports`, { headers: headers(key) })).status).toBe(401);
  expect((await fetch(`${base}/device/transports`, { headers: headers(token) })).status).toBe(200);
  expect((await fetch(`${base}/device/unknown`, { headers: headers(token) })).status).toBe(404);
  expect((await fetch(`${base}/device/unknown`, { headers: headers(key) })).status).toBe(401);
  expect((await fetch(`${base}/device/revoke`, { method: 'POST', headers: headers(key) })).status).toBe(401);
  expect((await fetch(`${base}/device/revoke`, { method: 'POST', headers: headers(token) })).status).toBe(204);
  expect((await fetch(`${base}/device/transports`, { headers: headers(token) })).status).toBe(401);
  expect((await fetch(`${base}/api/fleet/devices`, { headers: headers(key) })).status).toBe(404);
});

it('keeps trusted-LAN onboarding separate from device token authentication', async () => {
  const previous = process.env.TRUSTED_LAN_MODE;
  process.env.TRUSTED_LAN_MODE = '1';
  try {
    const response = await fetch(`${base}/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'lan', platform: 'Linux' }) });
    expect(response.status).toBe(200);
    const { device_token: token } = await response.json();
    expect((await fetch(`${base}/devices`)).status).toBe(200);
    expect((await fetch(`${base}/device/transports`)).status).toBe(401);
    expect((await fetch(`${base}/device/transports`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect((await fetch(`${base}/devices`, { headers: { authorization: 'Bearer invalid' } })).status).toBe(401);
  } finally {
    if (previous === undefined) delete process.env.TRUSTED_LAN_MODE; else process.env.TRUSTED_LAN_MODE = previous;
  }
});
