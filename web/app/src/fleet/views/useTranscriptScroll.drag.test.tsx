// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../harness/api';
import { useTranscriptScroll } from './useTranscriptScroll';

afterEach(cleanup);
afterEach(() => {
  for (const key of ['scrollHeight', 'clientHeight'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key);
    if (descriptor?.configurable) Reflect.deleteProperty(HTMLElement.prototype, key);
  }
});

const stubGeometry = (scrollHeight: number, clientHeight: number) => {
  for (const [key, value] of [['scrollHeight', scrollHeight], ['clientHeight', clientHeight]] as const)
    Object.defineProperty(HTMLElement.prototype, key, { configurable: true, get: () => value });
};

const messages: AgentMessage[] = [
  { id: '1', role: 'user', text: 'first' },
  { id: '2', role: 'assistant', text: 'second' },
] as AgentMessage[];

/** Renders the hook against a real scroll container the way the chat log does. */
function mountTranscript() {
  function Transcript({ list }: { list: AgentMessage[] }) {
    const scroll = useTranscriptScroll('s', list, vi.fn(), false);
    return <div data-chat-log ref={scroll.ref} onScroll={scroll.onScroll} />;
  }
  const { rerender } = render(<Transcript list={messages} />);
  const log = document.querySelector<HTMLDivElement>('[data-chat-log]')!;
  return { log, rerender: (next: AgentMessage[]) => rerender(<Transcript list={next} />) };
}

it('restores the reader after a pane move silently resets the container to the top', () => {
  stubGeometry(4000, 1000);
  const { log, rerender } = mountTranscript();
  // Mount anchors a fresh transcript to its end.
  expect(log.scrollTop).toBe(3000);

  // Reordering the workspace's keyed children detaches and re-inserts the
  // pane; the browser silently resets the scroll container without a scroll
  // event, and the transcript itself did not change.
  log.scrollTop = 0;
  rerender(messages);
  expect(log.scrollTop).toBe(3000);
});

it('keeps the top when the reader scrolled there themselves: the anchor says top', () => {
  stubGeometry(4000, 1000);
  const { log, rerender } = mountTranscript();
  // A real scroll to the top fires the scroll handler, which re-anchors there.
  log.scrollTop = 0;
  log.dispatchEvent(new Event('scroll'));
  rerender(messages);
  expect(log.scrollTop).toBe(0);
});

it('does not fight a content change: a new transcript owns the position', () => {
  stubGeometry(4000, 1000);
  const { log, rerender } = mountTranscript();
  expect(log.scrollTop).toBe(3000);
  log.scrollTop = 0;
  // New content arriving while the container sits at the top is a normal
  // transcript change; the anchoring effect owns the position, not the
  // pane-move recovery.
  rerender([...messages, { id: '3', role: 'user', text: 'third' } as AgentMessage]);
  expect(log.scrollTop).toBe(3000);
});
