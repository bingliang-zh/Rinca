// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, createEvent, fireEvent, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { TooltipLayer } from '@hub/shared';
import { ChatTab } from './ChatTab';
import { sendChat } from './chat/dispatch';
import { ChatProvider, useChat } from './contexts/ChatContext';
import type { ChatAttachment } from './chatSession';
import { LangProvider, useLang } from './i18n/i18n';
import { ChatMessageContent } from './ChatMessageContent';

const mockConfig = vi.hoisted(() => ({
  chat: {
    models: [{
      key: 'self-host:fixture',
      modelId: 'fixture',
      provider: 'self-host',
      endpoints: ['/chat/completions'],
      reasoningOptions: [],
      label: 'Self-Host / fixture',
      supportsImagesByEndpoint: { '/chat/completions': true },
    }],
    defaultModel: 'self-host:fixture',
    modelDispatch: {},
  },
}));

vi.mock('@hub/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hub/shared')>();
  return { ...actual, Button: 'button' };
});

vi.mock('./config', () => ({
  useConfig: () => mockConfig,
}));

vi.mock('./chat/dispatch', () => ({
  sendChat: vi.fn(),
  setModelDispatchEntries: vi.fn(),
}));

const HISTORY_KEY = 'ai-proxy-hub.chat.history.trusted-lan';
const DISPLAY_MODE_KEY = 'ai-proxy-hub.chat.display-markdown';
const FIXTURE_ID = 'markdown-fixture';
const MARKDOWN_FIXTURE = [
  '## Release notes',
  '',
  '**bold** and *emphasis*',
  '',
  '- one',
  '- two',
  '',
  '```ts',
  'const answer = 42;',
  '```',
  '',
  '| Feature | Status |',
  '| --- | --- |',
  '| GFM | done |',
].join('\n');

const ATTACHMENT: ChatAttachment = {
  id: 'attachment-1',
  name: 'fixture.png',
  mediaType: 'image/png',
  dataUrl: 'data:image/png;base64,AAAA',
};

function seedHistory(content = MARKDOWN_FIXTURE) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify([{
    id: FIXTURE_ID,
    title: 'fixture',
    model: 'self-host:fixture',
    turns: [
      { role: 'user', content },
      { role: 'assistant', content },
    ],
    createdAt: 1,
    updatedAt: 1,
  }]));
}

function FixtureChat({ remountKey = 0 }: { remountKey?: number }) {
  const { loadSession } = useChat();
  useEffect(() => loadSession(FIXTURE_ID), [loadSession]);
  return <ChatTab key={remountKey} token="mock-token" />;
}

function ChineseLanguage() {
  const { setLang } = useLang();
  useEffect(() => setLang('zh'), [setLang]);
  return null;
}

function renderFixture(content = MARKDOWN_FIXTURE) {
  seedHistory(content);
  return render(
    <LangProvider>
      <ChatProvider>
        <FixtureChat />
      </ChatProvider>
    </LangProvider>,
  );
}

function displaySwitch(view: ReturnType<typeof render>) {
  return view.container.querySelector<HTMLInputElement>('.chat-display-floating [data-knob-switch] input')!;
}

