import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hashPassword } from '../src/security';
import { fleetConnections } from '../src/fleetConnections';

let dir: string, base: string, server: Server;
beforeEach(async () => {
  vi.resetModules(); dir = mkdtempSync(join(tmpdir(), 'fleet-transport-'));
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
  await new Promise<void>(resolve => server.close(() => resolve()));
  (await import('../src/db')).closeDbForTests(); delete process.env.AI_PROXY_HUB_DATA_DIR;
  rmSync(dir, { recursive: true, force: true });
});
it('advertises transports, accepts the standard WebSocket, and closes it when the device is removed', async () => {
  const { createKey } = await import('../src/auth');
  const { fleetPublicDeviceRouter } = await import('../src/fleetDevices');
  expect(fleetPublicDeviceRouter).toBeDefined();
  const key = createKey('transport').key;
  const req = (path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const onboard = await req('/api/fleet/onboard', 'POST', { hostname: 'riko', platform: 'macOS' });
  const token = (await onboard.json()).device_token;
  const advertised = await (await fetch(`${base}/api/fleet/device/transports`, { headers: { authorization: `Bearer ${token}` } })).json();
  expect(advertised).toEqual({ protocol_version: 1, transports: ['websocket'] });
  const device = (await (await req('/api/fleet/devices')).json()).devices[0];
  const { authenticateFleetDevice } = await import('../src/fleetDevices');
  expect(authenticateFleetDevice(token)).toEqual({ deviceId: device.id, ownerId: expect.any(String) });
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/api/fleet/device/connect`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', error => reject(error)); socket.once('unexpected-response', (_req, res) => reject(new Error(`upgrade ${res.statusCode}`))); });
  await req(`/api/fleet/devices/${device.id}`, 'DELETE');
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  expect(await closed).toBe(1008);
  expect(fleetConnections.get(device.id)).toBeUndefined();
});

it('returns session image bytes to the owner over the existing device WebSocket only', async () => {
  const { createKey } = await import('../src/auth');
  const owner = createKey('image owner').key, other = createKey('image non-owner').key;
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  const onboard = await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers: { ...auth(owner), 'content-type': 'application/json' },
    body: JSON.stringify({ hostname: 'image source', platform: 'macOS' }) });
  const { device_token } = await onboard.json();
  const { devices: [device] } = await (await fetch(`${base}/api/fleet/devices`, { headers: auth(owner) })).json();
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: auth(device_token) });
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAAMIM/4EAAB/uBfsL2WiLAAAAAElFTkSuQmCC', 'base64');
    const image = `0-1-${'a'.repeat(64)}`;
    const requests: unknown[] = [];
    socket.on('message', raw => {
      const { id, op, params } = JSON.parse(raw.toString());
      requests.push([op, params]);
      socket.send(JSON.stringify({ v: 1, type: 'response', id, ok: true, result: { mimeType: 'image/png', bytes: png.length, data: png.toString('base64') } }));
    });
    const url = `${base}/api/fleet/devices/${device.id}/sessions/test-session/images/${image}`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: auth(other) })).status).toBe(404);
    expect(requests).toEqual([]);
    const response = await fetch(url, { headers: auth(owner) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(requests).toEqual([['session.image', { session: 'test-session', image, offset: 0 }]]);
  } finally {
    await new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.close(); });
  }
});

it('closes a protocol-error socket without crashing the Hub', async () => {
  const { createKey } = await import('../src/auth');
  const key = createKey('error').key;
  const request = await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'error', platform: 'macOS' }) });
  const token = (await request.json()).device_token;
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>(resolve => socket.once('open', resolve));
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  socket.send(Buffer.alloc(2 * 1024 * 1024));
  expect(await closed).toBe(1009);
});

it('closes active fleet WebSockets when the runtime is shutting down', async () => {
  const { createKey } = await import('../src/auth');
  const key = createKey('shutdown').key;
  const request = await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ hostname: 'shutdown', platform: 'macOS' }) });
  const token = (await request.json()).device_token;
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise<void>(resolve => socket.once('open', resolve));
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  (await import('../src/fleetWebsocket')).closeFleetWebSockets();
  expect(await closed).toBe(1001);
});

it('does not exhaust the Fleet limit through normal terminal polling and input', async () => {
  const key = (await import('../src/auth')).createKey('terminal').key;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const terminal = `${base}/api/fleet/devices/missing/sessions/missing/terminal`;
  for (let i = 0; i < 250; i++) expect((await fetch(terminal, { headers })).status).toBe(404);
  expect((await fetch(`${terminal}/input`, { method: 'POST', headers, body: JSON.stringify({ data: 'x' }) })).status).toBe(404);
  expect((await fetch(`${base}/api/fleet/devices`, { headers })).status).toBe(200);
});

it('delivers subscribed terminal output over SSE and unsubscribes on browser disconnect', async () => {
  const key = (await import('../src/auth')).createKey('terminal stream').key;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const onboard = await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers, body: JSON.stringify({ hostname: 'stream', platform: 'macOS' }) });
  const { device_token } = await onboard.json();
  const { devices: [device] } = await (await fetch(`${base}/api/fleet/devices`, { headers })).json();
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${device_token}` } });
  const controller = new AbortController();
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    let subscribed: string | undefined, unsubscribed: string | undefined;
    socket.on('message', raw => {
      const { id, op, params } = JSON.parse(raw.toString());
      if (op === 'session.subscribe') subscribed = params.subscription;
      if (op === 'session.unsubscribe') unsubscribed = params.subscription;
      socket.send(JSON.stringify({ v: 1, type: 'response', id, ok: true, result: {} }));
    });
    const res = await fetch(`${base}/api/fleet/devices/${device.id}/sessions/session/events?mode=terminal`, { headers, signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    const decode = new TextDecoder();
    expect(decode.decode((await reader.read()).value)).toContain('"type":"ready"');
    const push = (subscription: string, data: string) => socket.send(JSON.stringify({ v: 1, type: 'event', op: 'session.event', subscription, event: { type: 'terminal', cursor: 1, reset: false, data, stream: 'test' } }));
    push('other-subscription', 'unrelated');
    push(subscribed!, 'terminal output');
    const payload = decode.decode((await reader.read()).value);
    expect(payload).toContain('terminal output');
    expect(payload).not.toContain('unrelated');
    controller.abort();
    await vi.waitFor(() => expect(unsubscribed).toBe(subscribed));
  } finally {
    controller.abort();
    await new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.close(); });
  }
});

