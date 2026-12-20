import { paths } from './paths';
import { authenticateDeviceConnection, fleetTokenFromAuthorization } from './fleetDevices';
import { attachDeviceConnection, FLEET_MAX_MESSAGE_BYTES } from './fleetDeviceConnection';
import { setFleetHttp3Ready } from './fleetTransports';

const MAX_QUEUED_BYTES = 4 * FLEET_MAX_MESSAGE_BYTES;

type Http3Socket = {
  id: string;
  path: string;
  headers: { get(name: string): string | null };
  send(data: string | ArrayBuffer | ArrayBufferView): Promise<boolean>;
  close(code?: number, reason?: string): Promise<boolean>;
};
type Http3Server = {
  handle(handlers: Record<string, unknown>): unknown;
  start(config: Record<string, unknown>): Promise<unknown>;
  stop(options?: Record<string, unknown>): Promise<unknown>;
};
type Http3Module = { HTTP3Server: new () => Http3Server };

let activeServer: { server: Http3Server; disconnect: () => void } | undefined;

/** Standard RFC 9220 transport for the same Fleet protocol as TCP WebSocket. */
export function createFleetHttp3Handlers() {
  const connections = new Map<Http3Socket, ReturnType<typeof attachDeviceConnection>>();
  function disconnect() {
    for (const connection of connections.values()) connection.close();
    connections.clear();
  }
  const handlers = {
    webSocket(socket: Http3Socket): boolean {
      if (socket.path !== paths.fleet.device.connect) return false;
      const token = fleetTokenFromAuthorization(socket.headers.get('authorization'));
      const auth = token ? authenticateDeviceConnection(token) : null;
      if (!auth || !token) return false;
      let queuedBytes = 0;
      const connection = attachDeviceConnection(auth, token, message => {
        const bytes = Buffer.byteLength(message);
        if (bytes > FLEET_MAX_MESSAGE_BYTES || queuedBytes + bytes > MAX_QUEUED_BYTES) {
          queueMicrotask(connection.close);
          throw Error('Fleet HTTP/3 send limit exceeded');
        }
        queuedBytes += bytes;
        void socket.send(message).then(sent => {
          if (!sent) connection.close();
        }, connection.close).finally(() => { queuedBytes -= bytes; });
      }, () => { void socket.close(1008, 'Fleet connection closed').catch(() => {}); });
      connections.set(socket, connection);
      return true;
    },
    webSocketMessage(socket: Http3Socket, data: string | Uint8Array): void {
      connections.get(socket)?.receive(typeof data === 'string' ? data : Buffer.from(data).toString());
    },
    webSocketClose(socket: Http3Socket): void {
      connections.get(socket)?.detach();
      connections.delete(socket);
    },
  };
  return { ...handlers, disconnect };
}

/** Starts only with explicit TLS material; remains unavailable otherwise. */
export async function startFleetHttp3(): Promise<boolean> {
  const certificateFile = process.env.FLEET_HTTP3_CERT_FILE;
  const privateKeyFile = process.env.FLEET_HTTP3_KEY_FILE;
  const publicHost = process.env.FLEET_HTTP3_PUBLIC_HOST;
  const internalPort = Number(process.env.FLEET_HTTP3_PORT || 4433);
  const publicPort = Number(process.env.FLEET_HTTP3_PUBLIC_PORT || 4433);
  const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!certificateFile || !privateKeyFile || !publicHost || !validPort(internalPort) || !validPort(publicPort) || activeServer) return false;
  // Node's require(esm) loads this ESM package only when QUIC is configured.
  const { HTTP3Server } = require('@http3-server/server') as Http3Module;
  const server = new HTTP3Server();
  const { disconnect, ...handlers } = createFleetHttp3Handlers();
  server.handle(handlers);
  await server.start({
    address: process.env.FLEET_HTTP3_ADDRESS || '0.0.0.0',
    port: internalPort,
    certificateFile,
    privateKeyFile,
    maxWebSocketMessageBytes: FLEET_MAX_MESSAGE_BYTES,
  });
  activeServer = { server, disconnect };
  setFleetHttp3Ready(true, { host: publicHost, port: publicPort });
  return true;
}

export async function stopFleetHttp3(): Promise<void> {
  const active = activeServer;
  activeServer = undefined;
  setFleetHttp3Ready(false);
  active?.disconnect();
  await active?.server.stop({ gracePeriodMs: 0 });
}
