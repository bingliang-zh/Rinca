// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import useSharedSession from './useSharedSession';
import type { AgentMessage } from '../../harness/api';

const api = vi.hoisted(() => vi.fn());
vi.mock('../../harness/api', () => ({ agentApi: (_, runtime) => api(runtime) }));

const msg = (id: number, text = `text ${id}`): AgentMessage => ({ id: String(id), role: 'user', text });
const page = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => msg(from + index));
const head = (messages: AgentMessage[], before?: string | null) => ({ state: { id: 'session' }, messages, before });

function watched(session: (id: string, before?: string) => Promise<ReturnType<typeof head> & { state: unknown }> | never) {
  let change: () => void = () => {};
  api.mockReturnValue({
    session: vi.fn(session),
    watchSession: (_id: string, onChange: () => void, _end: unknown, _ui: unknown, onReady: () => void) => {
      change = onChange;
      queueMicrotask(onReady);
      return () => {};
    },
  });
  return { change: () => act(async () => { change(); await Promise.resolve(); await Promise.resolve(); }) };
}

async function live(hook: { result: { current: Awaited<ReturnType<typeof useSharedSession>> } }) {
  await act(async () => { await Promise.resolve(); });
  expect(hook.result.current.connection, 'the stream is live').toBe('live');
}

it('drops a before cursor the rebuilt transcript no longer addresses instead of stranding upward scroll', async () => {
  // Open a long session and page one older slice back, holding cursor 'c2'.
  let compacted = false;
  const session = vi.fn(async (_id: string, before?: string) => before === 'c1'
    ? head(page(60, 79), 'c2')
    : (compacted ? head([msg(0, 'Compacted summary')], null) : head(page(80, 99), 'c1')));
  const runtime = watched(session);
  const hook = renderHook(() => useSharedSession('paged', undefined, undefined, undefined, 'device-paged'));
  await live(hook);
  await act(async () => { await hook.result.current.loadOlder(); });
  expect(hook.result.current.detail?.before).toBe('c2');
  expect(hook.result.current.detail?.messages.map(message => message.id)).toEqual(page(60, 99).map(message => message.id));

  // Pi compacts: the transcript collapses to a summary that fits one page, so
  // the loaded window addresses content the device no longer has.
  compacted = true;
  await runtime.change();
  expect(hook.result.current.detail?.messages.map(message => message.id)).toEqual(['0']);
  // Keeping the old cursor strands scroll: hasOlder stays true while every
  // loadOlder against the dead cursor comes back an invalid cursor.
  expect(hook.result.current.detail?.before, 'a cursor the rebuilt transcript no longer addresses must not survive a refresh').toBe(null);
  hook.unmount();
});

it('keeps loaded history and its deeper cursor when a refresh overlaps the loaded window', async () => {
  const session = vi.fn(async (_id: string, before?: string) => before === 'c1'
    ? head(page(60, 79), 'c2')
    : head(page(90, 99), 'c1'));
  const runtime = watched(session);
  const hook = renderHook(() => useSharedSession('overlap', undefined, undefined, undefined, 'device-overlap'));
  await live(hook);
  await act(async () => { await hook.result.current.loadOlder(); });
  expect(hook.result.current.detail?.messages[0].id).toBe('60');

  // A streaming change whose page overlaps the loaded window: the pane must
  // keep everything it paged back plus the fresher copy, and its own deeper
  // cursor — continuity is proven, so the cursor is still valid.
  await runtime.change();
  const ids = hook.result.current.detail?.messages.map(message => message.id);
  expect(ids?.[0], 'the paged-back beginning survives an overlapping refresh').toBe('60');
  expect(ids?.at(-1)).toBe('99');
  expect(hook.result.current.detail?.before).toBe('c2');
  hook.unmount();
});

it('heals upward scroll when the device rejects the held cursor as invalid', async () => {
  let heads = 0;
  const session = vi.fn(async (_id: string, before?: string) => {
    if (before === 'dead') throw Object.assign(Error('Invalid cursor'), { status: 400 });
    if (before === 'fresh') return head(page(0, 9), null);
    return ++heads === 1 ? head(page(80, 99), 'dead') : head(page(80, 99), 'fresh');
  });
  api.mockReturnValue({ session, watchSession: (_id, _c, _e, _ui, onReady) => { queueMicrotask(onReady); return () => {}; } });
  const hook = renderHook(() => useSharedSession('heal', undefined, undefined, undefined, 'device-heal'));
  await live(hook);

  // The held cursor points into a transcript the device rebuilt under it.
  await act(async () => { await hook.result.current.loadOlder(); });
  // Healing: not a permanent error banner, and not the same dead cursor
  // retried forever — an authoritative snapshot replaces the window and hands
  // back a cursor the device just minted.
  await act(async () => { await vi.waitFor(() => expect(hook.result.current.detail?.before).toBe('fresh'), { timeout: 2000 }); });
  expect(hook.result.current.error).toBe('');
  expect(hook.result.current.detail?.messages[0].id).toBe('80');
  await act(async () => { await hook.result.current.loadOlder(); });
  expect(hook.result.current.detail?.messages[0].id, 'upward scroll works again').toBe('0');
  hook.unmount();
});

it('bounds the reconnect gap fill and falls back to the authoritative page', async () => {
  // The pane sits at window 70..89 (cursor 'k6') while the device produced a
  // huge backlog during the disconnect.
  const older = (cursor: string) => {
    const from = Number(cursor.slice(1)) * 10;
    return head(page(from, from + 9), `k${Number(cursor.slice(1)) - 1}`);
  };
  let backlog = false;
  const session = vi.fn(async (_id: string, before?: string) => before === undefined
    ? (backlog ? head(page(180, 189), 'k17') : head(page(80, 89), 'k7'))
    : older(before as string));
  const runtime = watched(session);
  const hook = renderHook(() => useSharedSession('gap', undefined, undefined, undefined, 'device-gap'));
  await live(hook);
  await act(async () => { await hook.result.current.loadOlder(); });
  expect(hook.result.current.detail?.messages[0].id).toBe('70');
  const reads = session.mock.calls.length;

  // One change event must not chain dozens of 700 KiB gap pages: the catch-up
  // is bounded, and the authoritative page then wins outright.
  backlog = true;
  await runtime.change();
  await act(async () => { await vi.waitFor(() => expect(hook.result.current.detail?.messages[0].id).toBe('100'), { timeout: 2000 }); });
  expect(session, 'gap fill stays bounded to eight older pages per refresh').toHaveBeenCalledTimes(reads + 1 + 8);
  expect(hook.result.current.detail?.before).toBe('k9');
  hook.unmount();
});
