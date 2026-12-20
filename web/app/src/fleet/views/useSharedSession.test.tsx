// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, render, renderHook } from '@testing-library/react';
import { selectWorkspaceRuntime } from '../api';
import useSharedSession from './useSharedSession';

const api = vi.hoisted(() => vi.fn());
vi.mock('../../harness/api', () => ({ agentApi: (_, runtime) => api(runtime) }));

/* A runtime that behaves like the real one: a snapshot carries the messages
   sent so far and a rising revision, and a change stream hands out the function
   that announces a new revision. */
function fakeRuntime() {
  const opened = [], log = { s1: [], fresh: [] }, head = { s1: 1, fresh: 1 };
  const calls = { session: 0, send: 0, command: 0, control: 0 };
  let announce;
  api.mockReturnValue({
    session: id => {
      calls.session += 1;
      return Promise.resolve({ id, revision: head[id], messages: [...(log[id] ?? [])] });
    },
    watchSession: (id, onRevision, _end, _ui, onReady) => {
      queueMicrotask(onReady);
      opened.push(id);
      announce = revision => onRevision(revision);
      return () => opened.splice(opened.indexOf(id), 1);
    },
    send: (id, text) => {
      calls.send += 1;
      log[id].push(text);
      return Promise.resolve({ operationId: 'op-1' });
    },
    create: (modelKey, thinkingLevel) => Promise.resolve({ state: { id: 'fresh', selection: { modelKey, thinkingLevel } } }),
    executeCommand: (id, text) => { calls.command += 1; return Promise.resolve({ action: text === '/compact' ? { kind: 'control', action: 'compact' } : text === '/new' ? { kind: 'new' } : text === '/clone' ? { kind: 'done' } : { kind: 'done' }, detail: { state: { id: text === '/clone' ? 'cloned' : id, title: text === '/clone' ? `${id} clone` : undefined }, revision: head[id] + 1, messages: [text] } }); },
    control: () => { calls.control += 1; return Promise.resolve({}); },
  });
  return { announce: revision => announce(revision), calls, head, opened };
}

it('releases its reference even when the first snapshot has not returned', async () => {
  const releaseReference = vi.fn().mockResolvedValue(undefined), session = vi.fn(() => new Promise(() => {}));
  api.mockReturnValue({ session, releaseReference, watchSession: () => () => {} });
  const page = renderHook(() => useSharedSession('pending', undefined, undefined, undefined, 'device-a'));
  await act(async () => { await Promise.resolve(); });
  expect(session).toHaveBeenCalledWith('pending', undefined, expect.any(String), expect.any(AbortSignal));
  const reference = session.mock.calls[0][2];
  page.unmount();
  expect(releaseReference).toHaveBeenCalledWith('pending', reference);
});

it('serves one snapshot and one stream to every pane showing a session', async () => {
  selectWorkspaceRuntime('r1');
  const runtime = fakeRuntime();
  const first = renderHook(() => useSharedSession('s1', () => {}));
  const second = renderHook(() => useSharedSession('s1', () => {}));
  await act(async () => { await Promise.resolve(); });
  expect(runtime.opened, 'one change stream for two panes').toEqual(['s1']);
  expect(runtime.calls.session, 'one shared subscription and recovery fetch').toBe(2);

  // One announced change refetches once and reaches both panes.
  runtime.head.s1 = 9;
  await act(async () => {
    runtime.announce(9);
    await vi.waitFor(() => expect(runtime.calls.session).toBe(3));
  });
  expect(first.result.current.detail.revision, 'the pane that did not hear it').toBe(9);
  expect(second.result.current.detail.revision).toBe(9);

  // Only the last pane to leave closes the stream.
  first.unmount();
  expect(runtime.opened, 'a stream stays while a pane shows it').toEqual(['s1']);
  second.unmount();
  expect(runtime.opened).toEqual([]);
});

it('sends slash text as an upstream message: hub commands no longer exist', async () => {
  selectWorkspaceRuntime('r1');
  const runtime = fakeRuntime();
  const shown = {};
  const page = renderHook(() => { shown.state = useSharedSession('s1', id => { shown.created = id; }); return shown.state; });
  await vi.waitFor(() => expect(shown.state.connection).toBe('live'));
  await act(async () => { await shown.state.send('/model'); });
  expect(shown.state.notice).toBe('');
  expect(runtime.calls.send).toBe(1);
  page.unmount();
});

