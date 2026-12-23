import { expect, it, vi } from 'vitest';
import { createFleetPiRpc } from '../src/fleetPiRpc';

it('correlates a mocked gateway response and rejects pending requests on close', async () => {
  const send = vi.fn();
  const rpc = createFleetPiRpc(send);
  const pending = rpc.requestState();
  const request = JSON.parse(send.mock.calls[0][0]);
  rpc.receive(JSON.stringify({ v: 1, type: 'response', id: request.id, ok: true, result: { isStreaming: false } }));
  await expect(pending).resolves.toEqual({ isStreaming: false });
  const disconnected = rpc.requestState();
  rpc.close();
  await expect(disconnected).rejects.toThrow('Device disconnected');
});

it('accepts a cold session creation after the ordinary RPC timeout without replaying it', async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(), rpc = createFleetPiRpc(send);
    const pending = rpc.createSession();
    vi.advanceTimersByTime(30_000);
    const { id } = JSON.parse(send.mock.calls[0][0]);
    rpc.receive(JSON.stringify({ v: 1, type: 'response', id, ok: true, result: { id: 'cold' } }));
    await expect(pending).resolves.toEqual({ id: 'cold' });
    expect(send).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('forwards bounded Pi UI events only to the subscribed chat stream', async () => {
  const send = vi.fn(), event = vi.fn();
  const rpc = createFleetPiRpc(send);
  const opening = rpc.subscribeSession('s', { mode: 'chat' }, event, () => {});
  const request = JSON.parse(send.mock.calls[0][0]);
  rpc.receive(JSON.stringify({ v: 1, type: 'response', id: request.id, ok: true, result: {} }));
  await opening;
  const ui = { revision: 2, prompt: { id: 'p', componentId: 'c', kind: 'component', title: 'Models', lines: ['one'] } };
  const message = { v: 1, type: 'event', op: 'session.event', subscription: request.params.subscription, event: { type: 'ui', ui } };
  rpc.receive(JSON.stringify(message));
  expect(event).toHaveBeenCalledExactlyOnceWith({ type: 'ui', ui });
  rpc.receive(JSON.stringify({ ...message, event: { type: 'ui', ui: { revision: 3, prompt: { ...ui.prompt, lines: 'bad' } } } }));
  expect(event).toHaveBeenCalledTimes(1);
  rpc.close();
});

it('preserves the ordered terminal replay boundary from the gateway', async () => {
  const send = vi.fn(), event = vi.fn(), rpc = createFleetPiRpc(send);
  const opening = rpc.subscribeSession('s', { mode: 'terminal' }, event, () => {});
  const request = JSON.parse(send.mock.calls[0][0]);
  rpc.receive(JSON.stringify({ v: 1, type: 'response', id: request.id, ok: true, result: {} }));
  await opening;
  const boundary = { type: 'terminal', cursor: 3, data: '', reset: false, stream: 's', replayComplete: true };
  rpc.receive(JSON.stringify({ v: 1, type: 'event', op: 'session.event', subscription: request.params.subscription, event: boundary }));
  expect(event).toHaveBeenCalledExactlyOnceWith(boundary);
  rpc.close();
});
