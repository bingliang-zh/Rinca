import { describe, expect, it } from 'vitest';
import {
  AGENT_CAPABILITY_REGISTRY,
  AGENT_MAX_FIELD_BYTES,
  AGENT_MAX_TOTAL_IMAGE_BYTES,
  AGENT_REQUEST_BODY_LIMIT_BYTES,
  agentCapabilityForModel,
  agentConfigValid,
  loadAgentConfig,
  PI_AGENT_INTERNAL_TOKEN_MIN_BYTES,
  validateAgentChatRequest,
} from '../src/agent';

describe('agentConfigValid (internal token hardening)', () => {
  it('derives availability from the bridge capability configuration, without feature flags', () => {
    const unconfigured = loadAgentConfig({} as NodeJS.ProcessEnv);
    expect(agentConfigValid(unconfigured)).toBe(false);

    const configured = loadAgentConfig({
      PI_AGENT_BASE_URL: 'http://pi-agent:4317',
      PI_AGENT_INTERNAL_TOKEN: 'a'.repeat(PI_AGENT_INTERNAL_TOKEN_MIN_BYTES),
    } as NodeJS.ProcessEnv);
    expect(agentConfigValid(configured)).toBe(true);

    const configuredWithoutFlags = loadAgentConfig({
      PI_AGENT_BASE_URL: 'http://pi-agent:4317',
      PI_AGENT_INTERNAL_TOKEN: 'a'.repeat(PI_AGENT_INTERNAL_TOKEN_MIN_BYTES),
    } as NodeJS.ProcessEnv);
    expect(agentConfigValid(configuredWithoutFlags)).toBe(true);
  });

  it('accepts an internal token of at least 32 bytes', () => {
    const token = 'a'.repeat(PI_AGENT_INTERNAL_TOKEN_MIN_BYTES);
    const config = loadAgentConfig({
      PI_AGENT_BASE_URL: 'http://pi-agent:4317',
      PI_AGENT_INTERNAL_TOKEN: token,
    } as NodeJS.ProcessEnv);
    expect(agentConfigValid(config)).toBe(true);
  });

  it('rejects an internal token shorter than 32 bytes (fail-closed per review item 11)', () => {
    const config = loadAgentConfig({
      PI_AGENT_BASE_URL: 'http://pi-agent:4317',
      PI_AGENT_INTERNAL_TOKEN: 'too-short-token',
    } as NodeJS.ProcessEnv);
    expect(Buffer.byteLength(config.internalToken, 'utf8')).toBeLessThan(PI_AGENT_INTERNAL_TOKEN_MIN_BYTES);
    expect(agentConfigValid(config)).toBe(false);
  });

  it('measures the token length in UTF-8 bytes (multi-byte characters are longer)', () => {
    // 11 two-byte Latin-1 chars = 22 bytes; add ASCII to reach 32 bytes while
    // keeping the UTF-16 length below 32 to prove bytes are what matter.
    const token = 'é'.repeat(11) + 'abcdefghij';
    const config = loadAgentConfig({
      PI_AGENT_BASE_URL: 'http://pi-agent:4317',
      PI_AGENT_INTERNAL_TOKEN: token,
    } as NodeJS.ProcessEnv);
    expect(token.length).toBe(21);
    expect(Buffer.byteLength(token, 'utf8')).toBe(32);
    expect(agentConfigValid(config)).toBe(true);
  });

  it('keeps the body limit large enough for the decoded image budget after base64 expansion', () => {
    const base64Bytes = Math.ceil(AGENT_MAX_TOTAL_IMAGE_BYTES / 3) * 4;
    expect(AGENT_REQUEST_BODY_LIMIT_BYTES).toBeGreaterThan(
      base64Bytes + AGENT_MAX_FIELD_BYTES + 4096,
    );
  });
});

