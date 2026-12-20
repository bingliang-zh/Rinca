// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import { ChatTab } from './ChatTab';
import {
  AgentChatError,
} from './chat/agentTypes';
import { sendAgentChat, type AgentChatOptions, type AgentTurnResult } from './chat/agentRequest';
import type { AgentModelsEntry } from './chat/agent';
import { sendChat } from './chat/dispatch';
import type { ChatMessage, ChatResponseMetadata } from './chat/types';
import { ChatProvider, useChat } from './contexts/ChatContext';
import { LangProvider } from './i18n/i18n';

interface PendingSend {
  resolve: (metadata: ChatResponseMetadata) => void;
  reject: (error: unknown) => void;
}
interface PendingAgentSend {
  opts: AgentChatOptions;
  resolve: (result: AgentTurnResult) => void;
  reject: (error: unknown) => void;
}
interface ProbeState {
  model: string;
  mode: string;
  busy: boolean;
  queue: string[];
  eligible: string[];
  draft: string;
  turns: Array<{ role: string; content: string }>;
}

// Agent model-discovery rows plus every in-flight send, in call order.
const state = vi.hoisted(() => ({
  agentRows: [] as AgentModelsEntry[],
  pendingSends: [] as PendingSend[],
  pendingAgentSends: [] as PendingAgentSend[],
}));

const mockConfig = vi.hoisted(() => ({
  chat: {
    models: [{
      key: 'self-host:fixture',
      modelId: 'fixture',
      provider: 'self-host',
      endpoints: ['/chat/completions'],
      reasoningOptions: [],
      supportsImagesByEndpoint: { '/chat/completions': true },
      label: 'Self-Host / fixture',
    }],
    defaultModel: 'self-host:fixture',
    modelEndpoints: {},
    modelDispatch: {
      'self-host:fixture': {
        provider: 'self-host',
        modelId: 'fixture',
        endpoints: ['/chat/completions'],
        reasoningOptions: [],
      },
    },
    modelLabels: {},
  },
  image: { models: [], defaultModel: '' },
}));

vi.mock('@hub/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@hub/shared')>();
  return { ...actual, Button: 'button' };
});

vi.mock('./config', () => ({
  useConfig: () => mockConfig,
}));

// Simulated native stream: emits one delta immediately, then stays in
// flight until the test resolves or rejects the corresponding pending
// entry. The mock does not observe the abort signal, so an aborted
// stream is rejected explicitly with the DOMException a real fetch
// produces for an aborted request.
vi.mock('./chat/dispatch', () => ({
  sendChat: vi.fn((_token: string, _messages: ChatMessage[], _opts: unknown, onDelta: (text: string) => void) =>
    new Promise<ChatResponseMetadata>((resolve, reject) => {
      onDelta('one');
      state.pendingSends.push({ resolve, reject });
    })),
  setModelDispatchEntries: vi.fn(),
}));

vi.mock('./chat/agentRequest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat/agentRequest')>();
  return {
    ...actual,
    // One delta, then in flight until the test settles the turn.
    sendAgentChat: vi.fn((_token: string, opts: AgentChatOptions, handlers: { onDelta?: (text: string) => void }) =>
      new Promise<AgentTurnResult>((resolve, reject) => {
        handlers.onDelta?.('pi');
        state.pendingAgentSends.push({ opts, resolve, reject });
      })),
  };
});

vi.mock('./chat/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat/agent')>();
  return {
    ...actual,
    fetchAgentModels: vi.fn(async () => ({
      defaultModeEnabled: state.agentRows.length > 0,
      data: state.agentRows,
    })),
  };
});

const FIXTURE_KEY = 'self-host:fixture';
const METADATA: ChatResponseMetadata = {
  ttftMs: 5,
  durationMs: 10,
  outputTokens: 1,
  outputChars: 3,
  decodeTokensPerSecond: 1,
  decodeCharsPerSecond: 1,
};
const AGENT_RESULT: AgentTurnResult = { metadata: METADATA, sources: [] };
const abortError = () => new DOMException('Aborted', 'AbortError');

function Probe() {
  const c = useChat();
  const value: ProbeState = {
    model: c.session.model,
    mode: c.session.mode,
    busy: c.busy,
    queue: c.queue.map((m) => m.text),
    eligible: c.agentEligibleEntries.map((e) => e.key),
    draft: c.draft,
    turns: c.session.turns.map((t) => ({ role: t.role, content: t.content })),
  };
  return <pre data-testid="probe" hidden>{JSON.stringify(value)}</pre>;
}

function renderFixture(agentRows: AgentModelsEntry[] = []) {
  state.agentRows = agentRows;
  return render(
    <LangProvider>
      <ChatProvider>
        <Probe />
        <ChatTab token="mock-token" />
      </ChatProvider>
    </LangProvider>,
  );
}

function probe(view: RenderResult): ProbeState {
  return JSON.parse(view.getByTestId('probe').textContent ?? '{}') as ProbeState;
}

