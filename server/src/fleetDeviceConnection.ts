import { onApiKeyChange } from './auth';
import { authenticateDeviceConnection } from './fleetDevices';
import { attachEngineHardware } from './engineHardwareFrames';
import { fleetConnections, type FleetConnection } from './fleetConnections';
import { createFleetPiRpc } from './fleetPiRpc';
import { notifyFleetNotice } from './fleetBrowserEvents';

export const FLEET_MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * Attaches one authenticated device socket on any transport. Engine devices
 * speak the hardware frame protocol; fleet devices speak the Pi wire
 * protocol. Both share the connection lifecycle and transports (spec 63).
 */
export function attachDeviceConnection(
  auth: { kind: 'fleet' | 'engine'; deviceId: string; ownerId: string },
  token: string,
  send: (message: string) => void,
  closeTransport: () => void,
) {
  return auth.kind === 'engine'
    ? attachEngineHardware(auth, token, send, closeTransport)
    : attachFleetDevice(auth, token, send, closeTransport);
}

/** Both device transports share the connection lifecycle and Pi wire protocol. */
export function attachFleetDevice(
  { deviceId, ownerId }: { deviceId: string; ownerId: string },
  token: string,
  send: (message: string) => void,
  closeTransport: () => void,
) {
  const rpc = createFleetPiRpc(send);
  let closed = false;
  const unsubscribe = onApiKeyChange(ownerId, () => {
    if (!authenticateDeviceConnection(token) && fleetConnections.get(deviceId) === tracked) tracked.close();
  });
  const { receive, close, ...operations } = rpc;
  const tracked: FleetConnection = {
    ...operations,
    close() {
      if (closed) return;
      detach();
      closeTransport();
    },
  };
  function detach() {
    if (closed) return;
    closed = true;
    unsubscribe();
    close();
    fleetConnections.detach(deviceId, tracked);
  }
  fleetConnections.attach(deviceId, ownerId, tracked);
  return {
    close: tracked.close,
    detach,
    receive(raw: string) {
      if (closed || fleetConnections.get(deviceId) !== tracked) return;
      try {
        const message = JSON.parse(raw);
        if (message?.v === 1 && message.type === 'event' && message.op === 'gateway.revision') {
          const { revision } = message;
          if (revision === null || (typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision))) {
            fleetConnections.setRevision(deviceId, tracked, revision);
          }
          return;
        }
        if (message?.v === 1 && message.type === 'event' && message.op === 'sessions.changed') {
          notifyFleetNotice(ownerId, { kind: 'sessions', device: deviceId });
          return;
        }
        if (message?.v === 1 && message.type === 'event' && message.op === 'reply.completed') {
          const { session, completionId } = message;
          if (typeof session === 'string' && session.length > 0 && session.length <= 256 &&
              typeof completionId === 'string' && /^[a-f0-9-]{36}$/.test(completionId)) {
            notifyFleetNotice(ownerId, { kind: 'replies' }, { type: 'reply.completed', device: deviceId, session, completionId });
          }
          return;
        }
      } catch {}
      receive(raw);
    },
  };
}
