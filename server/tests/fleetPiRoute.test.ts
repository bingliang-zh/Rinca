import { expect, it, vi } from 'vitest';

import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({ get: vi.fn(), requestState: vi.fn(), deleteSession: vi.fn(), sessionImage: vi.fn(), sessionSnapshot: vi.fn() }));
vi.mock('../src/db', () => ({ getDb: () => ({ prepare: () => ({ get: mocks.get }) }) }));
vi.mock('../src/fleetConnections', () => ({ fleetConnections: { get: () => ({ requestState: mocks.requestState, deleteSession: mocks.deleteSession, sessionImage: mocks.sessionImage, sessionSnapshot: mocks.sessionSnapshot }) } }));
vi.mock('../src/auth', () => ({ TRUSTED_LAN_API_KEY_ID: 'lan' }));
import { fleetDeviceRouter } from '../src/fleetDevices';
import { paths } from '../src/paths';

it('only forwards state requests after checking device ownership', async () => {
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devicesByIdPiState) as any;
  const handler = route.route.stack[0].handle;
  const req = { params: { id: 'device' }, apiKey: { id: 'owner' } };
  const res = { sendStatus: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  mocks.get.mockReturnValueOnce(undefined).mockReturnValueOnce({});
  mocks.requestState.mockResolvedValue({ isStreaming: false });
  await handler(req, res);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
  expect(mocks.get).toHaveBeenCalledWith('device', 'owner');
  expect(mocks.requestState).not.toHaveBeenCalled();
  await handler(req, res);
  expect(res.json).toHaveBeenCalledWith({ isStreaming: false });
});

it('routes deletion only to the owner device', async () => {
  const res = { sendStatus: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  const req = { params: { id: 'device', session: 'session' }, apiKey: { id: 'owner' } };
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devicesByIdSessionsBySession && layer.route.methods.delete) as any;
  mocks.get.mockReturnValueOnce(undefined).mockReturnValue({});
  mocks.deleteSession.mockClear().mockResolvedValue({});
  await route.route.stack[0].handle(req, res);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
  expect(mocks.deleteSession).not.toHaveBeenCalled();
  await route.route.stack[0].handle(req, res);
  expect(mocks.deleteSession).toHaveBeenCalledWith('session');
  expect(res.sendStatus).toHaveBeenLastCalledWith(204);
});

function imageRoute() {
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devicesByIdSessionsBySessionImage) as any;
  const req = { params: { id: 'device', session: 'session', image: `0-1-${'a'.repeat(64)}` }, apiKey: { id: 'owner' } };
  const res = Object.assign(new EventEmitter(), { sendStatus: vi.fn(), writeHead: vi.fn(), write: vi.fn().mockReturnValue(true),
    end: vi.fn(), destroy: vi.fn(), setHeader: vi.fn(), destroyed: false, headersSent: false });
  return { handler: route.route.stack[0].handle, req, res };
}

it('only fetches valid image references from the owner device and streams bounded chunks', async () => {
  const { handler, req, res } = imageRoute();
  const chunk = Buffer.alloc(384 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(chunk);
  const bytes = chunk.length + 2;
  mocks.get.mockReturnValueOnce(undefined).mockReturnValue({});
  mocks.sessionImage.mockReset().mockResolvedValueOnce({ mimeType: 'image/png', bytes, data: chunk.toString('base64') })
    .mockResolvedValueOnce({ mimeType: 'image/png', bytes, data: 'AQI=' });
  await handler(req, res);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
  await handler({ ...req, params: { ...req.params, image: '../secret' } }, res);
  expect(res.sendStatus).toHaveBeenLastCalledWith(400);
  expect(mocks.sessionImage).not.toHaveBeenCalled();
  await handler(req, res);
  expect(mocks.sessionImage.mock.calls).toEqual([['session', req.params.image, 0], ['session', req.params.image, chunk.length]]);
  expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }));
  expect(res.write.mock.calls.map(([value]) => value.length)).toEqual([chunk.length, 2]);
  expect(res.end).toHaveBeenCalled();
});

it('does not serve mislabeled or active content', async () => {
  const { handler, req, res } = imageRoute();
  mocks.get.mockReturnValue({});
  const body = Buffer.from('<svg/>');
  for (const mimeType of ['image/svg+xml', 'image/png']) {
    mocks.sessionImage.mockResolvedValueOnce({ mimeType, bytes: body.length, data: body.toString('base64') });
    await handler(req, res);
    expect(res.sendStatus).toHaveBeenLastCalledWith(503);
  }
  expect(res.writeHead).not.toHaveBeenCalled();
});

it('does not request any further chunks after the browser disconnects during backpressure', async () => {
  const { handler, req, res } = imageRoute();
  const chunk = Buffer.alloc(384 * 1024);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(chunk);
  mocks.get.mockReturnValue({});
  mocks.sessionImage.mockReset().mockResolvedValue({ mimeType: 'image/png', bytes: chunk.length + 1, data: chunk.toString('base64') });
  res.write.mockImplementationOnce(() => {
    queueMicrotask(() => { res.destroyed = true; res.emit('close'); });
    return false;
  });
  await handler(req, res);
  expect(mocks.sessionImage).toHaveBeenCalledTimes(1);
  expect(res.end).not.toHaveBeenCalled();
});

it('maps a rejected pagination cursor to a 400 the Fleet chat can heal from', async () => {
  // The browser clears and remints a held `before` cursor only when the device
  // says the cursor itself is invalid, so the gateway's invalid_request must
  // arrive as a 400, never as a retryable 503.
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devicesByIdSessionsBySession && layer.route.methods.get) as any;
  const handler = route.route.stack[0].handle;
  const req = { params: { id: 'device', session: 'session' }, apiKey: { id: 'owner' }, query: { before: 'bm90LWV4aXN0aW5nOjE' } };
  const res = { sendStatus: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  mocks.get.mockReturnValue({});
  mocks.sessionSnapshot.mockReset().mockRejectedValue(Object.assign(Error('Invalid cursor'), { code: 'invalid_request' }));
  await handler(req, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json).toHaveBeenCalledWith({ error: 'Invalid cursor' });
});

it('refuses a malformed pagination cursor before waking the device', async () => {
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devicesByIdSessionsBySession && layer.route.methods.get) as any;
  const handler = route.route.stack[0].handle;
  const req = { params: { id: 'device', session: 'session' }, apiKey: { id: 'owner' }, query: { before: 'not base64url!' } };
  const res = { sendStatus: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  mocks.get.mockReturnValue({});
  mocks.sessionSnapshot.mockReset();
  await handler(req, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(mocks.sessionSnapshot).not.toHaveBeenCalled();
});