describe('agentCapabilityForModel (provider-agnostic eligibility)', () => {
  it('keeps reviewed family labels while allowing the generic catalog fallback', () => {
    const families = AGENT_CAPABILITY_REGISTRY.map((p) => p.family);
    expect(families).toEqual(['qwen3.8', 'deepseek-v4']);
  });

  it('accepts qwen3.8 model ids', () => {
    expect(agentCapabilityForModel({ id: 'Qwen3.8-27B-fp8' })).not.toBeNull();
  });

  it('allows model families that are not hard-coded in the registry', () => {
    expect(agentCapabilityForModel({ id: 'Qwen3-32B-Instruct' })).not.toBeNull();
    expect(agentCapabilityForModel({ id: 'Qwen2-72B' })).not.toBeNull();
  });

  it('accepts deepseek v4 model ids', () => {
    expect(agentCapabilityForModel({ id: 'DeepSeek-V4-0.2' })).not.toBeNull();
  });

  it('allows provider model ids outside the reviewed families', () => {
    expect(agentCapabilityForModel({ id: 'deepseek-r1' })).not.toBeNull();
    expect(agentCapabilityForModel({ id: 'DeepSeek-V3' })).not.toBeNull();
    expect(agentCapabilityForModel({ id: 'gpt-5.6-sol' })).not.toBeNull();
    expect(agentCapabilityForModel({ id: '' })).toBeNull();
  });
});

describe('validateAgentChatRequest image content', () => {
  function body(overrides: Record<string, unknown> = {}) {
    return {
      conversation_id: '00000000-0000-4000-8000-000000000001',
      turn_id: '00000000-0000-4000-8000-000000000002',
      provider: 'self-host',
      model: 'Qwen3.8-8B-Instruct',
      history: [],
      input: 'hello',
      ...overrides,
    };
  }

  it.each(['/responses', '/messages', '/chat/completions'])('preserves the selected native API %s', (api_endpoint) => {
    expect(validateAgentChatRequest(body({ api_endpoint }))).toMatchObject({
      ok: true, request: { api_endpoint },
    });
  });

  it('rejects unsupported API endpoints instead of switching protocols', () => {
    expect(validateAgentChatRequest(body({ api_endpoint: '/embeddings' })).ok).toBe(false);
  });

  it.each([null, 42, {}, []])('rejects a non-string system prompt: %j', (system) => {
    expect(validateAgentChatRequest(body({ system })).ok).toBe(false);
  });

  it('bounds system prompts in trimmed UTF-8 bytes, not code units', () => {
    const system = 'é'.repeat(AGENT_MAX_FIELD_BYTES / 2);
    expect(validateAgentChatRequest(body({ system: `  ${system}  ` }))).toMatchObject({
      ok: true, request: { system },
    });
    expect(validateAgentChatRequest(body({ system: `${system}é` })).ok).toBe(false);
  });

  it('accepts ordered image parts in input and user history', () => {
    const image = { type: 'image', mediaType: 'image/png', data: 'AAAA' };
    expect(validateAgentChatRequest(body({
      input: [{ type: 'text', text: 'Describe' }, image],
      history: [
        { role: 'user', content: [image] },
        { role: 'assistant', content: 'Earlier answer' },
      ],
    })).ok).toBe(true);
  });

  it('requires current-turn text before images while preserving history order', () => {
    const image = { type: 'image', mediaType: 'image/png', data: 'AAAA' };
    expect(validateAgentChatRequest(body({
      input: [image, { type: 'text', text: 'Describe' }],
    })).ok).toBe(false);
    expect(validateAgentChatRequest(body({
      history: [
        {
          role: 'user',
          content: [image, { type: 'text', text: 'Earlier context' }, image],
        },
        { role: 'assistant', content: 'Earlier answer' },
      ],
    })).ok).toBe(true);
  });

  it('rejects data URLs, unsupported types, unknown fields, and invalid base64', () => {
    for (const image of [
      { type: 'image', mediaType: 'image/png', data: 'data:image/png;base64,AAAA' },
      { type: 'image', mediaType: 'image/gif', data: 'AAAA' },
      { type: 'image', mediaType: 'image/png', data: 'not base64!' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA', name: 'a.png' },
    ]) {
      expect(validateAgentChatRequest(body({ input: [image] })).ok).toBe(false);
    }
  });

  it('enforces per-image and total decoded image budgets', () => {
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    expect(validateAgentChatRequest(body({
      input: [{ type: 'image', mediaType: 'image/png', data: oversized }],
    })).ok).toBe(false);

    const image = Buffer.alloc(2 * 1024 * 1024).toString('base64');
    const tooManyBytes = Array.from({ length: 16 }, () => ({
      type: 'image', mediaType: 'image/png', data: image,
    }));
    expect(validateAgentChatRequest(body({ input: tooManyBytes })).ok).toBe(false);
  });
});
