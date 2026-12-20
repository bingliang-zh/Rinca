// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { LangProvider } from '../../i18n/i18n';
import { createDraftStore } from './draftStore';

const { contentRenders } = vi.hoisted(() => ({ contentRenders: { count: 0 } }));
vi.mock('../../ChatMessageContent', () => ({
  ChatMessageContent: ({ content }: { content: string }) => { contentRenders.count++; return <>{content}</>; },
}));

afterEach(() => { cleanup(); contentRenders.count = 0; });

it('typing in the composer does not re-render a single message body', async () => {
  // The reported lag: every keystroke re-rendered the pane, and with it the
  // whole transcript and every message's markdown re-parse — proportional to
  // session length. The draft lives in an external store the composer alone
  // subscribes to, so message bodies must stay untouched while typing.
  const { default: ChatRichView } = await import('./ChatRich');
  const messages = Array.from({ length: 30 }, (_, index) => ({ id: `${index}`, role: 'assistant', text: `reply ${index}` }));
  const view = render(<LangProvider><ChatRichView {...{
    session: 's', draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '', messages, commands: [],
  }} /></LangProvider>);
  const afterFirstPaint = contentRenders.count;
  expect(afterFirstPaint).toBe(30);
  const field = view.getByRole('textbox') as HTMLTextAreaElement;
  for (const ch of 'typing in a long session') {
    fireEvent.change(field, { target: { value: `${field.value}${ch}` } });
  }
  expect(field.value).toBe('typing in a long session');
  expect(contentRenders.count).toBe(afterFirstPaint);
});