it('forwards one validated local UI response to the owning device', async () => {
  const key = (await import('../src/auth')).createKey('ui').key;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers, body: JSON.stringify({ hostname: 'ui', platform: 'macOS' }) });
  const device = (await (await fetch(`${base}/api/fleet/devices`, { headers })).json()).devices[0];
  const respond = vi.fn().mockResolvedValue({});
  const { fleetConnections: connections } = await import('../src/fleetConnections');
  connections.attach(device.id, 'owner', { close() {}, respondSessionUi: respond });
  const url = `${base}/api/fleet/devices/${device.id}/sessions/session/ui/response`;
  expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ dialogId: 'dialog', value: 'Beta' }) })).status).toBe(200);
  expect(respond).toHaveBeenCalledWith('session', 'dialog', 'Beta');
  expect((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ dialogId: 'dialog', value: {} }) })).status).toBe(400);
  expect(respond).toHaveBeenCalledTimes(1);
  connections.closeDevice(device.id);
});

it('pushes Pi UI projections over the subscribed chat SSE stream', async () => {
  const key = (await import('../src/auth')).createKey('ui stream').key;
  const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const onboard = await fetch(`${base}/api/fleet/onboard`, { method: 'POST', headers, body: JSON.stringify({ hostname: 'ui-stream', platform: 'macOS' }) });
  const { device_token } = await onboard.json();
  const { devices: [device] } = await (await fetch(`${base}/api/fleet/devices`, { headers })).json();
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/device/connect', { headers: { authorization: `Bearer ${device_token}` } });
  const controller = new AbortController();
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    let subscription = '';
    socket.on('message', raw => {
      const { id, op, params } = JSON.parse(raw.toString());
      if (op === 'session.subscribe') subscription = params.subscription;
      socket.send(JSON.stringify({ v: 1, type: 'response', id, ok: true, result: {} }));
    });
    const res = await fetch(`${base}/api/fleet/devices/${device.id}/sessions/s/events?mode=chat`, { headers, signal: controller.signal });
    const reader = res.body!.getReader(), decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain('"type":"ready"');
    const ui = { revision: 1, prompt: { id: 'p', kind: 'component', componentId: 'c', title: 'Models', lines: ['next'] } };
    socket.send(JSON.stringify({ v: 1, type: 'event', op: 'session.event', subscription, event: { type: 'ui', ui } }));
    expect(decoder.decode((await reader.read()).value)).toContain('"lines":["next"]');
  } finally {
    controller.abort();
    await new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.close(); });
  }
});

