import { Response } from 'express';
import { IncomingMessage } from 'http';

interface ClientStreamState {
  res: Response;
  heartbeatMs: number;
  heartbeatFrame: string;
  onAbort?: () => void;
  /** Set false for JSON streams, which do not pause heartbeats on upstream data. */
  pauseHeartbeatOnUpstreamData?: boolean;
}

interface ClientStreamLifecycle {
  attachUpstream(upstream: IncomingMessage): void;
  noteUpstreamData(): void;
  finish(): boolean;
  canWrite(): boolean;
}

/**
 * Share the lifecycle behavior used by both public response shapes: an early
 * heartbeat, termination on client close, upstream cleanup, and safe writes.
 */
function startClientStream(state: ClientStreamState): ClientStreamLifecycle {
  const { res, heartbeatMs, heartbeatFrame, onAbort, pauseHeartbeatOnUpstreamData } = state;
  let upstream: IncomingMessage | null = null;
  let finished = false;
  let dataStarted = false;
  const heartbeat = setInterval(() => {
    const paused = pauseHeartbeatOnUpstreamData && dataStarted;
    if (!finished && !res.destroyed && !paused) res.write(heartbeatFrame);
  }, heartbeatMs);

  const finish = (): boolean => {
    if (finished) return false;
    finished = true;
    clearInterval(heartbeat);
    if (!res.destroyed) res.end();
    return true;
  };

  res.on('close', () => {
    if (!finish()) return;
    onAbort?.();
    upstream?.destroy();
  });

  return {
    attachUpstream(nextUpstream: IncomingMessage) {
      if (finished || res.destroyed) {
        nextUpstream.destroy();
        return;
      }
      upstream = nextUpstream;
    },
    finish,
    canWrite: () => !finished && !res.destroyed,
    noteUpstreamData() {
      dataStarted = true;
    },
  };
}

export type StreamProtocol = 'anthropic' | 'openai';

export const OPENAI_SSE_OPEN_FRAME = ': ai-proxy-hub stream open\n\n';
export const OPENAI_SSE_KEEPALIVE_FRAME = ': keep-alive\n\n';
export const ANTHROPIC_SSE_PING_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n';

export interface ClientSseStream {
  attachUpstream(upstream: IncomingMessage): void;
  noteUpstreamData(): void;
  writeError(protocol: StreamProtocol, message: string): void;
  finish(): boolean;
}

export interface ClientJsonStream {
  attachUpstream(upstream: IncomingMessage): void;
  write(raw: string | Buffer): boolean;
  writeError(message: string): void;
  finish(): boolean;
}

export interface ClientSseStreamOptions {
  openFrame?: string;
  keepaliveFrame?: string;
  heartbeatMs?: number;
  onAbort?: () => void;
}

export interface ClientJsonStreamOptions
  extends Pick<ClientSseStreamOptions, 'heartbeatMs' | 'onAbort'> {
  protocol: StreamProtocol;
}

export function openClientSseStream(res: Response, options: ClientSseStreamOptions = {}): ClientSseStream {
  const openFrame = options.openFrame ?? OPENAI_SSE_OPEN_FRAME;
  const keepaliveFrame = options.keepaliveFrame ?? OPENAI_SSE_KEEPALIVE_FRAME;

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(openFrame);
  const lifecycle = startClientStream({
    res,
    heartbeatMs: options.heartbeatMs ?? 10_000,
    heartbeatFrame: keepaliveFrame,
    onAbort: options.onAbort,
    pauseHeartbeatOnUpstreamData: true,
  });

  return {
    attachUpstream: lifecycle.attachUpstream,
    // Called on the first upstream byte: the stream now carries its own
    // liveness, so stop the hub-side keepalives.
    noteUpstreamData: lifecycle.noteUpstreamData,

    writeError(protocol: StreamProtocol, message: string) {
      if (!lifecycle.canWrite()) return;
      if (protocol === 'anthropic') {
        res.write(`event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message },
        })}\n\n`);
        return;
      }
      // OpenAI protocol: a bare `data:` frame that only carries an `error`
      // field and no event `type` is not a classifiable Responses SSE event —
      // the Codex client ignores it and then reports a misleading
      // "stream disconnected before completion" when the stream ends. Emit
      // the standard `response.failed` terminal event carrying the upstream
      // error so the client surfaces the real failure in-band.
      res.write(`event: response.failed\ndata: ${JSON.stringify({
        type: 'response.failed',
        response: {
          id: 'resp_error',
          status: 'failed',
          error: { message, type: 'upstream_error', code: 'upstream_error' },
        },
      })}\n\n`);
    },

    finish: lifecycle.finish,
  };
}

/**
 * Keep an application/json response alive while a same-protocol upstream SSE
 * response is being aggregated. SSE comments/events cannot be placed in a
 * JSON body, so JSON whitespace is the only wire-safe heartbeat. JSON.parse
 * accepts the leading whitespace and the caller writes exactly one final JSON
 * value before ending the response.
 */
export function openClientJsonStream(
  res: Response,
  options: ClientJsonStreamOptions,
): ClientJsonStream {
  const protocol = options.protocol;

  res.status(200);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  // Commit a syntactically valid JSON prefix immediately. This covers an
  // upstream that does not commit response headers until prefill completes.
  res.write('\n');
  const lifecycle = startClientStream({
    res,
    heartbeatMs: options.heartbeatMs ?? 10_000,
    heartbeatFrame: ' ',
    onAbort: options.onAbort,
  });

  return {
    attachUpstream: lifecycle.attachUpstream,
    write(raw: string | Buffer): boolean {
      if (!lifecycle.canWrite()) return false;
      return res.write(raw);
    },
    writeError(message: string): void {
      if (!lifecycle.canWrite()) return;
      res.write(JSON.stringify(protocol === 'anthropic'
        ? {
            type: 'error',
            error: { type: 'api_error', message },
          }
        : {
            error: { type: 'upstream_error', message },
          }));
    },
    finish: lifecycle.finish,
  };
}
