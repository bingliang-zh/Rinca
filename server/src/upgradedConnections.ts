import type { EventEmitter } from 'node:events';

type UpgradedSocket = EventEmitter & { destroy?(): void; terminate?(): void };

const activeSockets = new Set<{ close(): void }>();

/** Tracks a completed upgrade and returns its unregister callback. */
export function trackUpgradedSocket<T extends UpgradedSocket>(socket: T, close: (socket: T) => void): () => void {
  const entry = { close: () => { untrack(); close(socket); } };
  activeSockets.add(entry);
  const untrack = () => activeSockets.delete(entry);
  socket.once('close', untrack);
  return untrack;
}

/** Closes all tracked upgraded sockets, including raw and ws clients. */
export function closeUpgradedSockets(): void {
  for (const entry of [...activeSockets]) entry.close();
}
