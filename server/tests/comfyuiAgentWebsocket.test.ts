import { createServer, Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import WebSocket from 'ws';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
let dir: string;
let server: Server;
let url: string;
let owner: { id: string; key: string };
let sockets: WebSocket[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-ws-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  vi.resetModules();
  (await import('../src/serviceConfig')).saveServiceConfig({
    comfyuiBaseUrl: 'http://worker.test',
  });
  owner = (await import('../src/auth')).createKey('ws');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string) =>
      String(path).endsWith('/system_stats')
        ? Response.json({ system: { argv: ['main.py'] } })
        : Response.json({
            queue_running: [[1, 'other']],
            queue_pending: [[2, 'other2']],
          }),
    ),
  );
  const { upgradeComfyUIAgent } = await import('../src/comfyuiAgentWebsocket');
  server = createServer();
  server.on('upgrade', (req, socket, head) =>
    upgradeComfyUIAgent(req, socket as any, head),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `ws://127.0.0.1:${(server.address() as any).port}/api/comfyui/ws`;
});
afterEach(async () => {
  for (const s of sockets) {
    s.terminate();
  }
  sockets = [];
  await new Promise<void>((r) => server.close(() => r()));
  (await import('../src/comfyuiJobs')).stopComfyUIJobMonitorForTests();
  (await import('../src/db')).closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
async function connect(key = owner.key) {
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${key}` },
  });
  sockets.push(ws);
  await once(ws, 'open');
  return ws;
}
let seq = 0;
async function request(ws: WebSocket, type: string, data: unknown) {
  const request_id = String(++seq);
  const result = once(ws, 'message');
  ws.send(JSON.stringify({ version: 1, request_id, type, data }));
  const [bytes] = await result;
  return JSON.parse(bytes.toString());
}
it('closes an active upgraded socket when runtime shutdown is requested', async () => {
  const ws = await connect();
  const closed = once(ws, 'close');
  (await import('../src/upgradedConnections')).closeUpgradedSockets();
  const [code] = await closed;
  expect(code).toBe(1006);
});

it('partially accepts submissions and idempotently retries them across connections', async () => {
  const ws = await connect();
  const tasks = [
    { submission_id: 'first', prompt: {} },
    { submission_id: 'invalid' },
    { submission_id: 'second', prompt: {} },
  ];
  const r = await request(ws, 'tasks.submit', { tasks });
  expect(r.data.results).toHaveLength(3);
  expect(r.data.results[1].error.code).toBe('invalid_request');
  const other = await connect();
  const replay = await request(other, 'tasks.submit', { tasks: [tasks[0]] });
  expect(replay.data.results[0].task_id).toBe(r.data.results[0].task_id);
  const conflict = await request(other, 'tasks.submit', {
    tasks: [{ ...tasks[0], prompt: { different: {} } }],
  });
  expect(conflict.data.results[0].error.code).toBe('submission_conflict');
  expect(
    (await import('../src/db'))
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM comfyui_jobs')
      .get(),
  ).toEqual({ n: 2 });
  const lookup = await request(ws, 'tasks.get', {
    ids: [r.data.results[0].task_id],
  });
  expect(lookup.data.results[0].status).toBe('queued');
  const cancel = await request(ws, 'tasks.cancel', {
    ids: [r.data.results[0].task_id],
  });
  expect(cancel.data.results[0].cancelled).toBe(true);
});
it('streams binary uploads and returns verified reuse without a second transfer', async () => {
  const ws = await connect();
  const bytes = Buffer.from('frame split input');
  const meta = {
    filename: 'input.png',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const begin = await request(ws, 'files.upload.begin', meta);
  expect(begin.data.upload_required).toBe(true);
  ws.send(bytes.subarray(0, 4), { binary: true, fin: false });
  ws.send(bytes.subarray(4), { binary: true, fin: true });
  const done = await request(ws, 'files.upload.finish', {
    transfer_id: begin.data.transfer_id,
  });
  expect(done.data.file_id).toBeTruthy();
  const reuse = await request(ws, 'files.upload.begin', meta);
  expect(reuse.data.upload_required).toBe(false);
  expect(reuse.data.file.input_ref).toContain('hub/');
  const unsupported = await request(ws, 'files.read', {});
  expect(unsupported.error.code).toBe('unsupported_operation');
});
it('validates complete JSON before inserting and rejects missing arrays', async () => {
  const ws = await connect();
  let next = once(ws, 'message');
  ws.send(
    '{"version":1,"request_id":"bad","type":"tasks.submit","data":{"tasks":[{"submission_id":"bad","prompt":{}}]}} trailing',
  );
  expect(JSON.parse((await next)[0].toString()).error).toBeTruthy();
  expect(
    (await import('../src/db'))
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM comfyui_jobs')
      .get(),
  ).toEqual({ n: 0 });
  const r = await request(ws, 'tasks.submit', {});
  expect(r.error.code).toBe('invalid_request');
});
it('accepts control messages above 8 MiB and batches above 100 items', async () => {
  const ws = await connect();
  const tasks = Array.from({ length: 101 }, (_, i) => ({
    submission_id: `large-${i}`,
    prompt: i === 0 ? { note: 'x'.repeat(8 * 1024 * 1024 + 1) } : {},
  }));
  const r = await request(ws, 'tasks.submit', { tasks });
  expect(r.data.results).toHaveLength(101);
  expect(r.data.results.every((x: any) => x.task_id)).toBe(true);
}, 20000);
it('hides foreign tasks and enforces key revocation on existing connections', async () => {
  const ws = await connect();
  const r = await request(ws, 'tasks.submit', {
    tasks: [{ submission_id: 'owned', prompt: {} }],
  });
  const other = (await import('../src/auth')).createKey('other');
  const foreign = await connect(other.key);
  const q = await request(foreign, 'tasks.get', {
    ids: [r.data.results[0].task_id, 'missing'],
  });
  expect(q.data.results[0].error).toEqual(q.data.results[1].error);
  const closed = once(ws, 'close');
  (await import('../src/auth')).updateKey(owner.id, { enabled: false });
  ws.send(
    JSON.stringify({
      version: 1,
      request_id: 'revoked',
      type: 'tasks.get',
      data: { ids: [] },
    }),
  );
  await closed;
});
it('immediately closes an existing agent connection when ComfyUI access is revoked', async () => {
  const ws = await connect();
  const closed = once(ws, 'close');
  (await import('../src/auth')).updateKey(owner.id, { extraProviders: { comfyui: false } });
  await Promise.race([
    closed,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('revoked socket remained open')), 600)),
  ]);
});

it('shares progress feeds across agents without replacing native UI connections', async () => {
  const { WebSocketServer } = await import('ws');
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  try {
    (await import('../src/serviceConfig')).saveServiceConfig({
      comfyuiBaseUrl: `http://127.0.0.1:${(upstream.address() as any).port}`,
    });
    const first = await connect();
    const second = await connect();
    const submitted = await request(first, 'tasks.submit', {
      tasks: [{ submission_id: 'feed', prompt: {} }],
    });
    const id = submitted.data.results[0].task_id;
    const db = (await import('../src/db')).getDb();
    db.prepare(
      "UPDATE comfyui_jobs SET status='running',prompt_id='upstream-owned' WHERE id=?",
    ).run(id);
    await request(first, 'tasks.subscribe', { ids: [id] });
    await request(second, 'tasks.subscribe', { ids: [id] });
    await vi.waitFor(() => expect(upstream.clients.size).toBe(1), {
      timeout: 5000,
    });
    // Wait for both per-connection polling cycles to attach their listeners.
    await new Promise((r) => setTimeout(r, 100));
    const events: any[][] = [[], []];
    first.on('message', (b) => events[0].push(JSON.parse(b.toString())));
    second.on('message', (b) => events[1].push(JSON.parse(b.toString())));
    for (const client of upstream.clients) {
      client.send(
        JSON.stringify({ type: 'progress', data: { prompt_id: 'foreign' } }),
      );
      client.send(
        JSON.stringify({
          type: 'progress',
          data: { prompt_id: 'upstream-owned', value: 1 },
        }),
      );
    }
    await vi.waitFor(() =>
      expect(
        events.every((list) => list.some((e) => e.type === 'tasks.progress')),
      ).toBe(true),
    );
    expect(
      events
        .flat()
        .filter((e) => e.type === 'tasks.progress')
        .every((e) => e.data.progress.prompt_id === 'upstream-owned'),
    ).toBe(true);
    db.prepare("UPDATE comfyui_jobs SET source='native' WHERE id=?").run(id);
    await request(first, 'tasks.unsubscribe', { ids: [id] });
    await request(second, 'tasks.unsubscribe', { ids: [id] });
    await vi.waitFor(() => expect(upstream.clients.size).toBe(0));
    await request(first, 'tasks.subscribe', { ids: [id] });
    await new Promise((r) => setTimeout(r, 2200));
    expect(upstream.clients.size).toBe(0);
  } finally {
    for (const client of upstream.clients) client.terminate();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
}, 10000);
it('rejects unmasked, reserved, invalid continuation and malformed close frames', async () => {
  const frames = [
    Buffer.from([0x81, 0]),
    Buffer.from([0xc1, 0x80, 0, 0, 0, 0]),
    Buffer.from([0x80, 0x80, 0, 0, 0, 0]),
    Buffer.from([0x88, 0x81, 0, 0, 0, 0, 0]),
    Buffer.from([0x81, 0xfe, 0, 1, 0, 0, 0, 0, 0]),
  ];
  for (const frame of frames) {
    const ws = await connect();
    const closed = once(ws, 'close');
    (ws as any)._socket.write(frame);
    await closed;
  }
});
