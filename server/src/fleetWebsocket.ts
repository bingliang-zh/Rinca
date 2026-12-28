import type { Server as HttpServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { paths } from './paths';
import { authenticateDeviceConnection, fleetTokenFromAuthorization } from './fleetDevices';
import { deviceArrivalAllowed } from './networkMode';
import { attachDeviceConnection, FLEET_MAX_MESSAGE_BYTES } from './fleetDeviceConnection';
const HEARTBEAT_INTERVAL_MS = 30_000;
const activeClients = new Set<WebSocket>();

/** Closes upgraded Fleet sockets before HTTP listener draining. */
export function closeFleetWebSockets(): void {
  for (const client of activeClients) client.close(1001, 'Server shutdown');
}

/**
 * Registers the standard WebSocket transport (RFC 6455). Device authentication
 * happens before the upgrade is completed.
 */
export function registerFleetWebSocketUpgrade(server: HttpServer): void {
  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: FLEET_MAX_MESSAGE_BYTES,
    handleProtocols: () => false,
  });
  const route = paths.fleet.device.connect;

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://fleet.invalid').pathname;
    if (pathname !== route) return;
    // Spec 63 mode binding: on auth-on Hubs the device connection only ever
    // arrives over the tailnet; a plain-network upgrade is refused exactly
    // like a plain-network HTTP request.
    if (!deviceArrivalAllowed(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const token = fleetTokenFromAuthorization(req.headers.authorization);
    const auth = token ? authenticateDeviceConnection(token) : null;
    if (!auth || !token) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    websocketServer.handleUpgrade(req, socket, head, client => accept(client, auth, token));
  });

  function accept(client: WebSocket, auth: { kind: 'fleet' | 'engine'; deviceId: string; ownerId: string }, token: string): void {
    const connectedAt = Date.now();
    let alive = true;
    let terminatedByHeartbeat = false;
    const device = attachDeviceConnection(auth, token, message => {
      if (client.readyState !== client.OPEN) throw Error('Device disconnected');
      client.send(message);
    }, () => client.close(1008, 'Unauthorized'));
    activeClients.add(client);
    client.on('error', error => console.error('[hub] Fleet WebSocket error:', error instanceof Error ? error.message : error));
    client.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) {
        terminatedByHeartbeat = true;
        console.warn(`[hub] Fleet WebSocket heartbeat timeout: device=${auth.deviceId} kind=${auth.kind} afterMs=${Date.now() - connectedAt}`);
        client.terminate();
        return;
      }
      alive = false;
      client.ping();
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    client.on('close', (code) => {
      activeClients.delete(client);
      clearInterval(heartbeat);
      device.detach();
      if (!terminatedByHeartbeat && code !== 1000 && code !== 1001) {
        console.warn(`[hub] Fleet WebSocket closed: device=${auth.deviceId} kind=${auth.kind} code=${code} afterMs=${Date.now() - connectedAt}`);
      }
    });
    client.on('message', data => device.receive(data.toString()));
  }
}
