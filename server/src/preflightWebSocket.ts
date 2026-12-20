import { ServerResponse, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Request, RequestHandler, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { isAuthorizedAdminSession } from './admin';
import { getAdminPreflightJobSnapshot } from './preflightJob';
import { trackUpgradedSocket } from './upgradedConnections';

const PREFLIGHT_WS_PATH = '/admin/api/preflight/ws';
const SNAPSHOT_POLL_MS = 250;
const CONNECTION_PING_MS = 30_000;

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  if (!socket.destroyed) {
    socket.write([
      `HTTP/1.1 ${status} ${message}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(message)}`,
      '',
      message,
    ].join('\r\n'));
  }
  socket.destroy();
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function isSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  try {
    const originUrl = new URL(origin);
    const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim();
    const expectedProtocol = forwardedProto || ('encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http');
    return originUrl.host === host && originUrl.protocol === `${expectedProtocol}:`;
  } catch {
    return false;
  }
}

function runSessionMiddleware(
  middleware: RequestHandler,
  req: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  return new Promise((resolve, reject) => {
    middleware(req as Request, response as unknown as Response, (error?: unknown) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function createAdminPreflightWebSocketUpgradeHandler(
  sessionMiddleware: RequestHandler,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean {
  const websocketServer = new WebSocketServer({ noServer: true });

  websocketServer.on('connection', (client) => {
    const untrack = trackUpgradedSocket(client, upgraded => upgraded.terminate());
    client.once('close', untrack);
    let lastRevision = -1;
    let alive = true;
    const sendLatest = () => {
      if (client.readyState !== WebSocket.OPEN) return;
      try {
        const snapshot = getAdminPreflightJobSnapshot();
        if (snapshot.revision === lastRevision) return;
        lastRevision = snapshot.revision;
        client.send(JSON.stringify(snapshot));
      } catch {
        // A transient DB read error is retried on the next revision poll.
      }
    };
    sendLatest();
    const snapshotTimer = setInterval(sendLatest, SNAPSHOT_POLL_MS);
    snapshotTimer.unref();
    const pingTimer = setInterval(() => {
      if (!alive) {
        client.terminate();
        return;
      }
      alive = false;
      client.ping();
    }, CONNECTION_PING_MS);
    pingTimer.unref();
    client.on('pong', () => {
      alive = true;
    });
    client.on('message', () => {
      client.close(1008, 'Preflight WebSocket is read-only.');
    });
    client.once('close', () => {
      clearInterval(snapshotTimer);
      clearInterval(pingTimer);
    });
  });

  return (req, socket, head) => {
    if (requestPath(req) !== PREFLIGHT_WS_PATH) return false;
    if (!isSameOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return true;
    }

    const response = new ServerResponse(req);
    void runSessionMiddleware(sessionMiddleware, req, response).then(() => {
      if (!isAuthorizedAdminSession(req as Request)) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      websocketServer.handleUpgrade(req, socket, head, (client) => {
        websocketServer.emit('connection', client, req);
      });
    }, () => rejectUpgrade(socket, 500, 'Internal Server Error'));
    return true;
  };
}
