import { describe, expect, it } from 'vitest';
import { AgentSseParser } from './agentSse';
import type { AgentEvent } from './agentTypes';

function frame(event: AgentEvent): string {
  return `event: agent\ndata: ${JSON.stringify(event)}\n\n`;
}

describe('AgentSseParser', () => {
  it('parses complete event:agent frames from a single chunk', () => {
    const parser = new AgentSseParser();
    const events = parser.push(frame({ type: 'turn.started', conversation_id: 'c', turn_id: 't', request_id: 'r', provider: 'self-host', model: 'm' }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'turn.started', model: 'm' });
  });

  it('splits frames split across chunks and keeps partial lines buffered', () => {
    const bytes = 'event: agent\ndata: {"type":"web_search.started","query_count":2}\n\n';
    const parser = new AgentSseParser();
    const first = bytes.slice(0, 12);
    const second = bytes.slice(12);
    expect(parser.push(first)).toHaveLength(0);
    const events = parser.push(second);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'web_search.started', query_count: 2 });
  });

  it('handles CRLF line endings', () => {
    const parser = new AgentSseParser();
    const crlf = 'event: agent\r\ndata: {"type":"output_text.delta","text":"hi"}\r\n\r\n';
    const events = parser.push(crlf);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: 'output_text.delta', text: 'hi' });
  });

  it('ignores non-agent frames, blank data, and malformed JSON', () => {
    const parser = new AgentSseParser();
    const events = parser.push(
      'event: keepalive\ndata: {"x":1}\n\n' +
      'event: agent\ndata: not-json\n\n' +
      'event: agent\ndata: {"type":"usage"}\n\n' + // incomplete: missing fields is still emitted with raw shape
      'event: agent\ndata: {"type":"web_search.completed","result_count":0,"sources":[]}\n\n',
    );
    // Malformed JSON + non-agent frames are skipped; the final well-formed frame survives.
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'web_search.completed', result_count: 0 });
  });

  it('emits a buffered trailing frame on flush', () => {
    const parser = new AgentSseParser();
    parser.push('event: agent\ndata: {"type":"response.completed","elapsed_ms":1,"stop_reason":"stop"}');
    expect(parser.flush()).toHaveLength(1);
    expect(parser.flush()).toHaveLength(0);
  });
});
