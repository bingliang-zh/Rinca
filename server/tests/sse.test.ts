import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANTHROPIC_SSE_PING_FRAME,
  openClientJsonStream,
  openClientSseStream,
} from '../src/sse';

function makeResponse() {
  const events = new EventEmitter();
  const chunks: string[] = [];
  return {
    destroyed: false,
    chunks,
    status: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    flushHeaders: vi.fn(),
    write(chunk: string | Buffer) {
      chunks.push(chunk.toString());
      return true;
    },
    end() {
      this.destroyed = true;
      events.emit('close');
      return this;
    },
    on(event: string, listener: (...args: any[]) => void) {
      events.on(event, listener);
      return this;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('openClientSseStream', () => {
  it('heartbeats while headers are committed but prefill is silent, then stops at the first byte', () => {
    vi.useFakeTimers();
    const res = makeResponse();
    const upstream = new PassThrough() as PassThrough & { statusCode?: number };

    const clientStream = openClientSseStream(res as any);
    clientStream.attachUpstream(upstream as any);

    // Mirrors providerForwarder.forwardStreaming: the first upstream byte
    // switches the stream to live traffic and stops hub-side keepalives.
    let notedFirstByte = false;
    upstream.on('data', (chunk) => {
      res.write(chunk);
      if (!notedFirstByte) {
        notedFirstByte = true;
        clientStream.noteUpstreamData();
      }
    });

    // vLLM commits headers early and stays silent during prefill: the
    // client must keep seeing keepalives until the first real byte.
    vi.advanceTimersByTime(10_000);
    expect(res.chunks).toContain(': keep-alive\n\n');

    upstream.write('data: {"delta":"partial');
    vi.advanceTimersByTime(10_000);
    upstream.write(' value"}\n\n');
    clientStream.finish();

    const output = res.chunks.join('');
    expect(output).toContain('data: {"delta":"partial value"}\n\n');
    // Exactly the pre-first-byte keepalives, none during live traffic.
    expect(output.match(/: keep-alive\n\n/g)).toHaveLength(1);
  });

  it('can still heartbeat before upstream responds', () => {
    vi.useFakeTimers();
    const res = makeResponse();

    openClientSseStream(res as any);
    vi.advanceTimersByTime(10_000);

    expect(res.chunks).toContain(': keep-alive\n\n');
  });

  it('can use Anthropic protocol ping frames for /messages streams', () => {
    vi.useFakeTimers();
    const res = makeResponse();

    openClientSseStream(res as any, {
      openFrame: ANTHROPIC_SSE_PING_FRAME,
      keepaliveFrame: ANTHROPIC_SSE_PING_FRAME,
    });
    vi.advanceTimersByTime(10_000);

    expect(res.chunks[0]).toBe(ANTHROPIC_SSE_PING_FRAME);
    expect(res.chunks[1]).toBe(ANTHROPIC_SSE_PING_FRAME);
    expect(res.chunks.join('')).not.toContain(': keep-alive');
  });

  it('writes an OpenAI Errors-shaped in-band failure as a response.failed event', () => {
    const res = makeResponse();
    const stream = openClientSseStream(res as any);
    stream.writeError('openai', 'upstream exploded');
    stream.finish();

    const output = res.chunks.join('');
    expect(output).toContain('event: response.failed');
    const frame = output
      .split('\n\n')
      .map((block) => block.split('\n').find((line) => line.startsWith('data:'))?.slice(5))
      .find(Boolean)!;
    const parsed = JSON.parse(frame);
    expect(parsed).toEqual({
      type: 'response.failed',
      response: {
        id: 'resp_error',
        status: 'failed',
        error: { message: 'upstream exploded', type: 'upstream_error', code: 'upstream_error' },
      },
    });
  });

  it('keeps the Anthropic protocol error event shape', () => {
    const res = makeResponse();
    const stream = openClientSseStream(res as any, {
      openFrame: ANTHROPIC_SSE_PING_FRAME,
      keepaliveFrame: ANTHROPIC_SSE_PING_FRAME,
    });
    stream.writeError('anthropic', 'upstream exploded');
    stream.finish();

    const output = res.chunks.join('');
    expect(output).toContain('event: error');
    const frames = output
      .split('\n\n')
      .map((block) => JSON.parse(block.split('\n').find((line) => line.startsWith('data:'))?.slice(5) || '{}'));
    const errorFrame = frames.find((parsed: any) => parsed.type === 'error');
    expect(errorFrame).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'upstream exploded' },
    });
  });
});

describe('openClientJsonStream', () => {
  it('uses JSON-safe whitespace heartbeats and stops them after finish', () => {
    vi.useFakeTimers();
    const res = makeResponse();

    const clientStream = openClientJsonStream(res as any, {
      protocol: 'anthropic',
      heartbeatMs: 100,
    });
    expect(res.chunks).toEqual(['\n']);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');

    vi.advanceTimersByTime(300);
    expect(res.chunks).toEqual(['\n', ' ', ' ', ' ']);
    expect(res.chunks.join('')).not.toMatch(/(?:event:|data:|:)/);

    clientStream.write(JSON.stringify({ type: 'message', content: [] }));
    clientStream.finish();
    const chunkCountAfterFinish = res.chunks.length;
    vi.advanceTimersByTime(500);

    expect(res.chunks).toHaveLength(chunkCountAfterFinish);
    expect(JSON.parse(res.chunks.join(''))).toEqual({ type: 'message', content: [] });
  });

  it('writes an error envelope for the selected public protocol', () => {
    const anthropicResponse = makeResponse();
    const anthropicStream = openClientJsonStream(anthropicResponse as any, {
      protocol: 'anthropic',
    });
    anthropicStream.writeError('anthropic failed');
    anthropicStream.finish();

    expect(JSON.parse(anthropicResponse.chunks.join(''))).toEqual({
      type: 'error',
      error: { type: 'api_error', message: 'anthropic failed' },
    });

    const openAiResponse = makeResponse();
    const openAiStream = openClientJsonStream(openAiResponse as any, {
      protocol: 'openai',
    });
    openAiStream.writeError('openai failed');
    openAiStream.finish();

    expect(JSON.parse(openAiResponse.chunks.join(''))).toEqual({
      error: { type: 'upstream_error', message: 'openai failed' },
    });
  });
});