async function renderReadyFixture(agentRows: AgentModelsEntry[] = []): Promise<RenderResult> {
  const view = renderFixture(agentRows);
  // The fixture model lands in the session via setAvailableModels once
  // ChatTab mounts.
  await waitFor(() => expect(probe(view).model).toBe(FIXTURE_KEY));
  return view;
}

async function renderReadyAgentFixture(): Promise<RenderResult> {
  const view = renderFixture([{ provider: 'self-host', id: 'fixture', web_search: true }]);
  // Wait for the FULL discovery settle, not just eligibility: the
  // model/eligibility state update commits first, and the Context's
  // discovery effect that flips a fresh conversation into Default mode runs
  // AFTER that commit. Resolving on eligibility alone raced the mode flip
  // (flaky: bare mode assertion right after the fixture fired with 'custom').
  await waitFor(() => {
    expect(probe(view).model).toBe(FIXTURE_KEY);
    expect(probe(view).eligible).toContain(FIXTURE_KEY);
    expect(probe(view).mode).toBe('default');
  });
  return view;
}

function composer(view: RenderResult): HTMLTextAreaElement {
  return view.getByPlaceholderText(/Message/) as HTMLTextAreaElement;
}

function typeComposer(view: RenderResult, text: string): void {
  fireEvent.change(composer(view), { target: { value: text } });
}

function pressEnter(view: RenderResult): void {
  fireEvent.keyDown(composer(view), { key: 'Enter' });
}

function wireCalls(): ChatMessage[][] {
  return vi.mocked(sendChat).mock.calls.map((call) => call[1]);
}

function agentCalls(): AgentChatOptions[] {
  return vi.mocked(sendAgentChat).mock.calls.map((call) => call[1]);
}

