import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get: vi.fn(), all: vi.fn(), online: new Set<string>(), revisions: {} as Record<string, string | null | undefined> }));
vi.mock('../src/db', () => ({ getDb: () => ({ prepare: () => ({ get: mocks.get, all: mocks.all }) }) }));
vi.mock('../src/fleetConnections', () => ({
  fleetConnections: { get: (id: string) => (mocks.online.has(id) ? {} : undefined), revision: (id: string) => mocks.revisions[id] },
}));
import { fleetDeviceRouter } from '../src/fleetDevices';
import { paths } from '../src/paths';
import { latestFleetGatewayRevision } from '../src/fleetGatewayDownload';

it('flags only online devices whose revision differs from the served one', async () => {
  const route = fleetDeviceRouter.stack.find((layer: any) => layer.route?.path === paths.fleet.devices) as any;
  const res = { json: vi.fn(), setHeader: vi.fn() };
  const run = async () => {
    res.json.mockClear();
    await route.route.stack[0].handle({ apiKey: { id: 'owner' } }, res);
    return res.json.mock.lastCall[0].devices as Array<{ id: string; gatewayUpgradable: boolean }>;
  };

  const latest = latestFleetGatewayRevision()!;
  mocks.all.mockReturnValue([{ id: 'current' }, { id: 'stale' }, { id: 'legacy' }]);
  mocks.online = new Set(['current', 'stale', 'legacy']);
  mocks.revisions = { current: latest, stale: 'f'.repeat(64) };
  expect((await run()).map(device => device.gatewayUpgradable)).toEqual([false, true, true]);

  mocks.online = new Set();
  expect((await run()).every(device => !device.gatewayUpgradable)).toBe(true);
});
