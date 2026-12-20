import { describe, expect, it } from 'vitest';
import {
  chatCompletionsToCodexResponses,
  collectCompletedCodexResponseFromSse,
  codexResponsesRequest,
  codexResponseToChatCompletion,
  createCodexChatStreamTransformer,
} from '../src/openaiCodexCompat';

describe('OpenAI Codex compatibility bridge', () => {
  it('consumes Chat stream options locally instead of leaking them to Responses', () => {
    const body = {
      model: 'gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }],
      stream: true, stream_options: { include_usage: true }, future_parameter: 'preserved',
    };
    const upstream = codexResponsesRequest(chatCompletionsToCodexResponses(body), { forceStream: true });
    expect(upstream).not.toHaveProperty('stream_options');
    expect(upstream).toMatchObject({ stream: true, future_parameter: 'preserved' });
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('preserves future Chat Completions fields while mapping the wire shape', () => {
    expect(chatCompletionsToCodexResponses({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hi' }],
      stop: ['END'],
      n: 2,
      future_parameter: { mode: 'v2' },
    })).toMatchObject({
      model: 'gpt-5.6-sol',
      input: [{ role: 'user', content: 'hi' }],
      stop: ['END'],
      n: 2,
      future_parameter: { mode: 'v2' },
      store: false,
    });
  });

  it('converts Chat Completions messages and common options to Responses', () => {
    expect(chatCompletionsToCodexResponses({
      model: 'gpt-5.6-sol',
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Hello' },
      ],
      max_tokens: 32,
      store: true,
      response_format: { type: 'json_object' },
      stream: false,
    })).toEqual({
      model: 'gpt-5.6-sol',
      input: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'Hello' },
      ],
      stream: false,
      store: false,
      max_output_tokens: 32,
      text: { format: { type: 'json_object' } },
    });
  });

  it('normalizes native Codex Responses requests without dropping future fields', () => {
    expect(codexResponsesRequest({
      model: 'gpt-5.6-sol',
      input: [],
      store: true,
      max_output_tokens: 128,
      safety_identifier: 'stable-user-id',
      future_parameter: { mode: 'v2' },
    }, { forceStream: true })).toEqual({
      model: 'gpt-5.6-sol',
      input: [],
      store: false,
      instructions: '',
      include: ['reasoning.encrypted_content'],
      stream: true,
      max_output_tokens: 128,
      safety_identifier: 'stable-user-id',
      future_parameter: { mode: 'v2' },
    });
  });

  it('normalizes string input and merges encrypted reasoning into existing includes', () => {
    expect(codexResponsesRequest({
      model: 'gpt-5.6-sol',
      input: 'Reply with exactly OK.',
      instructions: 'Be concise.',
      include: ['web_search_call.action.sources', 'reasoning.encrypted_content'],
    })).toEqual({
      model: 'gpt-5.6-sol',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly OK.' }] }],
      instructions: 'Be concise.',
      include: ['web_search_call.action.sources', 'reasoning.encrypted_content'],
      store: false,
    });
  });

  it('applies only model-declared Responses-Lite defaults', () => {
    expect(codexResponsesRequest({
      model: 'gpt-5.6-sol',
      instructions: 'Use the supplied tool.',
      input: 'Hello',
      tools: [{ type: 'function', name: 'weather' }],
      parallel_tool_calls: true,
    }, {
      model: {
        useResponsesLite: true,
        supportVerbosity: true,
        defaultVerbosity: 'low',
        defaultReasoningLevel: 'high',
      },
    })).toEqual({
      model: 'gpt-5.6-sol',
      instructions: '',
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{ type: 'function', name: 'weather' }],
        },
        {
          role: 'developer',
          content: [{ type: 'input_text', text: 'Use the supplied tool.' }],
        },
        {
          role: 'user',
          content: [{ type: 'input_text', text: 'Hello' }],
        },
      ],
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'high', context: 'all_turns' },
      text: { verbosity: 'low' },
      parallel_tool_calls: false,
    });
  });

  it('applies ordinary model defaults without enabling Responses-Lite shape', () => {
    expect(codexResponsesRequest({
      model: 'gpt-5.6-luna',
      instructions: 'Keep this instruction.',
      input: [],
      tools: [{ type: 'function', name: 'weather' }],
    }, {
      model: {
        useResponsesLite: false,
        supportVerbosity: true,
        defaultVerbosity: 'medium',
        defaultReasoningLevel: 'xhigh',
      },
    })).toMatchObject({
      instructions: 'Keep this instruction.',
      tools: [{ type: 'function', name: 'weather' }],
      reasoning: { effort: 'xhigh' },
      text: { verbosity: 'medium' },
    });
  });

  it('preserves explicit empty and whitespace instructions', () => {
    expect(codexResponsesRequest({ instructions: '' }).instructions).toBe('');
    expect(codexResponsesRequest({ instructions: ' ' }).instructions).toBe(' ');
  });

  it('converts a completed Responses object to Chat Completions', () => {
    expect(codexResponseToChatCompletion({
      id: 'resp_123',
      object: 'response',
      created: 123,
      model: 'gpt-5.6-sol',
      status: 'completed',
      output: [{
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'OK' }],
      }],
      usage: { input_tokens: 4, output_tokens: 2 },
    }, 'fallback')).toEqual({
      id: 'resp_123',
      object: 'chat.completion',
      created: 123,
      model: 'gpt-5.6-sol',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'OK' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  });

  it('converts Responses text streaming events to Chat Completions chunks', () => {
    const transformer = createCodexChatStreamTransformer({ fallbackModel: 'gpt-5.6-sol', includeUsage: true });
    const output = transformer.push([
      'event: response.created\n',
      'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.6-sol","created":123}}\n\n',
      'event: response.output_text.delta\n',
      'data: {"type":"response.output_text.delta","delta":"OK"}\n\n',
      'event: response.completed\n',
      'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.6-sol","created":123,"usage":{"input_tokens":4,"output_tokens":2}}}\n\n',
    ].join(''));

    expect(output).toContain('"object":"chat.completion.chunk"');
    expect(output).toContain('"role":"assistant"');
    expect(output).toContain('"content":"OK"');
    expect(output).toContain('"finish_reason":"stop"');
    expect(output).toContain('"prompt_tokens":4');
    expect(output).toContain('data: [DONE]');
    expect(transformer.end()).toBe('');
  });

  // Adapted to this repository's stream abstraction from the Apache-2.0
  // openai-oauth core transport tests at ec7dab2f.
  it('collects a terminal Codex SSE response and restores streamed output items', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from([
        'event: response.output_item.done\n',
        'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"weather","arguments":"{}"}}\n\n',
        'event: response.completed\n',
        'data: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ].join(''));
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).resolves.toEqual({
      id: 'resp_1',
      status: 'completed',
      output: [{
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'weather',
        arguments: '{}',
      }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });

  it('parses CRLF event separators split across transport chunks', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from('event: response.created\r\ndata: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\r');
      yield Buffer.from('\n\r');
      yield Buffer.from('\nevent: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[]}}\r');
      yield Buffer.from('\n\r\n');
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).resolves.toMatchObject({
      id: 'resp_1',
      status: 'completed',
    });
  });

  it('reports a terminal Codex SSE error when the stream ends without a Response object', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from('event: error\ndata: {"error":{"message":"upstream failed"}}\n\n');
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).rejects.toThrow('upstream failed');
  });

  it('waits for response.failed after a preceding error event', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from([
        'event: response.created\n',
        'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n',
        'event: error\n',
        'data: {"type":"error","error":{"type":"service_unavailable_error","code":"server_is_overloaded","message":"overloaded"}}\n\n',
        'event: response.failed\n',
        'data: {"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"code":"server_is_overloaded","message":"overloaded"}}}\n\n',
      ].join(''));
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).resolves.toEqual({
      id: 'resp_1',
      status: 'failed',
      error: { code: 'server_is_overloaded', message: 'overloaded' },
    });
  });

  it('waits for response.failed when the error type has no event field', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from([
        'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n',
        'data: {"type":"error","error":{"code":"server_is_overloaded","message":"overloaded"}}\n\n',
        'data: {"type":"response.failed","response":{"id":"resp_1","status":"failed","error":{"code":"server_is_overloaded","message":"overloaded"}}}\n\n',
      ].join(''));
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).resolves.toMatchObject({
      id: 'resp_1',
      status: 'failed',
    });
  });

  it('rejects a Codex SSE stream that ends after only an in-progress snapshot', async () => {
    async function* chunks(): AsyncGenerator<Buffer> {
      yield Buffer.from([
        'event: response.created\n',
        'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n',
      ].join(''));
    }

    await expect(collectCompletedCodexResponseFromSse(chunks())).rejects.toThrow('last status: in_progress');
  });
});
