import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearHistory, deleteSession, deriveTitle, listHistory, normalizeHistoryEntry, renameSession, saveSession, type ChatHistoryEntry, type ChatHistoryTurn } from './chatHistory';
import type { AgentContextCheckpoint, AgentHistorySource } from './chat/agentTypes';
import type { ChatResponseMetadata } from './chat/types';

const CHECKPOINT: AgentContextCheckpoint = {
  version: 1,
  summary: 'earlier context summary',
  covered_history_messages: 2,
};

const SOURCES: AgentHistorySource[] = [
  { id: 's1', title: 'One', url: 'https://example.com/one' },
  { id: 's2', title: 'Two', url: 'https://example.com/two' },
];

function baseEntry(overrides: Partial<ChatHistoryEntry> = {}): ChatHistoryEntry {
  return {
    id: 'conv-1',
    title: 'hello',
    model: 'self-host:Qwen3.8-8B-Instruct',
    turns: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi', sources: SOURCES },
    ],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe('chatHistory agent fields + legacy migration', () => {
  it('derives a title from the first user turn without reordering on rename', () => {
    const turns: ChatHistoryTurn[] = [
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'tell me about cats' },
    ];
    expect(deriveTitle(turns)).toBe('tell me about cats');
    expect(deriveTitle([{ role: 'user', content: 'a'.repeat(200) }])).toHaveLength(60);
    const entry = baseEntry({ id: 'a', updatedAt: 1 });
    saveSession(entry);
    const next = renameSession('a', 'a-renamed');
    expect(next.map(item => item.id)).toEqual(['a']);
    expect(next[0].title).toBe('a-renamed');
  });

  it('retains the latest full snapshot when localStorage quota fails instead of overwriting cloud history with stale cache', () => {
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      saveSession(baseEntry({ id: 'first' }));
      saveSession(baseEntry({ id: 'second' }));
      expect(listHistory().map(entry => entry.id)).toEqual(['second', 'first']);
    } finally {
      write.mockRestore(); warning.mockRestore(); clearHistory();
    }
  });

  it('round-trips failed attempts, retry identity, partial output and raster attachments', () => {
    const attachment = { id: 'image-a', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
    const failedAttempts = [{
      id: 'attempt-a', afterTurn: 0, createdAt: 3,
      failure: { code: 'agent_search_failed', message: 'Search failed', retryable: true },
      turns: [{ role: 'user', content: 'Search this', attachments: [attachment] },
        { role: 'assistant', content: 'Partial answer', sources: SOURCES }],
    }];
    const entry = normalizeHistoryEntry({ ...baseEntry(), turns: [], failedAttempts, retryAttemptId: 'attempt-a' })!;
    saveSession(entry);
    expect(listHistory()[0]).toMatchObject({ turns: [], failedAttempts, retryAttemptId: 'attempt-a' });
  });

  it('rejects active/external images and dangling retry targets without losing valid failure text', () => {
    const entry = normalizeHistoryEntry({ ...baseEntry(), retryAttemptId: 'missing', failedAttempts: [{
      id: 'attempt-a', afterTurn: 999, createdAt: 3,
      failure: { code: 'agent_search_failed', message: 'Search failed', retryable: false },
      turns: [{ role: 'user', content: 'Search this', attachments: [
        { id: 'bad', name: 'a.svg', mediaType: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,AAAA' },
        { id: 'external', name: 'a.png', mediaType: 'image/png', dataUrl: 'https://example.com/a.png' },
      ] }],
    }] })!;
    expect(entry.retryAttemptId).toBeUndefined();
    expect(entry.failedAttempts?.[0]).toMatchObject({ afterTurn: 2, turns: [{ role: 'user', content: 'Search this' }] });
    expect(entry.failedAttempts?.[0].turns[0].attachments).toBeUndefined();
  });

  it('round-trips mode, reasoningEffort, checkpoint and per-turn sources', () => {
    const entry = baseEntry({
      mode: 'default',
      reasoningEffort: 'medium',
      checkpoint: CHECKPOINT,
    });
    saveSession(entry);
    const loaded = listHistory();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({
      id: 'conv-1',
      mode: 'default',
      reasoningEffort: 'medium',
      checkpoint: CHECKPOINT,
    });
    expect(loaded[0].turns[1]).toMatchObject({ role: 'assistant', sources: SOURCES });
  });

  it('treats a legacy saved conversation without an explicit mode as Custom', () => {
    const legacy = baseEntry();
    delete legacy.mode;
    delete (legacy as unknown as Record<string, unknown>).reasoningEffort;
    delete (legacy as unknown as Record<string, unknown>).checkpoint;
    saveSession(legacy);
    const loaded = listHistory()[0];
    expect(loaded.mode).toBe('custom');
    expect(loaded.reasoningEffort).toBe('off');
    expect(loaded.checkpoint).toBeUndefined();
  });

  it('drops malformed checkpoint and non-string reasoning fields', () => {
    saveSession(baseEntry({
      mode: 'default',
      reasoningEffort: 42 as unknown as string,
      checkpoint: { version: 99, summary: 12, covered_history_messages: 'x' } as unknown as AgentContextCheckpoint,
    }));
    const loaded = listHistory()[0];
    expect(loaded.checkpoint).toBeUndefined();
    expect(loaded.reasoningEffort).toBe('off');
    expect(loaded.mode).toBe('default');
  });

  it('normalizes only assistant sources that look like usable references', () => {
    saveSession(baseEntry({
      turns: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', sources: [
          { id: 'ok', title: 'Ok', url: 'https://example.com/ok' },
          { id: 'bad', title: 'No URL' } as unknown as AgentHistorySource,
          { id: 'nourl', title: 'No URL', url: '' },
          { id: 'unsafe', title: 'Unsafe', url: 'javascript:alert(1)' },
          { id: 'cred', title: 'Cred', url: 'https://user:pass@example.com/x' },
          { id: 'loopback', title: 'Loopback', url: 'http://127.0.0.1/x' },
          { id: 'private', title: 'Private', url: 'http://10.1.2.3/x' },
          { id: 'internal', title: 'Internal', url: 'https://corp.internal/x' },
        ] },
      ],
    }));
    const loaded = listHistory()[0];
    expect(loaded.turns[1].sources).toEqual([
      { id: 'ok', title: 'Ok', url: 'https://example.com/ok' },
    ]);
    // The empty-URL and javascript-only rows are not usable public references.
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('nourl');
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('unsafe');
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('cred');
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('loopback');
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('private');
    expect(loaded.turns[1].sources?.map((source) => source.id)).not.toContain('internal');
  });

  it('newest-first ordering and upsert by id keep agent fields intact', () => {
    saveSession(baseEntry({ id: 'older', title: 'older', model: 'self-host:a', turns: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], createdAt: 1, updatedAt: 1 }));
    saveSession(baseEntry({ id: 'newer', title: 'newer', mode: 'custom', turns: [{ role: 'user', content: 'z' }, { role: 'assistant', content: 'w' }], createdAt: 3, updatedAt: 3 }));
    saveSession(baseEntry({ id: 'older', title: 'older-updated', mode: 'custom', turns: [{ role: 'user', content: 'x2' }, { role: 'assistant', content: 'y2' }], createdAt: 1, updatedAt: 4 }));

    const loaded = listHistory();
    expect(loaded.map((e) => e.id)).toEqual(['older', 'newer']);
    expect(loaded[0].title).toBe('older-updated');
    expect(loaded[0].turns[1].content).toBe('y2');
  });

  it('derives list order from last activity (spec 47): no manual order', () => {
    saveSession(baseEntry({ id: 'a', updatedAt: 1 }));
    saveSession(baseEntry({ id: 'b', updatedAt: 2 }));
    expect(listHistory().map((e) => e.id)).toEqual(['b', 'a']);
    // Renaming must not bump the order.
    renameSession('a', 'a-renamed');
    expect(listHistory().map((e) => e.id)).toEqual(['b', 'a']);
    // A later turn in the older conversation bumps it to the top.
    saveSession(baseEntry({ id: 'a', title: 'a-renamed', updatedAt: 3 }));
    expect(listHistory().map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('keeps the stored order for equal updatedAt (stable sort)', () => {
    localStorage.setItem('ai-proxy-hub.chat.history.trusted-lan', JSON.stringify([
      baseEntry({ id: 'x', updatedAt: 5 }),
      baseEntry({ id: 'y', updatedAt: 5 }),
    ]));
    expect(listHistory().map((e) => e.id)).toEqual(['x', 'y']);
  });

  it('keepassers: corrupt JSON and empty history resolve to []', () => {
    expect(listHistory()).toEqual([]);
    localStorage.setItem('ai-proxy-hub.chat.history.trusted-lan', '{oops');
    expect(listHistory()).toEqual([]);
    localStorage.setItem('ai-proxy-hub.chat.history.trusted-lan', JSON.stringify({ not: 'array' }));
    expect(listHistory()).toEqual([]);
  });

  it('deleteSession removes only that conversation from local history', () => {
    saveSession(baseEntry({ id: 'a', mode: 'custom', turns: [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }] }));
    saveSession(baseEntry({ id: 'b', mode: 'default', checkpoint: CHECKPOINT, turns: [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }] }));
    const next = deleteSession('a');
    expect(next.map((e) => e.id)).toEqual(['b']);
    expect(listHistory().map((e) => e.id)).toEqual(['b']);
    clearHistory();
    expect(listHistory()).toEqual([]);
  });
});