it('adopts a created session so the draft becomes a shared snapshot', async () => {
  selectWorkspaceRuntime('r1');
  const runtime = fakeRuntime();
  const shown = {};
  const Harness = () => {
    const [id, adopt] = useState(null);
    shown.state = useSharedSession(id, adopt);
    return null;
  };
  const page = render(<Harness />);
  await act(async () => { await shown.state.send('hello'); });
  expect(runtime.calls.send).toBe(1);
  // The pane shows the session it created over the one stream that send opened,
  // rather than opening a second one for the adopted id.
  expect(shown.state.detail.messages).toEqual(['hello']);
  expect(runtime.opened).toEqual(['fresh']);
  act(() => page.unmount());
  expect(runtime.opened).toEqual([]);
});

it('publishes a command snapshot before the session list polls', async () => {
  selectWorkspaceRuntime('r1');
  const runtime = fakeRuntime();
  const shown = {}, details = [];
  const Harness = () => {
    const [id, adopt] = useState('s1');
    shown.state = useSharedSession(id, adopt, undefined, detail => details.push(detail));
    return null;
  };
  const page = render(<Harness />);
  await vi.waitFor(() => expect(shown.state.connection).toBe('live'));
  await act(async () => { await shown.state.executeCommand('/name Work'); });
  expect(details.at(-1)?.state).toMatchObject({ id: 's1' });
  page.unmount();
});

it('routes native commands through the command API and reflects the detail', async () => {
  selectWorkspaceRuntime('r1');
  const runtime = fakeRuntime();
  const shown = {};
  const Harness = () => {
    const [id, adopt] = useState('s1');
    shown.adopted = null;
    shown.created = id => { shown.adopted = id; adopt(id); };
    shown.state = useSharedSession(id, adopt);
    return null;
  };
  const page = render(<Harness />);
  await vi.waitFor(() => expect(shown.state.connection).toBe('live'));
  await act(async () => { await shown.state.executeCommand('/name Work'); });
  expect(runtime.calls.command).toBe(1);
  expect(shown.state.detail.messages).toEqual(['/name Work']);
  await act(async () => { await shown.state.executeCommand('/compact'); });
  expect(runtime.calls.control).toBe(1);
  await act(async () => { await shown.state.executeCommand('/new'); });
  await act(async () => {});
  page.unmount();
});

it('routes identical session IDs independently to each pane device', async () => {
  const sends = [], watches = [];
  api.mockImplementation(device => ({
    session: async () => ({ revision: 1, messages: [device] }),
    watchSession: (_id, _change, _end, _ui, ready) => { watches.push(device); queueMicrotask(ready); return () => {}; },
    send: async (id, text) => { sends.push([device, id, text]); },
  }));
  const first = renderHook(() => useSharedSession('same', undefined, undefined, undefined, 'device-a'));
  const second = renderHook(() => useSharedSession('same', undefined, undefined, undefined, 'device-b'));
  await act(async () => { await Promise.resolve(); });
  await vi.waitFor(() => expect(first.result.current.connection).toBe('live'));
  await act(async () => { await first.result.current.send('A'); await second.result.current.send('B'); });
  expect(sends).toEqual([['device-a', 'same', 'A'], ['device-b', 'same', 'B']]);
  expect(watches).toEqual(['device-a', 'device-b']);
  expect(first.result.current.detail.messages).toEqual(['device-a']);
  expect(second.result.current.detail.messages).toEqual(['device-b']);
  first.unmount(); second.unmount();
});

it('identifies a missing session without treating a missing device as deleted', async () => {
  api.mockImplementation(device => ({
    session: async () => { throw Object.assign(new Error(device === 'missing-device' ? 'Device not found' : 'Session not found'),
      { status: 404, code: device === 'missing-device' ? 'device_not_found' : undefined }); },
    watchSession: () => () => {},
  }));
  const missing = renderHook(() => useSharedSession('gone', undefined, undefined, undefined, 'online-device'));
  const device = renderHook(() => useSharedSession('gone', undefined, undefined, undefined, 'missing-device'));
  await vi.waitFor(() => expect(missing.result.current.missing).toBe(true));
  expect(device.result.current.missing).toBe(false);
  expect(device.result.current.error).toBe('Device not found');
  missing.unmount(); device.unmount();
});

