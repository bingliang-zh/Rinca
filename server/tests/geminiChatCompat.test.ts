import { describe, expect, it } from 'vitest';
import { GEMINI_SKIP_THOUGHT_SIGNATURE, normalizeGeminiChatRequest } from '../src/geminiChatCompat';

describe('Gemini OpenAI-compat request shim', () => {
  it('drops OpenAI-only fields Google protojson rejects', () => {
    const body = {
      model: 'gemini-4-helium',
      messages: [{ role: 'user', content: 'hi' }],
      store: false,
      prompt_cache_key: 'a'.repeat(64),
      prompt_cache_retention: '24h',
      max_completion_tokens: 8192,
      stream_options: { include_usage: true },
    };
    const result = normalizeGeminiChatRequest(body) as Record<string, unknown>;
    expect(result).not.toBe(body);
    expect(result).not.toHaveProperty('store');
    expect(result).not.toHaveProperty('prompt_cache_key');
    expect(result).not.toHaveProperty('prompt_cache_retention');
    // Fields Google accepts must survive untouched.
    expect(result.max_completion_tokens).toBe(8192);
    expect(result.stream_options).toEqual({ include_usage: true });
    // The input object is never mutated.
    expect(body).toHaveProperty('store', false);
  });

  it('drops per-tool strict while keeping the tool schema', () => {
    const body = {
      model: 'gemini-4-helium',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { type: 'function', strict: true, function: { name: 'web_search', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
        { type: 'function', function: { name: 'fetch_url', parameters: { type: 'object' } } },
      ],
    };
    const result = normalizeGeminiChatRequest(body) as typeof body;
    expect(result.tools[0]).not.toHaveProperty('strict');
    expect((result.tools[0] as Record<string, any>).function.name).toBe('web_search');
    expect(result.tools[1]).toBe(body.tools[1]);
  });

  it('injects the thought-signature sentinel into replayed assistant tool calls', () => {
    const body = {
      model: 'gemini-4-helium',
      messages: [
        { role: 'user', content: 'search' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
    };
    const result = normalizeGeminiChatRequest(body) as typeof body;
    const toolCall = (result.messages[1] as any).tool_calls[0];
    expect(toolCall.extra_content).toEqual({ google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE } });
    // Original message object is shared unless changed paths were copied.
    expect((body.messages[1] as any).tool_calls[0]).not.toHaveProperty('extra_content');
    expect(result.messages[0]).toBe(body.messages[0]);
    expect(result.messages[2]).toBe(body.messages[2]);
  });

  it('keeps client-preserved thought signatures untouched', () => {
    const toolCall = {
      id: 'call_1',
      type: 'function',
      function: { name: 'web_search', arguments: '{}' },
      extra_content: { google: { thought_signature: 'REAL_SIG' } },
    };
    const body = {
      model: 'gemini-4-helium',
      messages: [{ role: 'assistant', content: null, tool_calls: [toolCall] }],
    };
    expect(normalizeGeminiChatRequest(body)).toBe(body);
  });

  it('is identity for bodies with no affected fields', () => {
    const body = {
      model: 'gemini-flash-lite-latest',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }],
    };
    expect(normalizeGeminiChatRequest(body)).toBe(body);
    expect(normalizeGeminiChatRequest(null)).toBe(null);
    expect(normalizeGeminiChatRequest('x')).toBe('x');
  });

  it('leaves non-function (custom) tool calls alone', () => {
    const custom = { id: 'c1', type: 'custom', custom: { name: 'freeform', input: 'text' } };
    const body = {
      model: 'gemini-4-helium',
      messages: [{ role: 'assistant', tool_calls: [custom] }],
    };
    expect(normalizeGeminiChatRequest(body)).toBe(body);
  });
});
