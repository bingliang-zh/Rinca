import { describe, expect, it } from 'vitest';
import {
  convertSelfHostCustomToolCalls,
  documentBlockToTextBlock,
  flattenAttachedDocuments,
  normalizeSelfHostResponsesRequest,
  stripSelfHostEncryptedContent,
  stripSelfHostReasoningItems,
} from '../src/selfHostContentCompat';

describe('document compatibility', () => {
  it('converts textual documents while preserving titles and decoded content', () => {
    const b64 = Buffer.from('decoded-content', 'utf8').toString('base64');
    expect(documentBlockToTextBlock({
      title: 'notes.txt',
      source: { type: 'text', media_type: 'text/plain', data: 'body' },
    })).toEqual({ type: 'text', text: '# notes.txt\nbody' });
    expect(documentBlockToTextBlock({
      source: { type: 'base64', media_type: 'text/plain', data: b64 },
    })).toEqual({ type: 'text', text: 'decoded-content' });
  });

  it('uses visible placeholders for unsupported documents instead of fetching or throwing', () => {
    const pdf = documentBlockToTextBlock({
      title: 'spec.pdf',
      source: { type: 'base64', media_type: 'application/pdf', data: 'ignored' },
    });
    expect(String(pdf.text)).toContain('spec.pdf');
    expect(String(pdf.text)).toContain('not inlined');
    expect(String(documentBlockToTextBlock({
      source: { type: 'url', url: 'https://example.com/doc' },
    }).text)).toContain('https://example.com/doc');
  });

  it('flattens document blocks without mutating the original body', () => {
    const doc = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'DOC' } };
    const body = { messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, doc] }] };
    const before = JSON.stringify(body);
    const out = flattenAttachedDocuments(body) as any;
    expect(JSON.stringify(body)).toBe(before);
    expect(out.messages[0].content).toEqual([
      { type: 'text', text: 'read' },
      { type: 'text', text: 'DOC' },
    ]);
  });
});

describe('Responses instruction compatibility', () => {
  const folded = {
    instructions: 'You are Codex, a coding agent.',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Rules' }] },
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Skills' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
    ],
  };

  it('folds leading instruction messages and preserves later conversation items', () => {
    const out = normalizeSelfHostResponsesRequest(folded) as any;
    expect(out.instructions).toBe('You are Codex, a coding agent.\n\nRules\n\nSkills');
    expect(out.input).toEqual([folded.input[2]]);
  });

  it('maps developer to system when instructions are absent', () => {
    const body = {
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Rules' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      ],
    };
    const before = JSON.stringify(body);
    expect(normalizeSelfHostResponsesRequest(body)).toEqual({
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Rules' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello' }] },
      ],
    });
    expect(JSON.stringify(body)).toBe(before);
  });

  it('passes through bodies without actionable instruction input', () => {
    const body = { input: [{ type: 'message', role: 'user', content: 'hi' }] };
    expect(normalizeSelfHostResponsesRequest(body)).toBe(body);
    expect(normalizeSelfHostResponsesRequest({ model: 'm' })).toEqual({ model: 'm' });
  });
});

describe('Responses self-host item compatibility', () => {
  const encryptedBody = {
    input: [
      { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'planned' }], encrypted_content: 'sealed' },
      { type: 'message', role: 'assistant', content: 'ok' },
    ],
  };

  it('strips only encrypted_content from compatible input items', () => {
    const out = stripSelfHostEncryptedContent(encryptedBody) as any;
    expect(out.input[0]).toEqual({ type: 'reasoning', id: 'rs_1', summary: [], content: encryptedBody.input[0].content });
    expect(out.input[1]).toBe(encryptedBody.input[1]);
    expect(stripSelfHostEncryptedContent({ input: [encryptedBody.input[1]] })).toEqual({ input: [encryptedBody.input[1]] });
  });

  it('removes every reasoning item while retaining conversation and tool items', () => {
    const body = {
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'reasoning', id: 'rs_1' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        'plain-string-item',
      ],
    };
    expect(stripSelfHostReasoningItems(body)).toEqual({
      input: [body.input[0], body.input[2], body.input[3]],
    });
  });
});

describe('custom tool compatibility', () => {
  it('converts custom tool calls and serializes object payloads', () => {
    const out = convertSelfHostCustomToolCalls({
      input: [
        { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'exec', input: 'ls' },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: 'done' },
        { type: 'custom_tool_call', id: 'ctc_2', call_id: 'call_2', name: 'apply_patch', input: { cmd: 'echo hi' } },
      ],
    }) as any;
    expect(out.input).toEqual([
      { type: 'function_call', id: 'ctc_1', call_id: 'call_1', name: 'exec', arguments: 'ls' },
      { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      { type: 'function_call', id: 'ctc_2', call_id: 'call_2', name: 'apply_patch', arguments: '{"cmd":"echo hi"}' },
    ]);
  });

  it('returns bodies without custom tool items unchanged', () => {
    const body = {
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'function_call', call_id: 'call_1', name: 'exec', arguments: 'ls' },
      ],
    };
    expect(convertSelfHostCustomToolCalls(body)).toBe(body);
    expect(convertSelfHostCustomToolCalls({ input: 'hi' })).toEqual({ input: 'hi' });
  });
});