it('applies pushed Pi UI immediately without refetching or regressing an in-flight snapshot', async () => {
  let announce, announceUi, resolveRefresh;
  const initial = { state: { id: 'push' }, messages: [], pi: { commands: [], ui: { revision: 1, prompt: null } } };
  const session = vi.fn().mockResolvedValueOnce(initial).mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
  api.mockReturnValue({ session, watchSession: (_id, cb, _end, onUi) => { announce = cb; announceUi = onUi; return () => {}; } });
  const page = renderHook(() => useSharedSession('push', undefined, undefined, undefined, 'device-push'));
  await act(async () => { await Promise.resolve(); });
  await act(async () => { announce({ type: 'changed' }); await Promise.resolve(); });
  const ui = { revision: 2, prompt: { id: 'new', kind: 'component', title: 'Pi', componentId: 'c', lines: ['new'] } };
  act(() => announceUi(ui));
  expect(page.result.current.detail.pi.ui).toEqual(ui);
  expect(session).toHaveBeenCalledTimes(2);
  await act(async () => { resolveRefresh(initial); await Promise.resolve(); });
  expect(page.result.current.detail.pi.ui).toEqual(ui);
  page.unmount();
});

it('abandons a stale recovery snapshot and never replays an uncertain prompt', async () => {
  let ended, ready, finishStale, staleSignal;
  const initial = { state: { id: 'recovery' }, messages: [{ id: '1', text: 'retained' }], pi: { commands: [] } };
  const session = vi.fn().mockResolvedValueOnce(initial)
    .mockImplementationOnce((_id, _cursor, _reference, signal) => new Promise(resolve => { staleSignal = signal; finishStale = resolve; }))
    .mockResolvedValue({ ...initial, messages: [{ id: '1', text: 'recovered' }] });
  const send = vi.fn().mockRejectedValueOnce(Object.assign(Error('Offline'), { status: 503, code: 'not_forwarded' }))
    .mockRejectedValueOnce(new TypeError('network failed'));
  api.mockReturnValue({ session, send, watchSession: (_id, _change, onEnd, _ui, onReady) => {
    ended = onEnd; ready = onReady; return () => {};
  } });
  const page = renderHook(() => useSharedSession('recovery', undefined, undefined, undefined, 'device-recovery'));
  await act(async () => {});
  act(() => { ready(); ended(); });
  expect(staleSignal.aborted).toBe(true);
  expect(page.result.current.connection).toBe('disconnected');
  expect(page.result.current.detail.messages[0].text).toBe('retained');
  await act(async () => { ready(); });
  await act(async () => { finishStale(initial); });
  expect(page.result.current.connection).toBe('live');
  expect(page.result.current.detail.messages[0].text).toBe('recovered');
  await act(async () => { expect(await page.result.current.send('hello')).toBe(false); });
  expect(page.result.current.outcomeUnknown).toBe(false);
  await act(async () => { await page.result.current.send('hello'); });
  await act(async () => { ended(); ready(); });
  expect(page.result.current.outcomeUnknown).toBe(true);
  expect(send).toHaveBeenCalledTimes(2);
  page.unmount();
});

it('waits for an uninvalidated snapshot after reconnecting', async () => {
  let end, ready, change, resolveRead;
  const snapshot = text => ({ state: { id: 'latest' }, messages: [{ id: '1', text }] });
  const session = vi.fn().mockResolvedValueOnce(snapshot('before'))
    .mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve; }))
    .mockResolvedValue(snapshot('latest'));
  api.mockReturnValue({ session, watchSession: (_id, onChange, onEnd, _ui, onReady) => {
    change = onChange; end = onEnd; ready = onReady; return () => {};
  } });
  const page = renderHook(() => useSharedSession('latest', undefined, undefined, undefined, 'reconnect-device'));
  await act(async () => {});
  act(() => { end(); ready(); change(); });
  await act(async () => { resolveRead(snapshot('stale')); });
  await vi.waitFor(() => expect(page.result.current.connection).toBe('live'));
  expect(page.result.current.detail.messages[0].text).toBe('latest');
  expect(session).toHaveBeenCalledTimes(3);
  page.unmount();
});

it('ignores command snapshots that return after reconnecting', async () => {
  let ready, end, finish;
  const session = vi.fn().mockResolvedValue({ state: { id: 'cmd' }, messages: ['current'] });
  api.mockReturnValue({ session, executeCommand: () => new Promise(resolve => { finish = resolve; }), watchSession: (_id, _change, onEnd, _ui, onReady) => { end = onEnd; ready = onReady; return () => {}; } });
  const page = renderHook(() => useSharedSession('cmd', undefined, undefined, undefined, 'command-reconnect'));
  await act(async () => { ready(); });
  let pending; act(() => { pending = page.result.current.executeCommand('/test'); end(); ready(); });
  await act(async () => { finish({ action: { kind: 'done' }, detail: { messages: ['stale'] } }); await pending; });
  expect(page.result.current.detail.messages).toEqual(['current']); page.unmount();
});
