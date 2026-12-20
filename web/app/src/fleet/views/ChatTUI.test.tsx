// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { LangProvider } from '../../i18n/i18n';
import ChatTUIView from './ChatTUI';
import { createDraftStore } from './draftStore';

const messages = [
  { id: '1', role: 'assistant', text: '', thinking: 'Private plan' },
  { id: '2', role: 'toolResult', text: 'Observed output' },
  { id: '3', role: 'assistant', text: '```ts\nconst answer = 42;\n```' },
] as const;

afterEach(cleanup);

it('collapses reasoning and tool output, and highlights fenced terminal text', async () => {
  const view = render(<LangProvider><ChatTUIView {...{
    session: null, draft: createDraftStore(), send: () => {}, busy: false, error: '', notice: '', messages: [...messages], commands: [],
  }} /></LangProvider>);
  const groups = [...view.container.querySelectorAll<HTMLDetailsElement>('details')];
  expect(groups.map(group => group.open)).toEqual([false, false]);
  fireEvent.click(groups[0].querySelector('summary')!);
  expect(groups[0].textContent).toContain('Private plan');
  fireEvent.click(groups[1].querySelector('summary')!);
  expect(groups[1].textContent).toContain('Observed output');
  await waitFor(() => expect(view.container.querySelector('.hljs-keyword')?.textContent).toBe('const'));
});

it('shows messages typed into a running Pi as pending queue lines', () => {
  const view = render(<LangProvider><ChatTUIView {...{
    session: 's', draft: createDraftStore(), send: () => {}, busy: true, error: '', notice: '', messages: [], commands: [],
    queued: { steering: ['Check the failing test first'], followUp: [] },
  }} /></LangProvider>);
  const section = view.container.querySelector('[data-chat-queued]')!;
  expect(section.querySelectorAll('[data-chat-queued-message]')).toHaveLength(1);
  expect(section.textContent).toContain('Check the failing test first');
  expect(section.textContent).toContain('queued');
});
