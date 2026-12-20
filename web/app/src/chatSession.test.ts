import { describe, expect, it } from 'vitest';
import {
  agentUserContentForBatch,
  agentUserContentForTurn,
  buildChatHistoryEntry,
  chatContentForTurn,
  defaultModeFor,
  modelEligible,
  queuedMessageToTurn,
  type ChatTurn,
} from './chatSession';

const entries = [
  { key: 'self-host:model', catalogId: 'model', provider: 'self-host' },
  { key: 'copilot:model', catalogId: 'copilot-model', provider: 'copilot' },
];

const attachment = { id: 'a', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
const turn: ChatTurn = { id: 't', role: 'user', content: 'text', attachments: [attachment] };

describe('chat session helpers', () => {
  it('routes eligible models and falls back to the provider encoded in legacy keys', () => {
    expect(modelEligible('self-host:model', entries)).toBe(true);
    expect(defaultModeFor('self-host:model', entries, false)).toBe('custom');
    expect(defaultModeFor('self-host:model', entries, true)).toBe('default');
    expect(defaultModeFor('other', entries, true)).toBe('custom');
  });

  it('converts turn attachments to agent and native wire shapes', () => {
    expect(agentUserContentForTurn(turn)).toEqual([
      { type: 'text', text: 'text' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]);
    expect(agentUserContentForBatch([turn, { id: 'q', role: 'user', content: 'more' }])).toEqual([
      { type: 'text', text: 'text\nmore' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ]);
    expect(chatContentForTurn(turn)).toEqual([
      { type: 'text', text: 'text' },
      { type: 'image', dataUrl: attachment.dataUrl, mediaType: 'image/png', name: 'a.png' },
    ]);
    expect(queuedMessageToTurn({ id: 'q', text: 'queued', attachments: [] })).toMatchObject({ content: 'queued' });
  });

  it('persists non-empty turns and retains the current prompt', () => {
    const saved = buildChatHistoryEntry({
      id: 's', model: 'm', system: 'keep', reasoning: 'high', mode: 'default',
      turns: [turn, { id: 'a', role: 'assistant', content: '', pending: true }], createdAt: 1,
    }, 'Title');
    expect(saved).toMatchObject({
      id: 's', title: 'Title', system: 'keep', mode: 'default',
      turns: [{ content: 'text', attachments: [attachment] }],
    });
    expect(buildChatHistoryEntry({ id: 's', model: 'm', system: '', reasoning: 'off', mode: 'custom', turns: [], createdAt: 1 })).toBeNull();
  });
});