it('multiplexes workspaces, Chat and TUI without crossing owners or closing the socket', async () => {
  const { createKey } = await import('../src/auth');
  const { fleetConnections: connections } = await import('../src/fleetConnections');
  const owner = createKey('browser Fleet'), other = createKey('other Fleet');
  const post = (path: string, key: string, body = {}) => fetch(base + '/api/fleet/' + path, { method: 'POST',
    headers: { origin: base, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const onboard = { hostname: 'stream', platform: 'macOS' };
  const ownToken = (await (await post('onboard', owner.key, onboard)).json()).device_token;
  const otherToken = (await (await post('onboard', other.key, onboard)).json()).device_token;
  const device = async (key: string) => (await (await fetch(base + '/api/fleet/devices', { headers: { authorization: `Bearer ${key}` } })).json()).devices[0].id as string;
  const mine = await device(owner.key), theirs = await device(other.key);
  const stop = vi.fn(), resize = vi.fn().mockResolvedValue({}), interrupt = vi.fn().mockResolvedValue({});
  const streams = new Map<string, (event: import('../src/fleetConnections').FleetSessionEvent) => void>();
  connections.attach(mine, owner.id, { close() {}, terminalResize: resize, abortSession: interrupt, subscribeSession: async (session, _stream, publish) => {
    streams.set(session, publish); return () => stop(session);
  } });
  const { ticket } = await (await post('browser/ticket', owner.key)).json();
  const socket = new WebSocket(base.replace('http', 'ws') + '/api/fleet/browser/connect', ['fleet.v1', `ticket.${ticket}`], { origin: base });
  const inbox: Array<Record<string, any>> = [];
  socket.on('message', data => inbox.push(JSON.parse(data.toString())));
  try {
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    const send = (frame: object) => socket.send(JSON.stringify(frame));
    const attach = (id: string, topic: object) => send({ type: 'subscribe', id, topic });
    attach('list', { kind: 'workspaces' });
    attach('chat', { kind: 'session', mode: 'chat', device: mine, session: 'chat' });
    attach('tui', { kind: 'session', mode: 'terminal', device: mine, session: 'tty' });
    attach('foreign', { kind: 'sessions', device: theirs });
    attach('replies', { kind: 'replies' });
    await vi.waitFor(() => expect(inbox.filter(frame => frame.type === 'ready').map(frame => frame.id).sort()).toEqual(['chat', 'list', 'replies', 'tui']));
    expect(inbox).toContainEqual(expect.objectContaining({ type: 'end', id: 'foreign', status: 404 }));
    await post('workspaces', owner.key);
    streams.get('chat')!({ type: 'ui', ui: { revision: 1, prompt: null } });
    streams.get('tty')!({ type: 'terminal', cursor: 7, reset: false, data: 'output', stream: 'pty' });
    send({ type: 'request', id: 'size', op: 'terminal.resize', device: mine, session: 'tty', params: { cols: 80, rows: 24 } });
    await vi.waitFor(() => {
      for (const id of ['list', 'chat', 'tui']) expect(inbox).toContainEqual(expect.objectContaining({ id, type: 'event' }));
      expect(inbox).toContainEqual(expect.objectContaining({ id: 'size', type: 'result', ok: true }));
    });
    expect(resize).toHaveBeenCalledWith('tty', 80, 24);
    send({ type: 'request', id: 'abort-terminal', op: 'session.abort', device: mine, session: 'tty' });
    send({ type: 'request', id: 'abort-chat', op: 'session.abort', device: mine, session: 'chat' });
    await vi.waitFor(() => {
      expect(inbox).toContainEqual(expect.objectContaining({ id: 'abort-terminal', type: 'result', ok: false, code: 'not_forwarded' }));
      expect(inbox).toContainEqual(expect.objectContaining({ id: 'abort-chat', type: 'result', ok: true }));
    });
    expect(interrupt.mock.calls).toEqual([['chat']]);
    send({ type: 'unsubscribe', id: 'tui' });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith('tty'));
    expect(socket.readyState).toBe(WebSocket.OPEN);

    const { attachFleetDevice } = await import('../src/fleetDeviceConnection');
    const attached = attachFleetDevice({ deviceId: mine, ownerId: owner.id }, ownToken, () => {}, () => {});
    const foreign = attachFleetDevice({ deviceId: theirs, ownerId: other.id }, otherToken, () => {}, () => {});
    try {
      const completionId = crypto.randomUUID();
      const complete = (session: string) => JSON.stringify({ v: 1, type: 'event', op: 'reply.completed', device: theirs, session, completionId });
      foreign.receive(complete('foreign'));
      attached.receive(complete(''));
      attached.receive(complete('chat'));
      await vi.waitFor(() => expect(inbox.filter(frame => frame.id === 'replies' && frame.type === 'event')).toEqual([
        { type: 'event', id: 'replies', event: { type: 'reply.completed', device: mine, session: 'chat', completionId } },
      ]));
    } finally { foreign.close(); attached.close(); }
  } finally {
    if (socket.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => { socket.once('close', () => resolve()); socket.close(); });
    connections.closeDevice(mine);
  }
});
