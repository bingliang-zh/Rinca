// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatTab } from './ChatTab';
import chatStyles from './Chat.module.css';
import { reasoningOptionsForModel } from './chat/reasoningOptions';
import type { AgentContextCheckpoint, AgentHistorySource } from './chat/agentTypes';
import type { AgentFailure } from './chatSession';
import type { CurrentSession } from './chatSession';

type Mock = ReturnType<typeof vi.fn>;

interface MockChat {
  session: CurrentSession;
  draft: string;
  displayMode: 'raw' | 'markdown';
  reasoningEffort: string;
  apiEndpoint: string;
  draftAttachments: Array<{ id: string; name: string; mediaType: string; dataUrl: string }>;
  busy: boolean;
  queue: Array<{ id: string; text: string; attachments: Array<{ id: string; name: string; mediaType: string; dataUrl: string }> }>;
  error: string | null;
  agentEligibleEntries: Array<{ key: string; catalogId: string }>;
  agentSearching: boolean;
  agentCompacting: boolean;
  failure: AgentFailure | null;
  setDraft: Mock;
  setDisplayMode: Mock;
  setModel: Mock;
  setSystem: Mock;
  setReasoningEffort: Mock;
  setApiEndpoint: Mock;
  setDraftAttachments: Mock;
  setAvailableModels: Mock;
  setAgentEligibleEntries: Mock;
  setMode: Mock;
  send: Mock;
  stop: Mock;
  retry: Mock;
  continueInCustom: Mock;
  newChat: Mock;
}

const chatMock = vi.hoisted(() => ({ current: null as unknown as MockChat }));
const configMock = vi.hoisted(() => ({ current: null as unknown as ReturnType<typeof buildConfig> }));
const fetchAgentModelsMock = vi.hoisted(() => vi.fn());

vi.mock('./contexts/ChatContext', () => ({
  useChat: () => chatMock.current,
}));

vi.mock('./chat/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat/agent')>();
  return { ...actual, fetchAgentModels: fetchAgentModelsMock };
});

vi.mock('./i18n/i18n', () => ({
  useT: () => (key: string) => key,
}));

vi.mock('./config', () => ({
  useConfig: () => configMock.current,
}));

vi.mock('./chat/dispatch', () => ({
  setModelDispatchEntries: vi.fn(),
}));

vi.mock('./chat/reasoningOptions', () => ({
  clampReasoningEffort: (effort: unknown) => effort,
  reasoningControlDisabledForModel: () => false,
  reasoningOptionsForModel: vi.fn(() => ['off'] as const),
}));

vi.mock('./ChatMessageContent', () => ({
  ChatMessageContent: ({ content, markdown, attachments }: { content: string; markdown: boolean;
    attachments?: Array<{ id: string; dataUrl: string; name: string }> }) => (
    <div data-testid="chat-message-content" data-content={content} data-markdown={String(markdown)}>
      {attachments?.map(attachment => <img key={attachment.id} src={attachment.dataUrl} alt={attachment.name} />)}
    </div>
  ),
}));

vi.mock('@hub/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hub/shared')>();
  return {
    ...actual,
    Button: ({ children, onClick, disabled, type }: {
      children: React.ReactNode; onClick?: () => void; disabled?: boolean; type?: 'button' | 'submit' | 'reset';
    }) => (
      <button type={type ?? 'button'} disabled={disabled} onClick={onClick}>{children}</button>
    ),
  };
});


const ELIGIBLE_KEY = 'self-host:qwen3.8-72b';
const ELIGIBLE_ID = 'qwen3.8-72b';

function buildConfig(
  models: Array<{ key: string; modelId: string; endpoints: string[]; reasoningOptions: string[]; supportsImagesByEndpoint: Record<string, boolean> }>,
  dispatch: Record<string, { provider?: string; modelId: string }>,
) {
  return { chat: { models, defaultModel: models[0]?.key ?? '', modelDispatch: dispatch } };
}

function model(key: string, modelId: string) {
  return { key, modelId, endpoints: ['/chat/completions'], reasoningOptions: ['off'], supportsImagesByEndpoint: {} };
}

function baseConfig(): ReturnType<typeof buildConfig> {
  return buildConfig([model(ELIGIBLE_KEY, ELIGIBLE_ID)], { [ELIGIBLE_KEY]: { provider: 'self-host', modelId: ELIGIBLE_ID } });
}

