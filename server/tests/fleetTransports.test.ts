import { expect, it } from 'vitest';
import { FLEET_PROTOCOL_VERSION, setFleetHttp3Ready, fleetTransportDiscovery } from '../src/fleetTransports';

it('includes QUIC only with both a ready listener and an external endpoint', () => {
  setFleetHttp3Ready(false);
  expect(fleetTransportDiscovery()).toEqual({ protocol_version: FLEET_PROTOCOL_VERSION, transports: ['websocket'] });
  setFleetHttp3Ready(true, { host: 'hub.example.com', port: 443 });
  expect(fleetTransportDiscovery()).toEqual({
    protocol_version: FLEET_PROTOCOL_VERSION,
    transports: ['websocket', 'quic'],
    endpoints: { quic: { host: 'hub.example.com', port: 443 } },
  });
});
