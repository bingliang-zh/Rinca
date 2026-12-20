import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';
const realFetch = globalThis.fetch.bind(globalThis);
let dataDir = '', baseUrl = '';
let server: Server | null = null;
async function listen(instance: Server): Promise<string> {
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('missing test server address');
  return `http://127.0.0.1:${address.port}`;
}
beforeEach(async () => {
  vi.resetModules();
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-ws-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  const legacy = new DatabaseSync(join(dataDir, 'hub.db'));
  legacy.exec("CREATE TABLE workspace_state (api_key_id TEXT NOT NULL, name TEXT NOT NULL CHECK (name IN ('shell', 'kanban')), data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (api_key_id, name)); INSERT INTO workspace_state VALUES ('legacy', 'shell', '{\"root\":{}}', 42), ('legacy', 'kanban', '{}', 43);");
  legacy.close();
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1,
  }));
  server = createServer((await import('../src/server')).createApp());
  baseUrl = await listen(server);
});
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  try { (await import('../src/db')).closeDbForTests(); } catch { /* no-op */ }
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});
it('migrates shell documents and persists owner-isolated preferences across reopening', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('a'), b = createKey('b');
  const db = (await import('../src/db')).getDb();
  expect(db.prepare("SELECT data, updated_at FROM fleet_workspaces WHERE api_key_id = 'legacy'").get()).toEqual({ data: '{"root":{}}', updated_at: 42 });
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'workspace_state'").get()).toBeUndefined();
  expect(db.prepare("SELECT preview_refresh FROM data_inventory WHERE object_name = 'fleet_device_order'").get()).toEqual({ preview_refresh: 'keep' });
  for (const surface of ['devices-order']) {
    const url = `${baseUrl}/api/fleet/${surface}`;
    const send = (key: string, body: unknown) => realFetch(url, {
      method: 'PUT', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const first = await realFetch(url, { headers: { authorization: `Bearer ${a.key}` } });
    expect(first.headers.get('ratelimit')).toBe('limit=240, remaining=239, reset=60');
    expect(await first.json()).toBeNull();
    const document = surface === 'shell' ? { root: { view: 'kanban', history: { past: Array.from({ length: 1600 }, (_, i) => ({ view: 'rich', session: `s${i}`, runtime: 'device-a' })), future: [] } } } : { ids: ['b', 'a'] };
    expect((await send(a.key, document)).status).toBe(200);
    await send(b.key, { ids: [] });
    (await import('../src/db')).closeDbForTests();
    const stored = await (await realFetch(url, { headers: { authorization: `Bearer ${a.key}` } })).json();
    expect(stored).toEqual(document);
    if (surface === 'shell') {
      expect((await send(a.key, { data: 'x'.repeat(4 * 1024 * 1024) })).status).toBe(413);
      expect(await (await realFetch(url, { headers: { authorization: `Bearer ${a.key}` } })).json()).toEqual(document);
    }
    expect((await realFetch(url)).status).toBe(401);
    expect((await send(a.key, [1, 2])).status).toBe(400);
    const unknown = await realFetch(`${baseUrl}/api/fleet/nope`, { headers: { authorization: `Bearer ${a.key}` } });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).not.toContain('Unknown workspace surface');
  }
});

it('commits guarded transactions atomically, supports retries, and isolates owners', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('a'), b = createKey('b');
  const created = await realFetch(`${baseUrl}/api/fleet/workspaces`, { method: 'POST', headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' }, body: '{}' });
  const { id } = await created.json();
  const url = `${baseUrl}/api/fleet/workspaces/${id}/pane-tree`;
  const send = (key: string, path: string, method: string, body: unknown) => realFetch(url + path, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  (await import('../src/db')).getDb().prepare('UPDATE fleet_workspaces SET data = ? WHERE id = ?').run(JSON.stringify({ root: { a: 0, b: 0 } }), id);
  const change = (path: string, before: unknown, after: unknown) => ({ path: ['root', path], before: { present: true, value: before }, after: { present: true, value: after } });
  const tx = (clientId: string, sequence: number, changes: unknown[]) => ({ clientId, sequence, changes });
  const first = tx('client-a', 1, [change('a', 0, 1)]);
  expect((await send(a.key, '/transactions', 'POST', first)).status).toBe(200);
  expect((await send(a.key, '/transactions', 'POST', tx('client-b', 1, [change('b', 0, 2)]))).status).toBe(200);
  expect(await (await send(a.key, '/transactions', 'POST', first)).json()).toMatchObject({ document: { root: { a: 1, b: 2 } } });
  expect((await send(a.key, '/transactions', 'POST', tx('client-a', 1, [change('a', 1, 9)]))).status).toBe(409);
  expect((await send(a.key, '/transactions', 'POST', tx('client-c', 1, [change('a', 0, 3)]))).status).toBe(409);
  // A later failed guard must not apply an earlier change in the same transaction.
  expect((await send(a.key, '/transactions', 'POST', tx('client-d', 1, [change('a', 1, 4), change('b', 0, 5)]))).status).toBe(409);
  expect((await send(a.key, '/transactions', 'POST', tx('client-d', 1, [change('a', 1, 'x'.repeat(4 * 1024 * 1024))]))).status).toBe(413);
  expect(await (await realFetch(url, { headers: { authorization: `Bearer ${a.key}` } })).json()).toEqual({ root: { a: 1, b: 2 } });
  // Rejected writes do not consume their sequence.
  expect((await send(a.key, '/transactions', 'POST', tx('client-d', 1, [change('a', 1, 4)]))).status).toBe(200);
  expect((await send(a.key, '/transactions', 'POST', tx('client-d', 2, [change('a', 4, 1)]))).status).toBe(200);
  expect((await send(a.key, '', 'PUT', { root: {} })).status).toBe(404);
  expect(await (await realFetch(url, { headers: { authorization: `Bearer ${a.key}` } })).json()).toEqual({ root: { a: 1, b: 2 } });
  expect((await realFetch(url, { headers: { authorization: `Bearer ${b.key}` } })).status).toBe(404);
});

it('announces committed transactions only to the owning event stream', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('a'), b = createKey('b');
  const create = (key: string) => realFetch(`${baseUrl}/api/fleet/workspaces`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' }).then(r => r.json());
  const [first, second] = await Promise.all([create(a.key), create(b.key)]);
  const url = `${baseUrl}/api/fleet/workspaces/${first.id}/pane-tree`, otherUrl = `${baseUrl}/api/fleet/workspaces/${second.id}/pane-tree`, ac = new AbortController(), bc = new AbortController();
  const open = (target: string, key: string, signal: AbortSignal) => realFetch(`${target}/events`, { headers: { authorization: `Bearer ${key}` }, signal });
  const [one, two] = await Promise.all([open(url, a.key, ac.signal), open(otherUrl, b.key, bc.signal)]);
  const ar = one.body!.getReader(), br = two.body!.getReader();
  try {
    await Promise.all([ar.read(), br.read()]);
    const change = { path: [], before: { present: true, value: null }, after: { present: true, value: { root: {} } } };
    const result = await realFetch(`${url}/transactions`, { method: 'POST', headers: { authorization: `Bearer ${a.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'events-test', sequence: 1, changes: [change] }) });
    expect(result.status).toBe(200);
    expect(new TextDecoder().decode((await ar.read()).value)).toContain('data:');
    const other = await Promise.race([br.read().then(() => 'event', () => 'closed'), new Promise(resolve => setTimeout(() => resolve('none'), 100))]);
    expect(other).toBe('none');
  } finally { ac.abort(); bc.abort(); }
});