function imageConfig(): ReturnType<typeof buildConfig> {
  return buildConfig(
    [{ ...model(ELIGIBLE_KEY, ELIGIBLE_ID), supportsImagesByEndpoint: { '/chat/completions': true } }],
    { [ELIGIBLE_KEY]: { provider: 'self-host', modelId: ELIGIBLE_ID } },
  );
}

function baseSession(overrides: Partial<CurrentSession> = {}): CurrentSession {
  return {
    id: 's1', model: ELIGIBLE_KEY, system: '', reasoning: 'off', mode: 'custom',
    turns: [], createdAt: 1, ...overrides,
  };
}

function buildChat(overrides: Partial<MockChat> = {}): MockChat {
  return {
    session: baseSession(),
    draft: 'hello',
    displayMode: 'raw',
    reasoningEffort: 'off',
    apiEndpoint: '/chat/completions',
    draftAttachments: [],
    busy: false,
    queue: [],
    error: null,
    agentEligibleEntries: [],
    agentSearching: false,
    agentCompacting: false,
    failure: null,
    setDraft: vi.fn(), setDisplayMode: vi.fn(), setModel: vi.fn(), setSystem: vi.fn(),
    setReasoningEffort: vi.fn(), setApiEndpoint: vi.fn(), setDraftAttachments: vi.fn(), setAvailableModels: vi.fn(),
    setAgentEligibleEntries: vi.fn(), setMode: vi.fn(),
    send: vi.fn(), stop: vi.fn(), retry: vi.fn(), continueInCustom: vi.fn(), newChat: vi.fn(),
    ...overrides,
  };
}

let turnSeq = 0;
const userTurn = (content = 'what is pi?') => ({ id: `u${++turnSeq}`, role: 'user' as const, content });
const assistantTurn = (content = 'answer', sources?: AgentHistorySource[]) => ({
  id: `a${++turnSeq}`, role: 'assistant' as const, content, sources, pending: false,
});

beforeEach(() => {
  vi.mocked(reasoningOptionsForModel).mockClear();
  fetchAgentModelsMock.mockReset();
  fetchAgentModelsMock.mockResolvedValue({ defaultModeEnabled: false, data: [] });
  configMock.current = baseConfig();
  turnSeq = 0;
});
afterEach(() => cleanup());

