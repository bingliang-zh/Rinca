// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { LangProvider } from '../i18n/i18n';
import { AgentTranscript } from './AgentTranscript';
import type { AgentMessage } from './api';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders a pasted multi-line user message with its line breaks', () => {
  // The reported UI bug: text pasted with real newlines and sent reached Pi
  // intact (the native TUI shows every line), but the markdown bubble read
  // each single newline as a CommonMark soft break and collapsed the message
  // onto one line — everything past the first Enter vanished from the layout.
  // A chat bubble is not prose: the line the author ended must stay ended.
  const view = render(<LangProvider><AgentTranscript markdown
    messages={[{ id: '1', role: 'user', text: '第一句说明来意\n第二句补充细节\n第三句收尾' }]}
    loadAttachment={async () => new Blob()} onDownload={() => {}} /></LangProvider>);
  const content = view.container.querySelector('[data-chat-content]')!;
  expect(content.querySelectorAll('br')).toHaveLength(2);
  for (const line of ['第一句说明来意', '第二句补充细节', '第三句收尾'])
    expect(content.textContent).toContain(line);
});

it('renders active thinking and tool output without crashing', () => {
  const view = render(<LangProvider><AgentTranscript markdown activityPreview streaming
    messages={[
      { id: '1', role: 'assistant', text: '', thinking: 'Planning', toolCalls: [{ id: 'call', name: 'search', args: {} }] },
      { id: '2', role: 'toolResult', text: 'Searching', toolCallId: 'call', partial: true },
    ]} loadAttachment={async () => new Blob()} onDownload={() => {}} /></LangProvider>);
  const activity = view.container.querySelector('details');
  expect(activity?.open).toBe(true);
  expect(activity?.textContent).toContain('Planning');
  expect(activity?.textContent).toContain('Searching');
});

it('renders each tool-with-text message once when an older page is prepended while scrolling up', () => {
  // The reported Fleet bug: scrolling a long chat pane upward pages older
  // messages in above the viewport; at the top, messages appeared twice.
  // An assistant message with both a tool call and visible text renders as
  // an activity group and a reply bubble — two siblings. When both keyed on
  // message.id, React mis-reconciled the prepended list and duplicated the
  // activity nodes in the DOM.
  const warnings: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); original(...args); };
  try {
    const withTools = (id: string): AgentMessage[] => [{
      id, role: 'assistant', text: `checking ${id}`,
      toolCalls: [{ id: `call-${id}`, name: 'bash', args: {} }],
    }];
    const transcript = [...withTools('1'), ...withTools('2')];
    const view = render(<LangProvider><AgentTranscript markdown activityPreview
      messages={transcript} loadAttachment={async () => new Blob()} onDownload={() => {}} /></LangProvider>);
    view.rerender(<LangProvider><AgentTranscript markdown activityPreview
      messages={[...withTools('0'), ...transcript]} loadAttachment={async () => new Blob()} onDownload={() => {}} /></LangProvider>);
    const keyWarnings = warnings.filter(warning => warning.includes('same key'));
    expect(keyWarnings, `React duplicate-key warnings: ${keyWarnings.join(' | ')}`).toEqual([]);
    expect(view.container.querySelectorAll('details.fleet-chat-activity')).toHaveLength(3);
    expect(view.container.querySelectorAll('article[data-agent-message="assistant"]')).toHaveLength(3);
  } finally {
    console.error = original;
  }
});

it('previews completed tool images outside collapsed activity and releases the blob on unmount', async () => {
  const createObjectURL = vi.fn().mockReturnValue('blob:test-image');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
  const loadImage = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(new Blob());
  const view = render(<LangProvider><AgentTranscript markdown activityPreview
    messages={[{ id: '1', role: 'toolResult', text: 'Screenshot', toolName: 'read', images: [{ id: 'image-id' }] }]}
    loadImage={loadImage} loadAttachment={async () => new Blob()} onDownload={() => {}} /></LangProvider>);
  fireEvent.click(await view.findByRole('button'));
  const image = await view.findByRole('img');
  expect(image.getAttribute('src')).toBe('blob:test-image');
  expect(image.closest('details')).toBeNull();
  expect(image.closest('a')?.getAttribute('href')).toBe('blob:test-image');
  expect(loadImage).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:test-image');
});
