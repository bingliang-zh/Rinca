import { describe, it, expect } from 'vitest';
import {
  redactSecret,
  redactText,
  redactSnippet,
  redactForLog,
  redactMessage,
} from '../src/redact.js';

describe('redactText', () => {
  it('redacts bearer tokens from arbitrary text', () => {
    const out = redactText('Authorization: Bearer abcDEF123xyz7890QWERTY token here');
    expect(out).not.toContain('abcdef123xyz7890');
    expect(out).not.toContain('Bearer abc');
    expect(out).toContain('[redacted]');
  });

  it('redacts API key markers', () => {
    const out = redactText('api_key=sk-1234567890abcdefghijklmnopqrstuv');
    expect(out).not.toContain('sk-1234567890');
    expect(out).toContain('[redacted]');
  });

  it('redacts credentials in URLs', () => {
    const out = redactText('connect to https://alice:s3cret@vllm.internal/v1');
    expect(out).not.toContain('alice:s3cret');
    expect(out).not.toContain('s3cret');
    expect(out).toContain('https://[redacted]@vllm.internal/v1');
  });

  it('redacts JSON web tokens', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    const out = redactText(jwt);
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(out).toContain('[redacted');
  });

  it('redacts long high-entropy tokens', () => {
    const token = 'A'.repeat(40);
    const out = redactText(`x ${token} y`);
    expect(out).not.toContain(token);
    expect(out).toMatch(/redacted:40/);
  });

  it('leaves ordinary text intact', () => {
    const out = redactText('The model answered normally with links to https://example.com/a');
    expect(out).toContain('https://example.com/a');
    expect(out).toContain('The model answered normally');
  });
});

describe('redactSecret', () => {
  it('never emits the original value', () => {
    const out = redactSecret('sk-super-secret-value-123456');
    expect(out).toBe('[redacted]');
    expect(out).not.toContain('super-secret');
  });
});

describe('redactSnippet', () => {
  it('never emits snippet content', () => {
    const snippet = 'Breaking news: the company reported record revenue today.';
    const out = redactSnippet(snippet);
    expect(out).not.toContain('Breaking news');
    expect(out).toContain('[redacted snippet:');
  });
});

describe('redactForLog', () => {
  it('redacts sensitive keys in nested objects and keeps structure', () => {
    const payload = {
      request_id: 'r-1',
      provider: 'self-host',
      model: 'qwen3.8-27b-fp8',
      endpoint: { baseUrl: 'https://vllm.internal', apiKey: 'sk-secret', id: 'ep-1' },
      headers: { authorization: 'Bearer abcdefghijklmnop', 'x-api-key': 'sk-123' },
      extra: { deep: { token: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ01234567' } },
    };
    const out = redactForLog(payload) as Record<string, unknown>;
    expect(out.request_id).toBe('r-1');
    expect(out.model).toBe('qwen3.8-27b-fp8');
    const ep = out.endpoint as Record<string, unknown>;
    expect(ep.apiKey).toBe('[redacted]');
    expect(ep.baseUrl).toBe('https://vllm.internal');
    const headers = out.headers as Record<string, unknown>;
    expect(headers.authorization).toBe('[redacted]');
    const deep = out.extra as { deep: Record<string, unknown> };
    expect(deep.deep.token).toBe('[redacted]');
    expect(JSON.stringify(out)).not.toContain('sk-secret');
    expect(JSON.stringify(out)).not.toContain('ABCDEFGHIJ');
  });

  it('redacts embedded secrets inside string field values', () => {
    const out = redactForLog({ error: 'upstream said Authorization: Bearer xyzSuperSecretKey' }) as Record<string, unknown>;
    expect(String(out.error)).not.toContain('SuperSecretKey');
    expect(String(out.error)).toContain('[redacted]');
  });

  it('calls the same function in a health payload style and remains deterministic', () => {
    const a = JSON.stringify(redactForLog({ q: 'user secret query', token: 'abc' }));
    const b = JSON.stringify(redactForLog({ q: 'user secret query', token: 'abc' }));
    expect(a).toBe(b);
  });
});

describe('redactMessage', () => {
  it('caps output length and redacts secrets', () => {
    const long = 'x'.repeat(5000).concat(' apiKey=sk-1234567890abcdef');
    const out = redactMessage(new Error(long));
    expect(out.length).toBeLessThanOrEqual(305);
    expect(out).not.toContain('sk-1234567890');
    expect(out).not.toContain('x'.repeat(5000));
  });

  it('handles non-Error values', () => {
    expect(redactMessage('Bearer abcdefghijklmnopqrstuvwxyz123456')).toContain('[redacted]');
  });
});
