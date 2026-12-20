import { describe, it, expect } from 'vitest';
import {
  buildCanonicalContext,
  renderSources,
  estimateCanonicalBytes,
  type CanonicalMessage,
} from '../src/context.js';
import type { AgentChatRequest } from '../src/contract.js';

function req(overrides: Partial<AgentChatRequest> = {}): AgentChatRequest {
  return {
    conversation_id: '11111111-1111-4111-8111-111111111111',
    turn_id: '22222222-2222-4222-8222-222222222222',
    provider: 'self-host',
    model: 'qwen3.8-27b-fp8',
    history: [],
    input: 'hello',
    ...overrides,
  };
}

describe('renderSources', () => {
  it('returns an empty string for no sources', () => {
    expect(renderSources(undefined)).toBe('');
    expect(renderSources([])).toBe('');
  });

  it('renders deterministic numbered references', () => {
    const out = renderSources([
      { id: 's-1', title: 'First', url: 'https://a.example.com' },
      { id: 's-2', title: 'Second', url: 'https://b.example.com/x' },
    ]);
    expect(out).toContain('1. First: https://a.example.com');
    expect(out).toContain('2. Second: https://b.example.com/x');
    expect(out.startsWith('\n\n[Sources]\n')).toBe(true);
  });

  it('caps the number of rendered sources at 30', () => {
    const sources = Array.from({ length: 40 }, (_, i) => ({
      id: `s-${i}`,
      title: `T${i}`,
      url: `https://e.example.com/${i}`,
    }));
    const out = renderSources(sources);
    expect(out).not.toContain('31. ');
  });
});

describe('buildCanonicalContext', () => {
  it('without a checkpoint the history plus input becomes the message list', () => {
    const history = [
      { role: 'user' as const, content: 'u1' },
      { role: 'assistant' as const, content: 'a1' },
    ];
    const ctx = buildCanonicalContext(req({ history, input: 'new' }));
    expect(ctx.checkpoint).toBeUndefined();
    expect(ctx.retainedTailCount).toBe(2);
    expect(ctx.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(ctx.messages.map((m) => m.content)).toEqual(['u1', 'a1', 'new']);
    expect(ctx.messages.every((m) => !m.isSummary)).toBe(true);
  });

  it('with a checkpoint the summary precedes the retained tail', () => {
    const checkpoint = { version: 1 as const, summary: 'S', covered_history_messages: 10 };
    const history = [
      { role: 'user' as const, content: 'u1' },
      { role: 'assistant' as const, content: 'a1' },
    ];
    const ctx = buildCanonicalContext(req({ checkpoint, history, input: 'new' }));
    expect(ctx.checkpoint).toEqual(checkpoint);
    expect(ctx.messages[0]).toMatchObject({ role: 'assistant', content: 'S', isSummary: true, ordinal: 0 });
    expect(ctx.messages.map((m) => m.role)).toEqual(['assistant', 'user', 'assistant', 'user']);
  });

  it('assigns deterministic ordinal timestamps', () => {
    const history = [
      { role: 'user' as const, content: 'u1' },
      { role: 'assistant' as const, content: 'a1' },
    ];
    const ctx = buildCanonicalContext(req({ history, input: 'new' }));
    expect(ctx.messages.map((m) => m.ordinal)).toEqual([0, 1, 2]);
  });

  it('renders sources next to assistant history text', () => {
    const history = [
      { role: 'user' as const, content: 'u1' },
      {
        role: 'assistant' as const,
        content: 'a1',
        sources: [{ id: 's-1', title: 'T', url: 'https://e.example.com' }],
      },
    ];
    const ctx = buildCanonicalContext(req({ history }));
    expect(ctx.messages[1].content).toBe('a1\n\n[Sources]\n1. T: https://e.example.com');
  });

  it('preserves ordered text/image parts for user messages', () => {
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AAAA' };
    const history = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'first' }, image] },
      { role: 'assistant' as const, content: 'answer' },
    ];
    const ctx = buildCanonicalContext(req({ history, input: [image] }));
    expect(ctx.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(ctx.messages[0].content).toEqual([{ type: 'text', text: 'first' }, image]);
    expect(ctx.messages[2].content).toEqual([image]);
  });
});

describe('estimateCanonicalBytes', () => {
  it('sums the UTF-8 bytes of model-facing content', () => {
    const ctx = buildCanonicalContext(
      req({ history: [{ role: 'user', content: '你好' }], input: 'hello' }),
    );
    const expected = Buffer.byteLength('你好', 'utf8') + Buffer.byteLength('hello', 'utf8');
    expect(estimateCanonicalBytes(ctx)).toBe(expected);
  });

  it('is deterministic', () => {
    const a = buildCanonicalContext(req({ input: 'abc', history: [{ role: 'user', content: 'x' }] }));
    const b = buildCanonicalContext(req({ input: 'abc', history: [{ role: 'user', content: 'x' }] }));
    expect(estimateCanonicalBytes(a)).toBe(estimateCanonicalBytes(b));
  });

  it('is zero only for an empty context', () => {
    const ctx = buildCanonicalContext(req({ input: '' }));
    // input '' passes through as empty message content
    expect(estimateCanonicalBytes(ctx)).toBe(0);
  });

  it('counts decoded image bytes without treating base64 as text', () => {
    const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'AAAA' };
    const ctx = buildCanonicalContext(req({ input: [image] }));
    expect(estimateCanonicalBytes(ctx)).toBe(3);
  });
});