const METADATA = {
  ttftMs: 123.4,
  durationMs: 5000,
  outputTokens: 42,
  outputChars: 180,
  decodeTokensPerSecond: 24.5,
  decodeCharsPerSecond: null,
};

describe('chatHistory turn metadata (metrics survive a reload)', () => {
  it('round-trips assistant turn metrics through storage', () => {
    saveSession(baseEntry({
      turns: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', metadata: METADATA },
      ],
    }));
    const loaded = listHistory()[0];
    expect(loaded.turns[1].metadata).toEqual(METADATA);
  });

  it('keeps sources and metadata on the same turn', () => {
    saveSession(baseEntry({
      turns: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', sources: SOURCES, metadata: METADATA },
      ],
    }));
    const loaded = listHistory()[0];
    expect(loaded.turns[1].sources).toEqual(SOURCES);
    expect(loaded.turns[1].metadata).toEqual(METADATA);
  });

  it('drops metadata from user turns and empty objects', () => {
    saveSession(baseEntry({
      turns: [
        { role: 'user', content: 'q', metadata: METADATA },
        { role: 'assistant', content: 'a', metadata: {} as unknown as ChatResponseMetadata },
      ],
    }));
    const loaded = listHistory()[0];
    expect(loaded.turns[0].metadata).toBeUndefined();
    expect(loaded.turns[1].metadata).toBeUndefined();
  });

  it('sanitizes malformed metadata fields without dropping the whole turn', () => {
    saveSession(baseEntry({
      turns: [
        { role: 'user', content: 'q' },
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
          } as unknown as typeof METADATA,
        },
      ],
    }));
    const loaded = listHistory()[0];
    expect(loaded.turns[1].content).toBe('a');
    expect(loaded.turns[1].metadata).toEqual({
      ttftMs: null,
      durationMs: 4899,
      outputTokens: null,
      outputChars: 0,
      decodeTokensPerSecond: null,
      decodeCharsPerSecond: 77,
    });
  });
});
