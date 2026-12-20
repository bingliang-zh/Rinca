import { describe, expect, it } from 'vitest';
import {
  dedupeSources,
  isSafePublicSourceUrl,
  sliceAgentHistory,
} from './agentSources';
import type { AgentHistorySource } from './agentTypes';

describe('history helpers', () => {
  it('deduplicates sources by URL preserving first occurrence', () => {
    const mixed: AgentHistorySource[] = [
      { id: 'a', title: 'A', url: 'https://x/a' },
      { id: 'b', title: 'B', url: 'https://x/a' }, // same URL, later id wins nothing
      { id: 'c', title: 'C', url: '' },
      { id: 'd', title: 'D', url: 'https://x/d' },
    ];
    expect(dedupeSources(mixed)).toEqual([
      { id: 'a', title: 'A', url: 'https://x/a' },
      { id: 'd', title: 'D', url: 'https://x/d' },
    ]);
  });

  it('drops unsafe or private source URLs (credentials, loopback, private, link-local)', () => {
    const withUnsafe: AgentHistorySource[] = [
      { id: 'ok', title: 'Ok', url: 'https://example.com/ok' },
      { id: 'cred', title: 'Cred', url: 'https://user:pass@example.com/private' },
      { id: 'loopback', title: 'Loopback', url: 'http://127.0.0.1/x' },
      { id: 'private', title: 'Private', url: 'http://192.168.1.5/x' },
      { id: 'linklocal', title: 'LinkLocal', url: 'http://169.254.0.1/x' },
      { id: 'badhost', title: 'BadHost', url: 'https://corp.internal/x' },
      { id: 'unspec', title: 'Unspec', url: 'http://[::]/x' },
      { id: 'mapped', title: 'Mapped', url: 'http://[::ffff:127.0.0.1]/x' },
      { id: 'mappedhex', title: 'MappedHex', url: 'http://[::ffff:7f00:1]/x' },
      { id: 'compat', title: 'Compat', url: 'http://[::c0a8:101]/x' },
      { id: 'mappedprivate', title: 'MappedPrivate', url: 'http://[::192.168.1.5]/x' },
    ];
    expect(dedupeSources(withUnsafe)).toEqual([
      { id: 'ok', title: 'Ok', url: 'https://example.com/ok' },
    ]);
  });

  it('keeps public IPv4-mapped IPv6 source URLs', () => {
    expect(isSafePublicSourceUrl('http://[::ffff:8.8.8.8]/x')).toBe(true);
    expect(isSafePublicSourceUrl('http://[2001:4860:4860::8888]/x')).toBe(true);
  });

  it('slices frozen messages to the tail strictly after the covered prefix', () => {
    const messages = [
      { role: 'user' as const, content: 'u0' },
      { role: 'assistant' as const, content: 'a0', sources: [{ id: 's', title: 'S', url: 'https://x/s' }] },
      { role: 'user' as const, content: 'u1' },
      { role: 'assistant' as const, content: 'a1' },
      { role: 'user' as const, content: 'u2' },
      { role: 'assistant' as const, content: 'a2' },
    ];
    const tail = sliceAgentHistory(messages, 4);
    expect(tail).toEqual([
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
    ]);
  });

  it('returns the full transcript when covered is 0', () => {
    const messages = [
      { role: 'user' as const, content: 'u' },
      { role: 'assistant' as const, content: 'a' },
    ];
    expect(sliceAgentHistory(messages, 0)).toEqual([
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ]);
  });

  it('clamps an out-of-range covered count to the message length', () => {
    const messages = [
      { role: 'user' as const, content: 'u' },
      { role: 'assistant' as const, content: 'a' },
    ];
    expect(sliceAgentHistory(messages, 99)).toEqual([]);
  });
});
