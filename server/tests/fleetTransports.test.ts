import { expect, it, vi } from 'vitest';
import { fleetTransportDiscovery } from '../src/fleetTransports';

it('advertises only TCP WebSocket, even with retired HTTP/3 settings', () => {
  vi.stubEnv('FLEET_HTTP3_PUBLIC_HOST', 'retired.invalid');
  try {
    expect(fleetTransportDiscovery()).toEqual({ protocol_version: 1, transports: ['websocket'] });
  } finally {
    vi.unstubAllEnvs();
  }
});
