import { describe, expect, it } from 'vitest';
import { isOutputTokenPayload } from '../src/providerForwarder';


describe('isOutputTokenPayload', () => {
  it('matches chat-completions content, reasoning, and tool argument deltas', () => {
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: { content: 'x' } }] })).toBe(true);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: { reasoning: 'r' }, content: null }] })).toBe(true);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: { reasoning_content: 'r' } }] })).toBe(true);
    expect(isOutputTokenPayload('openai-chat-completions', {
      choices: [{ delta: { tool_calls: [{ function: { arguments: '{"city"' } }] } }],
    })).toBe(true);
    expect(isOutputTokenPayload('openai-chat-completions', {
      choices: [{ delta: { function_call: { arguments: '{"city"' } } }],
    })).toBe(true);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: { role: 'assistant' } }] })).toBe(false);
    expect(isOutputTokenPayload('openai-chat-completions', {
      choices: [{ delta: { tool_calls: [{ function: { name: 'weather', arguments: '' } }] } }],
    })).toBe(false);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: {} }] })).toBe(false);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [{ delta: { content: '' } }] })).toBe(false);
    expect(isOutputTokenPayload('openai-chat-completions', { choices: [], usage: { prompt_tokens: 3 } })).toBe(false);
  });

  it('matches responses output, reasoning, and function argument deltas', () => {
    expect(isOutputTokenPayload('openai-responses', { type: 'response.output_text.delta', delta: 'x' })).toBe(true);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.reasoning_summary_text.delta', delta: 'r' })).toBe(true);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.function_call_arguments.delta', delta: '{"city"' })).toBe(true);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.output_text.done', text: 'full' })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.output_item.added', item: { type: 'message' } })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.completed', response: { usage: {} } })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.output_text.delta', delta: '' })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.function_call_arguments.delta', delta: '' })).toBe(false);
  });

  it('matches raw responses reasoning_text deltas (vLLM native reasoning channel)', () => {
    // A native vLLM /v1/responses stream with reasoning enabled (no summary
    // requested) delivers reasoning content on the raw channel.
    expect(isOutputTokenPayload('openai-responses', {
      type: 'response.reasoning_text.delta', delta: 'We', item_id: 'rs_1', content_index: 0,
    })).toBe(true);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.reasoning_text.delta', delta: '' })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', { type: 'response.reasoning_text.done', item_id: 'rs_1' })).toBe(false);
    expect(isOutputTokenPayload('openai-responses', {
      type: 'response.reasoning_part.added', part: { type: 'reasoning_text', text: '' },
    })).toBe(false);
  });

  it('matches anthropic text/thinking/input_json block deltas only', () => {
    expect(isOutputTokenPayload('anthropic-messages', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } })).toBe(true);
    expect(isOutputTokenPayload('anthropic-messages', { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 't' } })).toBe(true);
    expect(isOutputTokenPayload('anthropic-messages', { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a"' } })).toBe(true);
    expect(isOutputTokenPayload('anthropic-messages', { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } })).toBe(false);
    expect(isOutputTokenPayload('anthropic-messages', { type: 'message_delta', delta: { stop_reason: 'end_turn' } })).toBe(false);
    expect(isOutputTokenPayload('anthropic-messages', { type: 'message_start', message: { usage: {} } })).toBe(false);
  });

  it('rejects anything that is not a parsed payload object', () => {
    expect(isOutputTokenPayload('openai-chat-completions', null)).toBe(false);
    expect(isOutputTokenPayload('openai-chat-completions', 'data: [DONE]')).toBe(false);
    expect(isOutputTokenPayload('anthropic-messages', [1, 2])).toBe(false);
  });
});
