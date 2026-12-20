// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { LangProvider } from '../../i18n/i18n';
import ChatRichView from './ChatRich';
import { createDraftStore } from './draftStore';
import { formatBrowserLocalDateTime } from '../../i18n/dateTime';
import type { AgentMessage } from '../../harness/api';

afterEach(() => { cleanup(); vi.useRealTimers(); });

const messages: AgentMessage[] = [
  { id: '1', role: 'user', text: 'Take a look', timestamp: new Date(2026, 7, 18, 9, 5).getTime() },
  { id: '2', role: 'assistant', text: 'Done.', model: 'gpt-6.2-sol', thinkingLevel: 'high', e2eMs: 4820,
    timestamp: new Date(2026, 7, 18, 9, 5, 30).getTime(), endTime: new Date(2026, 7, 18, 9, 6).getTime() },
];

const view = () => render(<LangProvider><ChatRichView {...{
  session: 's', draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '', commands: [], messages,
}} /></LangProvider>);

it('clocks a same-day user message as HH:mm inside the bubble corner', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
  const time = view().container.querySelector('[data-agent-message="user"] time[data-chat-message-time]');
  expect(time?.textContent).toBe('09:05');
});

it('clocks an assistant reply with its end time, not its start', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
  const time = view().container.querySelector('[data-agent-message="assistant"] time[data-chat-message-time]');
  expect(time?.textContent).toBe('09:06');
});

it('hovers to the full local date-time', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
  const time = view().container.querySelector('[data-agent-message="assistant"] time[data-chat-message-time]')!;
  // The shared TooltipLayer (design rule: no browser-delayed title) reads
  // the full stamp from data-tooltip.
  expect(time.getAttribute('data-tooltip')).toBe(formatBrowserLocalDateTime(messages[1].endTime!, 'en'));
});

it('keeps the model/thinking/duration line free of clock text', () => {
  const meta = view().container.querySelector('[data-agent-message="assistant"] .replyMetadata, [data-agent-message="assistant"] [class*=replyMetadata]');
  expect(meta?.textContent).toBe('gpt-6.2-sol:high 4.8s');
});

it('divides days with a centered Today label and repeats per day', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 7, 18, 18, 0, 0));
  const days = [...view().container.querySelectorAll('[data-chat-day]')].map(day => day.textContent);
  expect(days).toEqual(['Today']);
});

it('labels a cross-day transcript per distinct day', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 7, 19, 12, 0, 0));
  const days = [...view().container.querySelectorAll('[data-chat-day]')].map(day => day.textContent);
  expect(days).toEqual(['Yesterday']);
});

it('shows a short date on other-day clocks', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 8, 2, 12, 0, 0));
  const time = view().container.querySelector('[data-agent-message="user"] time[data-chat-message-time]');
  expect(time?.textContent).toMatch(/^8\/18\/26 09:05$|^2026\/8\/18 09:05$/);
});

it('renders no clock without timestamps', () => {
  const view2 = render(<LangProvider><ChatRichView {...{
    session: 's', draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '',
    messages: [{ id: '1', role: 'user', text: 'no clock here' }],
  }} /></LangProvider>);
  expect(view2.container.querySelector('[data-chat-message-time]')).toBeNull();
  expect(view2.container.querySelector('[data-chat-day]')).toBeNull();
});