describe('Chat Markdown display mode', () => {
  it('renders Markdown link titles through the instant shared tooltip instead of native title', () => {
    const view = render(<><TooltipLayer /><ChatMessageContent markdown content={'[Docs](https://example.com "Open documentation")'} /></>);
    const link = view.getByRole('link', { name: 'Docs' });
    expect(link.hasAttribute('title')).toBe(false);
    fireEvent.mouseOver(link);
    expect(view.getByRole('tooltip').textContent).toBe('Open documentation');
  });

  beforeEach(() => {
    localStorage.clear();
    HTMLElement.prototype.scrollTo = vi.fn();
    vi.mocked(sendChat).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('defaults to raw text and preserves Markdown markers', async () => {
    const view = renderFixture();
    await waitFor(() => expect(view.container.querySelector('.chat-user .chat-content')).not.toBeNull());
    const userContent = view.container.querySelector('.chat-user .chat-content');

    expect(userContent?.textContent).toContain('## Release notes');
    expect(userContent?.querySelector('h2')).toBeNull();
    const modeSwitch = displaySwitch(view);
    expect(modeSwitch.checked).toBe(false);
    expect(view.container.querySelector('.chat-display-floating')?.getAttribute('data-display-mode')).toBe('raw');
    modeSwitch.focus();
    expect(document.activeElement).toBe(modeSwitch);
    view.unmount();
  });

  it('loads a valid persisted Markdown preference and persists the toggle', async () => {
    localStorage.setItem(DISPLAY_MODE_KEY, 'true');
    const view = renderFixture();

    await waitFor(() => expect(view.container.querySelector('.chat-content h2')).not.toBeNull());
    expect(view.container.querySelector('.chat-content h2')?.textContent).toBe('Release notes');
    const modeSwitch = displaySwitch(view);
    expect(modeSwitch.checked).toBe(true);
    expect(view.container.querySelector('.chat-display-floating')?.getAttribute('data-display-mode')).toBe('markdown');

    fireEvent.click(modeSwitch);
    await waitFor(() => expect(modeSwitch.checked).toBe(false));
    expect(localStorage.getItem(DISPLAY_MODE_KEY)).toBe('false');
    expect(view.container.querySelector('.chat-display-floating')?.getAttribute('data-display-mode')).toBe('raw');

    fireEvent.click(modeSwitch);
    await waitFor(() => expect(modeSwitch.checked).toBe(true));
    expect(localStorage.getItem(DISPLAY_MODE_KEY)).toBe('true');

    view.rerender(
      <LangProvider>
        <ChatProvider>
          <FixtureChat remountKey={1} />
        </ChatProvider>
      </LangProvider>,
    );
    expect(displaySwitch(view).checked).toBe(true);
  });

  it('treats an invalid persisted preference as raw mode', async () => {
    localStorage.setItem(DISPLAY_MODE_KEY, 'markdown');
    const view = renderFixture();

    await waitFor(() => expect(view.container.querySelector('.chat-user .chat-content')).not.toBeNull());
    expect(displaySwitch(view).checked).toBe(false);
    expect(view.container.querySelector('.chat-content h2')).toBeNull();
  });

  it('toggling Markdown updates both user and assistant renderers together', async () => {
    const view = renderFixture();
    const historyBefore = localStorage.getItem(HISTORY_KEY);

    expect(view.container.querySelectorAll('.chat-content h2')).toHaveLength(0);
    fireEvent.click(displaySwitch(view));

    await waitFor(() => expect(view.container.querySelectorAll('.chat-content h2')).toHaveLength(2));
    expect(view.container.querySelectorAll('.chat-content table')).toHaveLength(2);
    expect(view.container.querySelectorAll('.chat-content pre code')).toHaveLength(2);
    expect(localStorage.getItem(HISTORY_KEY)).toBe(historyBefore);
  });

  it('renders GFM content while skipping raw HTML and unsafe javascript URLs', async () => {
    const view = renderFixture([
      '## Safe heading',
      '',
      '<script>alert(1)</script>',
      '',
      '[unsafe](javascript:alert(1))',
    ].join('\n'));
    fireEvent.click(displaySwitch(view));

    await waitFor(() => expect(view.container.querySelector('.chat-content h2')?.textContent).toBe('Safe heading'));
    expect(view.container.querySelector('script')).toBeNull();
    expect(view.container.querySelector('a[href^="javascript:"]')).toBeNull();
  });

  it('keeps the display switch floating at the Chat viewport bottom-right', async () => {
    const view = renderFixture();
    await waitFor(() => expect(view.container.querySelector('.chat-display-floating')).not.toBeNull());

    const floating = view.container.querySelector('.chat-display-floating');
    expect(floating?.getAttribute('data-placement')).toBe('bottom-right');
    expect(floating?.parentElement?.classList.contains('chat-messages-frame')).toBe(true);
    expect(floating?.parentElement?.querySelector('.chat-messages')).not.toBeNull();
    expect(floating?.parentElement?.nextElementSibling?.classList.contains('chat-input')).toBe(true);
    expect(view.container.querySelector('.chat-controls .chat-display-floating')).toBeNull();
    expect(view.container.querySelector('.chat-display-floating [data-knob-switch]')).toBeTruthy();
  });

  it('localizes the display switch accessible name', async () => {
    seedHistory();
    const view = render(
      <LangProvider>
        <ChineseLanguage />
        <ChatProvider>
          <FixtureChat />
        </ChatProvider>
      </LangProvider>,
    );

    await waitFor(() => expect(view.getByLabelText('\u9009\u62e9\u804a\u5929\u663e\u793a\u6a21\u5f0f')).toBeTruthy());
    expect(displaySwitch(view).checked).toBe(false);
  });

  it('uses theme variables for user and assistant message surfaces', async () => {
    const view = renderFixture();
    await waitFor(() => expect(view.container.querySelectorAll('.chat-content')).toHaveLength(2));

    const userContent = view.container.querySelector<HTMLElement>('.chat-user .chat-content');
    const assistantContent = view.container.querySelector<HTMLElement>('.chat-assistant .chat-content');
    expect(userContent?.style.getPropertyValue('--chat-message-bg')).toBe('var(--chat-user-message-bg)');
    expect(assistantContent?.style.getPropertyValue('--chat-message-bg')).toBe('var(--chat-assistant-message-bg)');
    expect(userContent?.style.getPropertyValue('--chat-message-fg')).toBe('var(--chat-user-message-fg)');
    expect(assistantContent?.style.getPropertyValue('--chat-message-fg')).toBe('var(--chat-assistant-message-fg)');
  });

  it('submits the message on Enter without requiring Cmd or Ctrl', async () => {
    const view = renderFixture();
    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'send this' } });

    const event = createEvent.keyDown(textarea, { key: 'Enter' });
    textarea.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(sendChat).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('keeps Shift+Enter available for a newline', () => {
    const view = renderFixture();
    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'line one' } });

    const event = createEvent.keyDown(textarea, { key: 'Enter', shiftKey: true });
    textarea.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(sendChat).not.toHaveBeenCalled();
    view.unmount();
  });

  it('does not submit when Enter confirms an active IME composition', () => {
    const view = renderFixture();
    const textarea = view.container.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '\u8F93\u5165\u4E2D' } });

    const event = createEvent.keyDown(textarea, { key: 'Enter', isComposing: true });
    textarea.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(sendChat).not.toHaveBeenCalled();
    view.unmount();
  });

  it('describes the Enter and Shift+Enter behavior in both languages', async () => {
    const englishView = renderFixture();
    expect(englishView.getByPlaceholderText('Message… (Enter to send, Shift + Enter for newline)')).toBeTruthy();
    englishView.unmount();

    seedHistory();
    const chineseView = render(
      <LangProvider>
        <ChineseLanguage />
        <ChatProvider>
          <FixtureChat />
        </ChatProvider>
      </LangProvider>,
    );
    await waitFor(() => expect(
      chineseView.getByPlaceholderText('\u8F93\u5165\u6D88\u606F\u2026\uFF08Enter \u53D1\u9001\uFF0CShift + Enter \u6362\u884C\uFF09'),
    ).toBeTruthy());
    chineseView.unmount();
  });

  it('does not mutate turn text or attachment data when presentation changes', () => {
    const before = {
      content: MARKDOWN_FIXTURE,
      attachments: [ATTACHMENT],
    };
    const view = render(
      <ChatMessageContent
        content={before.content}
        attachments={before.attachments}
        markdown={false}
        pending={false}
      />,
    );
    const { container } = view;
    const image = container.querySelector('img');
    expect(image?.getAttribute('src')).toBe(ATTACHMENT.dataUrl);
    expect(container.textContent).toContain('## Release notes');

    view.rerender(
      <ChatMessageContent
        content={before.content}
        attachments={before.attachments}
        markdown
        pending={false}
      />,
    );

    expect(container.querySelector('img')?.getAttribute('src')).toBe(ATTACHMENT.dataUrl);
    expect(before).toEqual({ content: MARKDOWN_FIXTURE, attachments: [ATTACHMENT] });
  });
});
