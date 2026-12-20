export const FLEET_PROTOCOL_VERSION = 1;
export type FleetTransport = 'websocket' | 'quic';

let quicReady = false;
let quicEndpoint: { host: string; port: number } | undefined;

/** QUIC is advertised only after its listener starts and a public endpoint is known. */
export function setFleetHttp3Ready(value: boolean, endpoint?: { host: string; port: number }): void {
  quicReady = value;
  quicEndpoint = value ? endpoint : undefined;
}
export function supportedFleetTransports(): FleetTransport[] {
  return quicReady && quicEndpoint ? ['websocket', 'quic'] : ['websocket'];
}
export function fleetTransportDiscovery(): {
  protocol_version: number;
  transports: FleetTransport[];
  endpoints?: { quic: { host: string; port: number } };
} {
  return {
    protocol_version: FLEET_PROTOCOL_VERSION,
    transports: supportedFleetTransports(),
    ...(quicReady && quicEndpoint ? { endpoints: { quic: quicEndpoint } } : {}),
  };
}


/**
 * Chooses one transport for an attempt. Automatic selection prefers WebSocket,
 * an explicit selection never falls back, and an unavailable choice is null.
 */
export function selectFleetTransport(
  hub: readonly FleetTransport[],
  gateway: readonly FleetTransport[],
  explicit?: FleetTransport,
): FleetTransport | null {
  if (explicit) return hub.includes(explicit) && gateway.includes(explicit) ? explicit : null;
  return (['websocket', 'quic'] as const).find(transport => hub.includes(transport) && gateway.includes(transport)) ?? null;
}