describe('Chat queued sending while awaiting a response', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ai-proxy-hub.app.lang', 'en');
    HTMLElement.prototype.scrollTo = vi.fn();
    state.agentRows = [];
    state.pendingSends.length = 0;
    state.pendingAgentSends.length = 0;
    vi.mocked(sendChat).mockClear();
    vi.mocked(sendAgentChat).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps the composer enabled while waiting and queues Enter submits', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    expect(view.getByRole('button', { name: 'Stop' })).toBeTruthy();

    const textarea = composer(view);
    expect(textarea.disabled).toBe(false);
    typeComposer(view, 'second');
    pressEnter(view);
    typeComposer(view, 'third');
    pressEnter(view);

    // Queued, not sent: the wire request count stays at one.
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);
    expect(probe(view).queue).toEqual(['second', 'third']);
    expect(view.getByText('2 queued')).toBeTruthy();
    expect(composer(view).disabled).toBe(false);
    // The draft is cleared exactly like a normal send.
    expect(composer(view).value).toBe('');
  });

  it('flushes the queue as one batch request when the awaited response completes', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'second');
    pressEnter(view);
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);

    state.pendingSends[0].resolve(METADATA);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(2));

    // Full transcript so far + queued turn, in one request.
    expect(wireCalls()[1]).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'second' },
    ]);
    // The queue chip goes away once flushed.
    await waitFor(() => expect(probe(view).queue).toEqual([]));
    expect(view.queryByText('1 queued')).toBeNull();
  });

  it('shows queued messages as separate bubbles but merges them on the wire', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'q1');
    pressEnter(view);
    typeComposer(view, 'q2');
    pressEnter(view);
    expect(view.getByText('2 queued')).toBeTruthy();

    state.pendingSends[0].resolve(METADATA);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(2));

    // Each queued message keeps its own user bubble...
    expect(view.container.querySelectorAll('.chat-user')).toHaveLength(3);
    // ...but consecutive user turns arrive upstream as one merged message.
    expect(wireCalls()[1]).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'q1\nq2' },
    ]);
  });

  it('does not queue an empty submit while waiting', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));

    typeComposer(view, '');
    pressEnter(view);
    expect(probe(view).queue).toEqual([]);
    expect(view.queryByText(/queued/)).toBeNull();

    state.pendingSends[0].resolve(METADATA);
    await waitFor(() => expect(probe(view).busy).toBe(false));
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);
    expect(view.queryByText('Stop')).toBeNull();
    expect(view.container.querySelector('.error-box')).toBeNull();
  });

  it('settles silently when Stop is pressed with an empty queue', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));

    fireEvent.click(view.getByRole('button', { name: 'Stop' }));
    state.pendingSends[0].reject(abortError());

    await waitFor(() => expect(probe(view).busy).toBe(false));
    expect(view.queryByText('Stop')).toBeNull();
    expect(view.container.querySelector('.error-box')).toBeNull();
    // The choice prompt only exists for a non-empty queue.
    expect(view.queryByText(/Send them now or discard/)).toBeNull();
    // Partial content is kept, and no second request goes out.
    expect(probe(view).turns.map((t) => t.content)).toEqual(['first', 'one']);
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);
  });

  it('prompts on Stop with queued messages, and send now flushes on the partial transcript', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'queued');
    pressEnter(view);
    expect(view.getByText('1 queued')).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: 'Stop' }));
    // The choice prompt opens; nothing flushes or drops until the choice.
    expect(view.getByText(/Send them now or discard/)).toBeTruthy();
    state.pendingSends[0].reject(abortError());

    // The round has settled: the stop button is gone, but the queue still
    // waits behind the prompt — no automatic flush.
    await waitFor(() => expect(view.queryByRole('button', { name: 'Stop' })).toBeNull());
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);
    expect(probe(view).queue).toEqual(['queued']);
    expect(view.getByText(/Send them now or discard/)).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: 'Send queued' }));
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(2));
    // The partial assistant content from the stopped round is kept in the
    // base that the flush round is built on.
    expect(wireCalls()[1]).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'queued' },
    ]);
    await waitFor(() => expect(probe(view).queue).toEqual([]));
    expect(view.queryByText('1 queued')).toBeNull();
    expect(view.queryByText(/Send them now or discard/)).toBeNull();
    expect(view.container.querySelector('.error-box')).toBeNull();
  });

  it('discards the pending queue when the Stop prompt is chosen that way', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'queued');
    pressEnter(view);
    expect(view.getByText('1 queued')).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: 'Stop' }));
    expect(view.getByText(/Send them now or discard/)).toBeTruthy();
    state.pendingSends[0].reject(abortError());
    await waitFor(() => expect(view.queryByRole('button', { name: 'Stop' })).toBeNull());

    fireEvent.click(view.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(probe(view).queue).toEqual([]));
    expect(view.queryByText('1 queued')).toBeNull();
    expect(view.queryByText(/Send them now or discard/)).toBeNull();
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);

    // The queue is gone; a new submit goes out on its own.
    typeComposer(view, 'again');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(2));
    expect(wireCalls()[1]).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('clears the pending queue when starting a new chat', async () => {
    const view = await renderReadyFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'queued');
    pressEnter(view);
    expect(view.getByText('1 queued')).toBeTruthy();

    fireEvent.click(view.getByRole('button', { name: 'New' }));
    // Simulate the aborted in-flight request settling after the reset.
    state.pendingSends[0].reject(abortError());

    await waitFor(() => expect(probe(view).busy).toBe(false));
    expect(probe(view).turns).toEqual([]);
    expect(probe(view).queue).toEqual([]);
    expect(view.queryByText('1 queued')).toBeNull();
    expect(vi.mocked(sendChat)).toHaveBeenCalledTimes(1);
  });

  it('queues and flushes in Default (agent) mode as one agent turn', async () => {
    const view = await renderReadyAgentFixture();
    expect(probe(view).mode).toBe('default');
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(sendChat)).not.toHaveBeenCalled();

    typeComposer(view, 'second');
    pressEnter(view);
    typeComposer(view, 'third');
    pressEnter(view);
    expect(probe(view).queue).toEqual(['second', 'third']);
    expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(1);

    state.pendingAgentSends[0].resolve(AGENT_RESULT);
    await waitFor(() => expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(2));

    // The batch is one agent turn: texts joined into a single input.
    const flushed = agentCalls()[1];
    expect(flushed.input).toBe('second\nthird');
    expect(flushed.history).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'pi' },
    ]);
    // Visible transcript keeps each queued message as its own bubble.
    expect(view.container.querySelectorAll('.chat-user')).toHaveLength(3);
    await waitFor(() => expect(probe(view).queue).toEqual([]));
  });

  it('rolls back an aborted Default round and asks to send or discard the queue', async () => {
    const view = await renderReadyAgentFixture();
    typeComposer(view, 'first');
    pressEnter(view);
    await waitFor(() => expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(1));
    typeComposer(view, 'queued');
    pressEnter(view);
    typeComposer(view, 'new live draft');

    fireEvent.click(view.getByRole('button', { name: 'Stop' }));
    expect(view.getByText(/Send them now or discard/)).toBeTruthy();
    state.pendingAgentSends[0].reject(new AgentChatError('aborted', false, 'aborted'));

    // Settled: the round is gone, the queue waits behind the prompt
    // (no automatic flush), and the live draft is not replaced by the
    // cancelled message.
    await waitFor(() => expect(view.queryByRole('button', { name: 'Stop' })).toBeNull());
    expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(1);
    expect(composer(view).value).toBe('new live draft');

    fireEvent.click(view.getByRole('button', { name: 'Send queued' }));
    await waitFor(() => expect(vi.mocked(sendAgentChat)).toHaveBeenCalledTimes(2));

    // The aborted round was rolled back, so the flush starts a brand-new
    // turn over an empty history...
    const flushed = agentCalls()[1];
    expect(flushed.input).toBe('queued');
    expect(flushed.history).toEqual([]);
    // ...and the flush leaves the newer live draft untouched.
    expect(composer(view).value).toBe('new live draft');
    await waitFor(() => expect(probe(view).queue).toEqual([]));
    expect(view.queryByText(/Send them now or discard/)).toBeNull();
    expect(view.container.querySelector('.error-box')).toBeNull();
  });
});
