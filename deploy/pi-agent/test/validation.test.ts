import { describe, it, expect } from 'vitest';
import { AGENT_MAX_FIELD_BYTES } from '../src/contract.js';
import {
  validateAgentChatRequest,
  validateEndpoint,
  validateAgentBridgeRequest,
  parseAgentChatRequest,
  parseAgentBridgeRequest,
} from '../src/validation.js';

const UUID = '11111111-1111-4111-8111-111111111111';
const TURN = '22222222-2222-4222-8222-222222222222';

function base(overrides: Record<string, unknown> = {}) {
  return {
    conversation_id: UUID,
    turn_id: TURN,
    provider: 'self-host',
    model: 'qwen3.8-27b-fp8',
    history: [],
    input: 'hello',
    ...overrides,
  };
}

describe('validateAgentChatRequest', () => {
  it('accepts a minimal valid request', () => {
    const result = validateAgentChatRequest(base());
    expect(result.ok).toBe(true);
  });

  it('rejects unknown top-level fields', () => {
    const result = validateAgentChatRequest(base({ developer: 'prompt' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/unknown request field: developer/i);
  });

  it.each(['Be concise.', '', '  \n  '])('accepts an optional system prompt: %j', (system) => {
    expect(validateAgentChatRequest(base({ system }))).toEqual({ ok: true });
  });

  it.each([null, 42, {}, []])('rejects a non-string system prompt: %j', (system) => {
    expect(validateAgentChatRequest(base({ system })).ok).toBe(false);
  });

  it('bounds system prompts in trimmed UTF-8 bytes', () => {
    const system = 'é'.repeat(AGENT_MAX_FIELD_BYTES / 2);
    expect(validateAgentChatRequest(base({ system: `  ${system}  ` })).ok).toBe(true);
    expect(validateAgentChatRequest(base({ system: `${system}é` })).ok).toBe(false);
  });

  it('requires UUID conversation_id and turn_id', () => {
    expect(validateAgentChatRequest(base({ conversation_id: 'nope' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ conversation_id: '11111111-1111-4111-8111-11111111111z' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ turn_id: 'nope' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ conversation_id: undefined })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ turn_id: undefined })).ok).toBe(false);
  });

  it('requires a known provider and a non-empty model', () => {
    expect(validateAgentChatRequest(base({ provider: 'openai' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ provider: 'self-host', model: '' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ provider: 'self-host', model: undefined })).ok).toBe(false);
  });

  it('accepts upstream effort strings without a local enumeration', () => {
    expect(validateAgentChatRequest(base({ reasoning_effort: 'medium' })).ok).toBe(true);
    expect(validateAgentChatRequest(base({ reasoning_effort: 'off' })).ok).toBe(true);
    expect(validateAgentChatRequest(base({ reasoning_effort: 'future-upstream-level' })).ok).toBe(true);
    for (const value of ['', '   ', null, 42, 'x'.repeat(AGENT_MAX_FIELD_BYTES + 1)]) {
      expect(validateAgentChatRequest(base({ reasoning_effort: value })).ok).toBe(false);
    }
  });

  it('rejects non-empty input only when it is missing or whitespace', () => {
    expect(validateAgentChatRequest(base({ input: '' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ input: '   \n ' })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ input: undefined })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ input: '  ok  ' })).ok).toBe(true);
  });

  it('accepts ordered text/image user content and image-only turns', () => {
    const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(validateAgentChatRequest(base({
      input: [{ type: 'text', text: 'Describe this:' }, image],
    })).ok).toBe(true);
    expect(validateAgentChatRequest(base({ input: [image] })).ok).toBe(true);
    expect(validateAgentChatRequest(base({
      history: [{ role: 'user', content: [image] }, { role: 'assistant', content: 'answer' }],
    })).ok).toBe(true);
  });

  it('requires current-turn text before images while preserving history order', () => {
    const image = { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(validateAgentChatRequest(base({
      input: [image, { type: 'text', text: 'Describe this:' }],
    })).ok).toBe(false);
    expect(validateAgentChatRequest(base({
      history: [
        {
          role: 'user',
          content: [image, { type: 'text', text: 'Earlier context' }, image],
        },
        { role: 'assistant', content: 'answer' },
      ],
    })).ok).toBe(true);
  });

  it('rejects malformed, unsupported, and oversized image parts', () => {
    expect(validateAgentChatRequest(base({
      input: [{ type: 'image', mediaType: 'image/gif', data: 'AAAA' }],
    })).ok).toBe(false);
    expect(validateAgentChatRequest(base({
      input: [{ type: 'image', mediaType: 'image/png', data: 'not base64!' }],
    })).ok).toBe(false);
    expect(validateAgentChatRequest(base({
      input: [{ type: 'image', mediaType: 'image/png', data: 'data:image/png;base64,AAAA' }],
    })).ok).toBe(false);
    expect(validateAgentChatRequest(base({
      input: [{ type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'a.png' }],
    })).ok).toBe(false);
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    expect(validateAgentChatRequest(base({
      input: [{ type: 'image', mediaType: 'image/png', data: oversized }],
    })).ok).toBe(false);
  });

  it('enforces the 200-message history cap', () => {
    const history: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (let i = 0; i < 200; i += 1) {
      history.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` });
    }
    expect(validateAgentChatRequest(base({ history })).ok).toBe(true);
    history.push({ role: 'assistant', content: 'extra' });
    expect(validateAgentChatRequest(base({ history })).ok).toBe(false);
  });

  it('enforces role alternation and a trailing assistant message', () => {
    const valid = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    ];
    expect(validateAgentChatRequest(base({ history: valid })).ok).toBe(true);
    // starts with assistant
    expect(
      validateAgentChatRequest(
        base({ history: [{ role: 'assistant', content: 'a' }, { role: 'user', content: 'b' }] }),
      ).ok,
    ).toBe(false);
    // breaks alternation
    expect(
      validateAgentChatRequest(
        base({ history: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] }),
      ).ok,
    ).toBe(false);
    // does not end on assistant
    expect(
      validateAgentChatRequest(base({ history: [{ role: 'user', content: 'a' }] })).ok,
    ).toBe(false);
  });

  it('rejects unknown history message and source fields', () => {
    const bad = [
      { role: 'user', content: 'a', extra: 1 },
      { role: 'assistant', content: 'b' },
    ];
    expect(validateAgentChatRequest(base({ history: bad })).ok).toBe(false);
    const badSource = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b', sources: [{ id: 'x', title: 't', url: 'https://e.com', nope: 1 }] },
    ];
    expect(validateAgentChatRequest(base({ history: badSource })).ok).toBe(false);
  });

  it('validates assistant sources: url safety, count, length', () => {
    const okSources = { id: 's-1', title: 'Title', url: 'https://example.com/a' };
    const withSources = (sources: unknown) => [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b', sources },
    ];
    expect(validateAgentChatRequest(base({ history: withSources([okSources]) })).ok).toBe(true);
    expect(
      validateAgentChatRequest(base({ history: withSources([{ ...okSources, url: 'file:///etc/passwd' }]) })).ok,
    ).toBe(false);
    expect(
      validateAgentChatRequest(base({ history: withSources([{ ...okSources, url: 'https://user:pass@example.com' }]) })).ok,
    ).toBe(false);
    expect(
      validateAgentChatRequest(base({ history: withSources([{ ...okSources, url: 'http://' }]) })).ok,
    ).toBe(false);
    const tooMany = Array.from({ length: 31 }, (_, i) => ({ ...okSources, id: `s-${i}` }));
    expect(validateAgentChatRequest(base({ history: withSources(tooMany) })).ok).toBe(false);
    expect(
      validateAgentChatRequest(base({ history: withSources([{ ...okSources, id: 'x'.repeat(129) }]) })).ok,
    ).toBe(false);
  });

  it('rejects user history messages carrying sources', () => {
    const bad = [
      { role: 'user', content: 'a', sources: [{ id: 'x', title: 't', url: 'https://e.com' }] },
      { role: 'assistant', content: 'b' },
    ];
    expect(validateAgentChatRequest(base({ history: bad })).ok).toBe(false);
  });

  it('validates checkpoints', () => {
    const checkpoint = { version: 1, summary: 'sum', covered_history_messages: 0 };
    const tail = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    ];
    expect(validateAgentChatRequest(base({ checkpoint, history: tail })).ok).toBe(true);
    expect(validateAgentChatRequest(base({ checkpoint: { ...checkpoint, version: 2 }, history: tail })).ok).toBe(false);
    expect(validateAgentChatRequest(base({ checkpoint: { ...checkpoint, covered_history_messages: 1 }, history: tail })).ok).toBe(false);
    // checkpoint with empty tail is rejected
    expect(validateAgentChatRequest(base({ checkpoint, history: [] })).ok).toBe(false);
    // checkpoint requires at least one complete pair in the tail
    expect(validateAgentChatRequest(base({ checkpoint, history: [{ role: 'user', content: 'a' }] })).ok).toBe(false);
  });

  it('rejects oversized input and summary fields', () => {
    const big = 'x'.repeat(64 * 1024 + 1);
    expect(validateAgentChatRequest(base({ input: big })).ok).toBe(false);
    const checkpoint = { version: 1, summary: big, covered_history_messages: 0 };
    const tail = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
    ];
    expect(validateAgentChatRequest(base({ checkpoint, history: tail })).ok).toBe(false);
  });
});

describe('parseAgentChatRequest', () => {
  it('returns the typed request for a valid body and null otherwise', () => {
    const body = base();
    expect(parseAgentChatRequest(body)).toEqual(body);
    expect(parseAgentChatRequest(base({ model: undefined }))).toBeNull();
    expect(parseAgentChatRequest({ not: 'a request' })).toBeNull();
  });
});

describe('validateEndpoint / validateAgentBridgeRequest', () => {
  const ENDPOINT = { baseUrl: 'http://172.17.0.1:8000/v1', apiKey: '', supportsImages: false };

  function bridge(overrides: Record<string, unknown> = {}) {
    return {
      conversation_id: UUID,
      turn_id: TURN,
      provider: 'self-host',
      model: 'qwen3.8-27b-fp8',
      history: [],
      input: 'hello',
      endpoint: ENDPOINT,
      ...overrides,
    };
  }

  it('accepts a credential-free endpoint (empty apiKey) so local no-auth upstreams work', () => {
    expect(validateEndpoint({
      baseUrl: 'http://172.17.0.1:8000/v1', apiKey: '', supportsImages: false,
    })).toEqual({ ok: true });
    expect(validateAgentBridgeRequest(bridge())).toEqual({ ok: true });
  });

  it('validates optional resolved model limits', () => {
    expect(validateEndpoint({ ...ENDPOINT, contextWindow: 1048576, maxTokens: 393216 })).toEqual({ ok: true });
    for (const value of [0, -1, 1.5, '100', null]) {
      expect(validateEndpoint({ ...ENDPOINT, contextWindow: value }).ok).toBe(false);
      expect(validateEndpoint({ ...ENDPOINT, maxTokens: value }).ok).toBe(false);
    }
  });

  it('accepts Hub-resolved reasoning off modes and rejects unknown modes', () => {
    for (const reasoningOffMode of ['none', 'deepseek', 'omit', 'anthropic-disabled', 'anthropic-between-tools']) {
      const endpoint = { ...ENDPOINT, reasoningOffMode };
      expect(validateEndpoint(endpoint)).toEqual({ ok: true });
      expect(validateAgentBridgeRequest(bridge({ endpoint }))).toEqual({ ok: true });
    }
    const invalidEndpoint = { ...ENDPOINT, reasoningOffMode: 'unsupported' };
    expect(validateEndpoint(invalidEndpoint).ok).toBe(false);
    expect(validateAgentBridgeRequest(bridge({ endpoint: invalidEndpoint })).ok).toBe(false);
  });

  it('still accepts a non-empty apiKey', () => {
    const endpoint = {
      baseUrl: 'https://inference.example.com/v1',
      apiKey: 'sk-xyz-0123456789abcdef',
      supportsImages: true,
    };
    expect(validateEndpoint(endpoint)).toEqual({ ok: true });
    expect(validateAgentBridgeRequest(bridge({ endpoint }))).toEqual({ ok: true });
  });

  it('accepts every supported provider on both public and bridge requests', () => {
    const body = bridge({
      provider: 'openai-codex',
      model: 'gpt-5.6-luna',
      endpoint: {
        baseUrl: 'http://ai-proxy-hub:4000/api/openai-codex/v1',
        apiKey: 'preflight-key',
        supportsImages: true,
      },
    });
    expect(validateAgentBridgeRequest(body)).toEqual({ ok: true });
    const { endpoint: _endpoint, ...publicBody } = body;
    expect(validateAgentChatRequest(publicBody)).toEqual({ ok: true });
    expect(validateAgentBridgeRequest({ ...body, model: 'gpt-5.6-sol' })).toEqual({ ok: true });
    expect(validateAgentChatRequest({ ...publicBody, provider: 'copilot' })).toEqual({ ok: true });
    for (const provider of ['deepseek', 'azure']) {
      expect(validateAgentChatRequest({ ...publicBody, provider })).toEqual({ ok: true });
      expect(validateAgentBridgeRequest({ ...body, provider })).toEqual({ ok: true });
    }
  });

  it('rejects baseUrl that is missing, invalid, non-http(s), or carries credentials', () => {
    expect(validateEndpoint({ apiKey: '', supportsImages: false }).ok).toBe(false);
    expect(validateEndpoint({ baseUrl: '', apiKey: '', supportsImages: false }).ok).toBe(false);
    expect(validateEndpoint({ baseUrl: 'not a url', apiKey: '', supportsImages: false }).ok).toBe(false);
    expect(validateEndpoint({ baseUrl: 'ftp://host/v1', apiKey: '', supportsImages: false }).ok).toBe(false);
    expect(validateEndpoint({ baseUrl: 'http://user:pass@host/v1', apiKey: '', supportsImages: false }).ok).toBe(false);
  });

  it('rejects an apiKey that is not a string or is oversized', () => {
    expect(validateEndpoint({ baseUrl: 'http://host/v1', apiKey: 123, supportsImages: false }).ok).toBe(false);
    expect(validateEndpoint({
      baseUrl: 'http://host/v1', apiKey: 'x'.repeat(64 * 1024 + 1), supportsImages: false,
    }).ok).toBe(false);
    expect(validateEndpoint({ baseUrl: 'http://host/v1', apiKey: '', supportsImages: 'true' }).ok).toBe(false);
  });

  it('rejects unknown endpoint fields and a missing endpoint descriptor on bridge requests', () => {
    expect(validateEndpoint({ baseUrl: 'http://host/v1', apiKey: '', supportsImages: false, api: 'openai' }).ok).toBe(false);
    expect(validateAgentBridgeRequest(bridge({ endpoint: undefined })).ok).toBe(false);
    expect(validateAgentBridgeRequest(bridge({
      endpoint: { baseUrl: 'http://host/v1', apiKey: '', supportsImages: false },
    })).ok).toBe(true);
    expect(validateAgentBridgeRequest(bridge({ endpoint: { baseUrl: 'http://host/v1' } })).ok).toBe(false);
  });

  it('parseAgentBridgeRequest returns null on invalid endpoint and the typed body otherwise', () => {
    expect(parseAgentBridgeRequest(bridge())).toEqual(bridge());
    expect(parseAgentBridgeRequest(bridge({
      endpoint: { baseUrl: '', apiKey: '', supportsImages: false },
    }))).toBeNull();
    expect(parseAgentBridgeRequest({ not: 'a request' })).toBeNull();
  });
});