describe('ChatTab spec 22 conversation modes', () => {
  it('renders archived failed turns in chronological position with images, partial answers and errors', () => {
    const session = baseSession();
    session.turns = [userTurn('successful question'), assistantTurn('successful answer')];
    session.failedAttempts = [{
      id: 'failed-before', afterTurn: 0, createdAt: 1,
      turns: [{ role: 'user', content: 'failed question', attachments: [
        { id: 'image-a', name: 'failure.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' },
      ] }, { role: 'assistant', content: 'partial failed answer' }],
      failure: { code: 'agent_search_failed', message: 'Search failed', retryable: true },
    }];
    chatMock.current = buildChat({ session });
    render(<ChatTab token="tok" />);
    expect(screen.getAllByTestId('chat-message-content').map(node => node.getAttribute('data-content')))
      .toEqual(['failed question', 'partial failed answer', 'successful question', 'successful answer']);
    expect(screen.getByAltText('failure.png').getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(screen.getByText('Search failed')).toBeTruthy();
  });

  it('omits empty assistant records and the placeholder from a failure-only transcript', () => {
    // Real-browser QA: after Load a failure-only session showed the "Send a
    // message to start the conversation" placeholder plus an empty ASSISTANT
    // bubble, which read as a broken/blank reply.
    const session = baseSession();
    session.failedAttempts = [{
      id: 'failed-empty', afterTurn: 0, createdAt: 1,
      turns: [{ role: 'user', content: 'attach this image' }, { role: 'assistant', content: '' }],
      failure: { code: 'agent_runtime_unavailable', message: 'Failed to fetch', retryable: true },
    }];
    chatMock.current = buildChat({ session, error: 'Failed to fetch' });
    render(<ChatTab token="tok" />);
    expect(screen.queryByText('chat.empty')).toBeNull();
    expect(screen.getAllByTestId('chat-message-content').map(node => node.getAttribute('data-content')))
      .toEqual(['attach this image']);
    expect(screen.getByText('Failed to fetch')).toBeTruthy();
  });

  it('keeps identical historical failure messages visible while the latest error is in the footer', () => {
    const session = baseSession();
    session.turns = [];
    session.failedAttempts = ['first', 'second'].map(id => ({
      id, afterTurn: 0, createdAt: 1,
      turns: [{ role: 'user', content: `Question ${id}` }],
      failure: { code: 'agent_runtime_unavailable', message: 'Upstream failed', retryable: true },
    }));
    chatMock.current = buildChat({ session, error: 'Upstream failed' });
    render(<ChatTab token="tok" />);
    expect(screen.getAllByText('Upstream failed')).toHaveLength(2);
  });

  it('builds eligible Default-mode entries from /api/agent/models plus the catalog', async () => {
    fetchAgentModelsMock.mockResolvedValue({
      defaultModeEnabled: true,
      data: [{ provider: 'self-host', id: ELIGIBLE_ID, web_search: true }],
    });
    chatMock.current = buildChat();
    render(<ChatTab token="tok" />);
    await waitFor(() => {
      expect(chatMock.current.setAgentEligibleEntries).toHaveBeenCalledWith([
        { key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID, provider: 'self-host' },
      ], true);
    });
  });

  it('shows the agent-mode info tooltip on the mode control in both modes', () => {
    // The default-prompt and SearXNG notes moved from inline spans into the
    // ? tooltip on the mode switch, so the tooltip is present regardless of
    // the selected mode (it explains the Default mode the switch selects).
    chatMock.current = buildChat({
      session: baseSession({ mode: 'default' }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    expect(screen.getByRole('button', { name: 'usage.cardHelp' })).toBeTruthy();
    expect(screen.getByText('chat.mode.infoTooltip')).toBeTruthy();
    cleanup();
    chatMock.current = buildChat({ session: baseSession({ mode: 'custom' }), agentEligibleEntries: [] });
    render(<ChatTab token="tok" />);
    expect(screen.getByText('chat.mode.infoTooltip')).toBeTruthy();
  });

  it('keeps the system prompt visible and editable with web search on', () => {
    chatMock.current = buildChat({
      session: baseSession({ mode: 'default' }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    const agentSwitch = screen.getByRole('switch', { name: 'chat.mode.label' }) as HTMLInputElement;
    expect(agentSwitch.checked).toBe(true);
    expect(agentSwitch.disabled).toBe(false);
    expect(screen.queryByText('chat.mode.defaultPromptNote')).toBeNull();
    const system = screen.getByLabelText('chat.field.system') as HTMLInputElement;
    expect(system.disabled).toBe(false);
    expect(system.closest('.MuiInputBase-root')?.classList.contains(chatStyles.optInput)).toBe(true);
    expect(system.value).toBe('');
    expect(system.placeholder).toBe('');
    fireEvent.change(system, { target: { value: 'Be concise.' } });
    expect(chatMock.current.setSystem).toHaveBeenCalledWith('Be concise.');
  });

  it.each(['default', 'custom'] as const)('leaves an empty system prompt blank in %s mode', (mode) => {
    chatMock.current = buildChat({
      session: baseSession({ mode }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    const system = screen.getByLabelText('chat.field.system') as HTMLInputElement;
    expect(system.value).toBe('');
    expect(system.placeholder).toBe('');
  });

  it.each([
    ['default', '/responses'],
    ['custom', '/responses'],
  ] as const)('keeps the selected API for reasoning in %s mode', (mode, endpoint) => {
    configMock.current.chat.models[0].endpoints = ['/chat/completions', '/responses'];
    chatMock.current = buildChat({
      session: baseSession({ mode }),
      apiEndpoint: '/responses',
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tk" />);
    expect(reasoningOptionsForModel).toHaveBeenLastCalledWith(
      configMock.current.chat.models, ELIGIBLE_KEY, endpoint,
    );
  });
  it('keeps the agent mode switch off and disabled for an ineligible model', () => {
    chatMock.current = buildChat({ session: baseSession({ mode: 'custom' }), agentEligibleEntries: [] });
    render(<ChatTab token="tok" />);
    const agentSwitch = screen.getByRole('switch', { name: 'chat.mode.label' }) as HTMLInputElement;
    expect(agentSwitch.checked).toBe(false);
    expect(agentSwitch.disabled).toBe(true);
  });

  it('toggles agent mode on through the switch for an eligible model', () => {
    chatMock.current = buildChat({
      session: baseSession({ mode: 'custom' }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    const agentSwitch = screen.getByRole('switch', { name: 'chat.mode.label' }) as HTMLInputElement;
    expect(agentSwitch.disabled).toBe(false);
    fireEvent.click(agentSwitch);
    expect(chatMock.current.setMode).toHaveBeenCalledWith('default');
  });

  it('seats the agent mode switch in the 34px control slot so its caption aligns with the other fields', () => {
    chatMock.current = buildChat({
      session: baseSession({ mode: 'custom' }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    const agentSwitch = screen.getByRole('switch', { name: 'chat.mode.label' });
    const slot = agentSwitch.closest('.chat-opt-switch');
    expect(slot).not.toBeNull();
    expect(slot?.parentElement?.className).toBe('chat-opt');
    expect(slot?.querySelectorAll('[data-knob-switch]')).toHaveLength(1);
  });

  it('keeps the provider/model, reasoning, and system prompt editable after the first turn, with the agent mode switch free', () => {
    chatMock.current = buildChat({
      session: baseSession({ turns: [userTurn(), assistantTurn()] }),
      agentEligibleEntries: [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }],
    });
    render(<ChatTab token="tok" />);
    expect(screen.getByLabelText('chat.field.providerModel').getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.getByLabelText('chat.field.reasoning').getAttribute('aria-disabled')).not.toBe('true');
    const agentSwitch = screen.getByRole('switch', { name: 'chat.mode.label' }) as HTMLInputElement;
    expect(agentSwitch.checked).toBe(false);
    expect(agentSwitch.disabled).toBe(false);
    expect((screen.getByLabelText('chat.field.system') as HTMLInputElement).disabled).toBe(false);
  });

  it('shows searching and compacting status on the in-flight assistant role row', () => {
    const turns = [userTurn(), { id: 'a-live', role: 'assistant' as const, content: '', pending: true }];
    chatMock.current = buildChat({
      session: baseSession({ turns }),
      busy: true,
      agentSearching: true,
      agentCompacting: true,
    });
    render(<ChatTab token="tok" />);
    expect(screen.getByText('chat.agent.searching')).toBeTruthy();
    expect(screen.getByText('chat.agent.compacting')).toBeTruthy();
    // The status lives on the assistant role row, not in a standalone box.
    expect(screen.getByText('chat.agent.searching').closest('.chat-role')).not.toBeNull();
  });

  it('shows the thinking status on the in-flight assistant role row before any search starts', () => {
    const turns = [userTurn(), { id: 'a-live', role: 'assistant' as const, content: '', pending: true }];
    chatMock.current = buildChat({ session: baseSession({ turns }), busy: true });
    render(<ChatTab token="tok" />);
    expect(screen.getByText('chat.agent.thinking')).toBeTruthy();
    expect(screen.getByText('chat.agent.thinking').closest('.chat-role')).not.toBeNull();
  });

  it('shows turn metrics as inline text in the role row (no popout)', () => {
    const turns = [
      userTurn(),
      {
        ...assistantTurn('answer'),
        metadata: { ttftMs: 19320, durationMs: 84000, outputTokens: 937, outputChars: 0, decodeTokensPerSecond: 93.5, decodeCharsPerSecond: null },
      },
    ];
    chatMock.current = buildChat({ session: baseSession({ turns }) });
    render(<ChatTab token="tok" />);
    expect(screen.queryByRole('button', { name: 'chat.turn.metrics' })).toBeNull();
    expect(screen.getByText('chat.turn.firstToken \u00b7 chat.turn.decodeTps')).toBeTruthy();
  });

  it('does not make unsafe source URLs clickable', () => {
    const sources: AgentHistorySource[] = [
      { id: 'ok', title: 'Ok', url: 'https://example.com/ok' },
      { id: 'cred', title: 'Cred', url: 'https://user:pass@example.com/private' },
      { id: 'loopback', title: 'Loopback', url: 'http://127.0.0.1/x' },
    ];
    chatMock.current = buildChat({
      session: baseSession({ mode: 'default', turns: [userTurn(), assistantTurn('answer', sources)] }),
    });
    render(<ChatTab token="tok" />);
    expect(screen.getByRole('link', { name: 'Ok' }).getAttribute('href')).toBe('https://example.com/ok');
    expect(screen.queryByRole('link', { name: 'Cred' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Loopback' })).toBeNull();
    expect(screen.getByText('Cred')).toBeTruthy();
    expect(screen.getByText('Loopback')).toBeTruthy();
  });

  it('renders the tool sources as an always-visible block above the assistant message', () => {
    const sources: AgentHistorySource[] = [
      { id: 'a', title: 'Alpha', url: 'https://example.com/a' },
      { id: 'b', title: 'Beta', url: 'https://example.com/b' },
    ];
    chatMock.current = buildChat({
      session: baseSession({ mode: 'default', turns: [userTurn(), assistantTurn('answer', sources)] }),
    });
    render(<ChatTab token="tok" />);
    expect(screen.queryByRole('button', { name: 'chat.sources.chip' })).toBeNull();
    const label = screen.getByText('chat.sources.label');
    const block = label.closest('.chat-sources-block');
    expect(block).not.toBeNull();
    const bubble = block!.closest('.chat-bubble');
    expect(bubble).not.toBeNull();
    const children = Array.from(bubble!.children);
    const content = bubble!.querySelector('.chat-content');
    expect(children.indexOf(content!)).toBeGreaterThan(children.indexOf(block!));
    const linkA = screen.getByRole('link', { name: 'Alpha' });
    expect(linkA.getAttribute('href')).toBe('https://example.com/a');
    expect(linkA.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('link', { name: 'Beta' })).toBeTruthy();
  });

  it('renders the compacted-context marker at the covered boundary and reveals the summary', () => {
    const checkpoint: AgentContextCheckpoint = { version: 1, summary: '# earlier context', covered_history_messages: 2 };
    chatMock.current = buildChat({
      session: baseSession({
        mode: 'default', checkpoint,
        turns: [userTurn('q1'), assistantTurn('a1'), userTurn('q2'), assistantTurn('a2')],
      }),
    });
    render(<ChatTab token="tok" />);
    const toggle = screen.getByRole('button', { name: 'chat.compact.marker' });
    expect(
      screen.getAllByTestId('chat-message-content').some((el) => el.getAttribute('data-content') === '# earlier context'),
    ).toBe(false);
    fireEvent.click(toggle);
    expect(
      screen.getAllByTestId('chat-message-content').some((el) => el.getAttribute('data-content') === '# earlier context'),
    ).toBe(true);
  });

  it('offers Retry and Continue in Custom on a retryable Pi failure', () => {
    chatMock.current = buildChat({ failure: { code: 'agent_runtime_unavailable', retryable: true, message: 'upstream down' } });
    render(<ChatTab token="tok" />);
    expect(screen.getByText('upstream down')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.failure.retry' }));
    expect(chatMock.current.retry).toHaveBeenCalledWith('tok');
    fireEvent.click(screen.getByRole('button', { name: 'chat.failure.continueCustom' }));
    expect(chatMock.current.continueInCustom).toHaveBeenCalled();
  });

  it('hides Retry for a non-retryable failure but keeps Continue in Custom', () => {
    chatMock.current = buildChat({ failure: { code: 'agent_model_not_supported', retryable: false, message: 'nope' } });
    render(<ChatTab token="tok" />);
    expect(screen.queryByRole('button', { name: 'chat.failure.retry' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.failure.continueCustom' })).toBeTruthy();
  });
  it.each(['default', 'custom'] as const)('shows image attach in %s mode when supported', (mode) => {
    configMock.current = imageConfig();
    chatMock.current = buildChat({ session: baseSession({ mode }) });
    render(<ChatTab token="tok" />);
    expect(screen.getByRole('button', { name: 'chat.image.attach' })).toBeTruthy();
  });

  it('uses Responses image support with web search enabled', () => {
    const responsesOnlyConfig = buildConfig(
      [{ key: ELIGIBLE_KEY, modelId: ELIGIBLE_ID, endpoints: ['/chat/completions', '/responses'], reasoningOptions: ['off'], supportsImagesByEndpoint: { '/responses': true } }],
      { [ELIGIBLE_KEY]: { provider: 'self-host', modelId: ELIGIBLE_ID } },
    );
    configMock.current = responsesOnlyConfig;
    chatMock.current = buildChat({
      session: baseSession({ mode: 'default' }),
      apiEndpoint: '/responses',
    });
    render(<ChatTab token="tok" />);
    expect(screen.queryByRole('button', { name: 'chat.image.attach' })).not.toBeNull();
  });

  it('keeps Default mode when the user chooses an image and opens the picker', () => {
    configMock.current = imageConfig();
    chatMock.current = buildChat({ session: baseSession({ mode: 'default' }) });
    render(<ChatTab token="tok" />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'chat.image.attach' }));

    expect(chatMock.current.setMode).not.toHaveBeenCalled();
    expect(clickSpy).toHaveBeenCalled();
  });

  it('only accepts supported Agent image types and rejects unsupported files before reading them', async () => {
    configMock.current = imageConfig();
    chatMock.current = buildChat({ session: baseSession({ mode: 'default' }) });
    render(<ChatTab token="tok" />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('image/png,image/jpeg,image/webp');
    fireEvent.change(input, {
      target: { files: [new File(['gif'], 'animated.gif', { type: 'image/gif' })] },
    });

    await waitFor(() => expect(screen.getByText('chat.image.unsupported')).toBeTruthy());
    expect(chatMock.current.setDraftAttachments).not.toHaveBeenCalled();
  });

  it('rejects an image selection that would exceed the Agent request image count', async () => {
    configMock.current = imageConfig();
    chatMock.current = buildChat({ session: baseSession({ mode: 'default' }) });
    render(<ChatTab token="tok" />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const files = Array.from({ length: 21 }, (_, index) => (
      new File(['x'], `${index}.png`, { type: 'image/png' })
    ));
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(screen.getByText('chat.image.tooMany')).toBeTruthy());
    expect(chatMock.current.setDraftAttachments).not.toHaveBeenCalled();
  });

  it('rejects an image selection that would exceed the Agent request image byte budget', async () => {
    configMock.current = imageConfig();
    chatMock.current = buildChat({ session: baseSession({ mode: 'default' }) });
    render(<ChatTab token="tok" />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const files = [
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
      new File(['c'], 'c.png', { type: 'image/png' }),
      new File(['d'], 'd.png', { type: 'image/png' }),
    ];
    for (const file of files) {
      Object.defineProperty(file, 'size', { value: 8 * 1024 * 1024 });
    }
    fireEvent.change(input, { target: { files } });

    await waitFor(() => expect(screen.getByText('chat.image.totalTooLarge')).toBeTruthy());
    expect(chatMock.current.setDraftAttachments).not.toHaveBeenCalled();
  });

  it('does not count images before the Agent checkpoint against the request quota', async () => {
    configMock.current = imageConfig();
    const compactedImages = Array.from({ length: 20 }, (_, index) => ({
      id: `old-${index}`,
      name: `${index}.png`,
      mediaType: 'image/png',
      dataUrl: 'data:image/png;base64,AAAA',
    }));
    chatMock.current = buildChat({
      session: baseSession({
        mode: 'default',
        checkpoint: { version: 1, summary: 'earlier context', covered_history_messages: 2 },
        turns: [
          { id: 'old-user', role: 'user', content: 'old images', attachments: compactedImages },
          { id: 'old-assistant', role: 'assistant', content: 'old answer', pending: false },
        ],
      }),
    });
    render(<ChatTab token="tok" />);

    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(['new'], 'new.png', { type: 'image/png' })] },
    });

    await waitFor(() => expect(chatMock.current.setDraftAttachments).toHaveBeenCalled());
    expect(chatMock.current.setDraftAttachments.mock.calls[0][0]).toMatchObject([
      { name: 'new.png', mediaType: 'image/png' },
    ]);
    expect(screen.queryByText('chat.image.tooMany')).toBeNull();
  });

});

describe('ChatTab controls + placement-aware help tooltips', () => {
  it('positions the help tooltip when the ? chip is hovered', () => {
    // Custom mode renders the system-caption FieldHelp "?" — the only
    // remaining role-row/help tooltip trigger after spec 48 removed the
    // sources and metrics popouts.
    chatMock.current = buildChat({
      session: baseSession({ mode: 'custom', turns: [userTurn(), assistantTurn('answer')] }),
    });
    render(<ChatTab token="tok" />);
    const chip = screen.getByRole('button', { name: 'usage.cardHelp' });
    const tooltip = chip.nextElementSibling as HTMLElement;
    expect(tooltip.className).toContain('usage-card-help-tooltip');
    fireEvent.mouseEnter(chip.closest('.usage-card-help-wrap') as HTMLElement);
    // jsdom geometry is all zeros: chip at (0,0) inside the viewport clip ->
    // the tooltip must be placed below the chip, flush left.
    expect(tooltip.style.top).toBe('9px');
    expect(tooltip.style.left).toBe('0px');
    expect(tooltip.style.right).toBe('auto');
  });
});
