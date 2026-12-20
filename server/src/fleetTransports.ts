export const FLEET_PROTOCOL_VERSION = 1;

/** Browser-side HTTP/3 at the public proxy is not a device transport. */
export function fleetTransportDiscovery() {
  return { protocol_version: FLEET_PROTOCOL_VERSION, transports: ['websocket'] as const };
}
