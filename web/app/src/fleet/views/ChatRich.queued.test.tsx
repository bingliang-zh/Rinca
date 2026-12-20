// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { LangProvider } from '../../i18n/i18n';
import ChatRichView from './ChatRich';
import { createDraftStore } from './draftStore';
import { agentApi } from '../../harness/api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows a working Pi and its pending messages from a real API snapshot with no submit in flight', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 's', streaming: true,
    messages: [{ id: '1', role: 'user', text: 'Start the long task' }],
    queued: { steering: ['Check the failing test first'], followUp: ['Then summarize'] },
  })));
  const detail = await agentApi('', 'device').session('s');
  const view = render(<LangProvider><ChatRichView {...{
    session: 's', draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '', commands: [],
    messages: detail.messages, queued: detail.queued, streaming: detail.state.status === 'working',
  }} /></LangProvider>);
  expect(view.container.querySelector('[data-chat-status]')?.textContent).toMatch(/working/i);
  expect((view.getByRole('textbox') as HTMLTextAreaElement).readOnly).toBe(false);
  const section = view.container.querySelector('[data-chat-queued]')!;
  const bubbles = section.querySelectorAll('[data-chat-queued-message]');
  expect(bubbles).toHaveLength(2);
  expect([...bubbles].map(bubble => bubble.textContent)).toEqual([
    expect.stringContaining('Check the failing test first'),
    expect.stringContaining('Then summarize'),
  ]);
  const delivered = view.container.querySelector('[data-chat-bubble][data-agent-message="user"]');
  expect(delivered).not.toBeNull();
  for (const bubble of bubbles) {
    expect(bubble.className).toBe(delivered?.className);
    expect(bubble.getAttribute('data-agent-message')).toBe('user');
  }
  const content = bubbles[0].querySelector('[data-chat-content]');
  const label = bubbles[0].querySelector('[data-chat-queued-badge]');
  expect(label?.textContent).toBe('queued');
  expect(content?.nextElementSibling).toBe(label);
});

it('renders no queue section when nothing is pending', () => {
  const view = render(<LangProvider><ChatRichView {...{
    session: 's', draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '',
    messages: [], commands: [],
  }} /></LangProvider>);
  expect(view.container.querySelector('[data-chat-queued]')).toBeNull();
});
