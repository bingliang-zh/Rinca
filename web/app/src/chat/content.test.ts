import { describe, expect, it } from 'vitest';
import { mergeConsecutiveUserMessages } from './content';
import type { ChatImagePart, ChatMessage } from './types';

const img: ChatImagePart = {
  type: 'image',
  dataUrl: 'data:image/png;base64,AAAA',
  mediaType: 'image/png',
  name: 'a.png',
};

describe('mergeConsecutiveUserMessages', () => {
  it('leaves an alternating transcript untouched', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'q2' },
    ];
    expect(mergeConsecutiveUserMessages(messages)).toEqual(messages);
  });

  it('merges consecutive user strings with a newline', () => {
    const messages: ChatMessage[] = [
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'q1' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'b' },
    ];
    expect(mergeConsecutiveUserMessages(messages)).toEqual([
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'q1\nq2' },
      { role: 'assistant', content: 'b' },
    ]);
  });

  it('merges consecutive user messages at the start of the transcript', () => {
    expect(mergeConsecutiveUserMessages([
      { role: 'user', content: 'first' },
      { role: 'user', content: 'second' },
    ])).toEqual([{ role: 'user', content: 'first\nsecond' }]);
  });

  it('keeps image parts in order when merging', () => {
    expect(mergeConsecutiveUserMessages([
      { role: 'user', content: 'look' },
      { role: 'user', content: [img] },
    ])).toEqual([{ role: 'user', content: [{ type: 'text', text: 'look' }, img] }]);
  });

  it('never merges across an assistant message', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'q2' },
    ];
    expect(mergeConsecutiveUserMessages(messages)).toEqual(messages);
  });

  it('does not mutate its input', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'user', content: 'q2' },
    ];
    const snapshot = JSON.parse(JSON.stringify(messages));
    mergeConsecutiveUserMessages(messages);
    expect(messages).toEqual(snapshot);
  });
});
