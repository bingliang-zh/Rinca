import { describe, expect, it } from 'vitest';
import { normalizeOpenAiFunctionCallOutputs } from '../src/openaiResponsesToolOutputShim';

const request = (output: unknown) => ({ model: 'gpt-6.1-sol', input: [
  { type: 'function_call_output', call_id: 'call_image', output },
] });

describe('OpenAI Responses tool outputs', () => {
  it('preserves native text, image and file blocks without losing metadata', () => {
    const output = [
      { type: 'input_text', text: 'Screenshot' },
      { type: 'input_image', image_url: 'data:image/png;base64,cGl4ZWxz', detail: 'high' },
      { type: 'input_file', file_id: 'file_fixture' },
    ];
    const body = request(output);
    expect(normalizeOpenAiFunctionCallOutputs(body)).toBe(body);
    expect(normalizeOpenAiFunctionCallOutputs(request([]))).toEqual(request([]));
    expect(normalizeOpenAiFunctionCallOutputs(request([output[0]]))).toEqual(request([output[0]]));
  });

  it('normalizes only legacy outputs and keeps native siblings untouched', () => {
    const native = request([{ type: 'input_image', file_id: 'file_image' }]).input[0];
    const legacy = request([{ type: 'text', text: 'ready' }, { status: 'ok' }]);
    const body = { ...legacy, input: [...legacy.input, native] };
    const result = normalizeOpenAiFunctionCallOutputs(body) as typeof body;
    expect(result.input[0].output).toBe('ready\n{"status":"ok"}');
    expect(result.input[1]).toBe(native);
    expect(body.input[0].output).toEqual(legacy.input[0].output);
    expect(normalizeOpenAiFunctionCallOutputs(request({ ok: true }))).toEqual(request('{"ok":true}'));
  });
});
