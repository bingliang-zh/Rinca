import { expect, it, vi } from 'vitest';
import { fleetRealtime, getFleetConnectionRetryAt, subscribeToFleetRetrySchedule } from './realtime';

it('reports the scheduled socket retry and waits for its deadline', async () => {
  vi.useFakeTimers();
  const fetchTicket = vi.fn().mockResolvedValue({ ok: false, status: 503 });
  vi.stubGlobal('fetch', fetchTicket);
  const token = 'fleet-retry';
  const start = Date.now();
  const deadlines: (number | undefined)[] = [];
  const unsubscribe = subscribeToFleetRetrySchedule(() => deadlines.push(getFleetConnectionRetryAt(token)));
  const stop = fleetRealtime(token).watchNotice({ kind: 'workspaces' }, {
    ready: vi.fn(), event: vi.fn(), end: vi.fn(),
  });
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(deadlines).toEqual([start + 1000]);
    expect(fetchTicket).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(deadlines).toEqual([start + 1000, undefined, start + 3000]);
  } finally {
    unsubscribe();
    stop();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
