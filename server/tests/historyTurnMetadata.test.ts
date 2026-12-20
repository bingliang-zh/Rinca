/**
 * Server-side normalization of per-assistant-turn response metrics
 * (TTFT / decode rate / tokens): the hub DB is the source of truth for
 * client history (spec 47), so metrics must survive the cloud round-trip.
 */
import { describe, expect, it } from 'vitest';
import { normalizeChatEntries } from '../src/historyStore';

const BASE_ENTRY = {
  id: 'conv-1',
  title: 'hello',
  model: 'self-host:qwen3.8',
  mode: 'custom',
  reasoningEffort: 'off',
  createdAt: 1,
  updatedAt: 2,
};

const METADATA = {
  ttftMs: 123.4,
  durationMs: 5000,
  outputTokens: 42,
  outputChars: 180,
  decodeTokensPerSecond: 24.5,
  decodeCharsPerSecond: null,
};

function entriesWith(turns: unknown[]) {
  return normalizeChatEntries([{ ...BASE_ENTRY, turns }]).entries;
}

describe('historyStore turn metadata normalization', () => {
  it('round-trips assistant turn metadata', () => {
    const [entry] = entriesWith([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a', metadata: METADATA },
    ]);
    expect(entry.turns[1].metadata).toEqual(METADATA);
  });

  it('keeps sources and metadata together on one turn', () => {
    const [entry] = entriesWith([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'a',
        sources: [{ id: 's1', title: 'One', url: 'https://example.com/one' }],
        metadata: METADATA,
      },
    ]);
    expect(entry.turns[1].sources).toEqual([{ id: 's1', title: 'One', url: 'https://example.com/one' }]);
    expect(entry.turns[1].metadata).toEqual(METADATA);
  });

  it('drops metadata from user turns and from empty objects', () => {
    const [entry] = entriesWith([
      { role: 'user', content: 'q', metadata: METADATA },
      { role: 'assistant', content: 'a', metadata: {} },
    ]);
    expect(entry.turns[0].metadata).toBeUndefined();
    expect(entry.turns[1].metadata).toBeUndefined();
  });

  it('sanitizes malformed fields instead of dropping the turn', () => {
    const [entry] = entriesWith([
      {
        role: 'assistant',
        content: 'a',
        metadata: {
          ttftMs: 'fast',
          durationMs: 4899.9,
          outputTokens: -3,
          outputChars: '120',
          decodeTokensPerSecond: Infinity,
          decodeCharsPerSecond: 77,
        },
      },
    ]);
    expect(entry.turns[0].content).toBe('a');
    expect(entry.turns[0].metadata).toEqual({
      ttftMs: null,
      durationMs: 4899,
      outputTokens: null,
      outputChars: 0,
      decodeTokensPerSecond: null,
      decodeCharsPerSecond: 77,
    });
  });

  it('ignores a non-object metadata value', () => {
    const [entry] = entriesWith([
      { role: 'assistant', content: 'a', metadata: '12ms' },
    ]);
    expect(entry.turns[0].metadata).toBeUndefined();
  });
});
