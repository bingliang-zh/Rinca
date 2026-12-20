import { describe, expect, it } from 'vitest';
import { collectCompletedAnthropicMessageFromSse } from '../src/anthropicMessagesCompat';

async function* chunks(...values: Array<string | Buffer>): AsyncIterable<string | Buffer> {
  for (const value of values) yield value;
}

describe('Anthropic Messages SSE aggregation', () => {
  it('aggregates text and thinking deltas into one complete Message', async () => {
    const message = await collectCompletedAnthropicMessageFromSse(chunks(
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"deepseek-v4-flash-0731","content":[],"usage":{"input_tokens":7,"output_tokens":0}}}\n\n',
      'event: content_block_start\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Reason"}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"ing..."}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\n',
      'event: content_block_start\n',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"lo"}}\n\n',
      'event: message_delta\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ));

    expect(message).toEqual({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'deepseek-v4-flash-0731',
      content: [
        { type: 'thinking', thinking: 'Reasoning...', signature: 'sig' },
        { type: 'text', text: 'Hello' },
      ],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 3 },
    });
  });

  it('reassembles tool input JSON and preserves citation deltas', async () => {
    const message = await collectCompletedAnthropicMessageFromSse(chunks(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tool","type":"message","role":"assistant","content":[],"usage":{"input_tokens":2,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_1","name":"weather","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"Shanghai\\",\\"units\\":\\"c\\"}"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Source"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"citations_delta","citation":{"type":"char_location","start_char_index":0,"end_char_index":6}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n',
      'data: [DONE]\n\n',
    ));

    expect(message).toEqual({
      id: 'msg_tool',
      type: 'message',
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'tool_1',
          name: 'weather',
          input: { city: 'Shanghai', units: 'c' },
        },
        {
          type: 'text',
          text: 'Source',
          citations: [{ type: 'char_location', start_char_index: 0, end_char_index: 6 }],
        },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 2, output_tokens: 4 },
    });
  });

  it('accepts a JSON response when the upstream ignores stream=true', async () => {
    await expect(collectCompletedAnthropicMessageFromSse(chunks(
      Buffer.from(JSON.stringify({
        id: 'msg_json',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'fallback' }],
      })),
    ))).resolves.toEqual({
      id: 'msg_json',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'fallback' }],
    });
  });

  it('rejects an SSE error event', async () => {
    await expect(collectCompletedAnthropicMessageFromSse(chunks(
      'event: error\n',
      'data: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
    ))).rejects.toThrow('busy');
  });

  it('notifies the caller for every upstream chunk', async () => {
    let chunksSeen = 0;
    await collectCompletedAnthropicMessageFromSse(chunks(
      'event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ), { onChunk: () => { chunksSeen += 1; } });

    expect(chunksSeen).toBe(2);
  });
});
