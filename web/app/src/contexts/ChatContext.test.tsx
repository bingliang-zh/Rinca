// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { ChatProvider, useChat } from './ChatContext';
import type { CurrentSession } from '../chatSession';
import {
  AgentChatError,
  type AgentContextCheckpoint,
  type AgentHistorySource,
} from '../chat/agentTypes';
import { sendAgentChat, type AgentChatOptions } from '../chat/agentRequest';
vi.mock('../chat/agentRequest', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../chat/agentRequest')>();
  return { ...actual, sendAgentChat: vi.fn() };
});
import { sendChat } from '../chat/dispatch';
import type { ChatResponseMetadata } from '../chat/types';
import { playReplySound } from '../replySound';
vi.mock('../replySound', () => ({ playReplySound: vi.fn() }));

vi.mock('../chat/dispatch', () => ({ sendChat: vi.fn() }));

const sendAgentChatMock = vi.mocked(sendAgentChat);
const sendChatMock = vi.mocked(sendChat);

const HISTORY_KEY = 'ai-proxy-hub.chat.history.trusted-lan';
const MODEL_KEY = 'ai-proxy-hub.chat.model';
const SYSTEM_KEY = 'ai-proxy-hub.chat.system';

const ELIGIBLE_KEY = 'self-host:qwen3.8-8b-instruct';
const ELIGIBLE_ID = 'Qwen3.8-8B-Instruct';
const ELIGIBLE2_KEY = 'self-host:deepseek-v4-flash-0731';
const ELIGIBLE2_ID = 'DeepSeek-V4-Flash-0731';
const ELIGIBLE_ENTRIES = [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }];
const BOTH_ENTRIES = [{ key: ELIGIBLE_KEY, catalogId: ELIGIBLE_ID }, { key: ELIGIBLE2_KEY, catalogId: ELIGIBLE2_ID }];
const NOT_ELIGIBLE_ENTRIES = [{ key: 'self-host:other', catalogId: 'Other' }];
const INELIGIBLE_KEY = 'provider:native-model';

const SOURCES: AgentHistorySource[] = [
  { id: 'r1', title: 'Pi docs', url: 'https://pi.dev/docs' },
  { id: 'r2', title: 'Example', url: 'https://example.com/a' },
];

const CHECKPOINT: AgentContextCheckpoint = {
  version: 1,
  summary: 'earlier context',
  covered_history_messages: 2,
};

function metadata(): ChatResponseMetadata {
  return {
    ttftMs: 10,
    durationMs: 100,
    outputTokens: 20,
    outputChars: 40,
    decodeTokensPerSecond: 200,
    decodeCharsPerSecond: 400,
  };
}

function seedModel(key: string) {
  localStorage.setItem(MODEL_KEY, key);
}

function seedSystem(prompt: string) {
  localStorage.setItem(SYSTEM_KEY, prompt);
}

function seedHistory(entries: unknown[]) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(entries));
}

function mockDefaultSuccess(checkpoint?: AgentContextCheckpoint, sources: AgentHistorySource[] = SOURCES) {
  sendAgentChatMock.mockImplementation((_token, _opts, handlers) => {
    handlers?.onDelta?.('answer text');
    handlers?.onSearchStarted?.({ query_count: 1 });
    handlers?.onSearchCompleted?.({ result_count: 2, sources });
    return Promise.resolve({ metadata: metadata(), checkpoint, sources });
  });
}

function Harness({ token = 'tk' }: { token?: string }) {
  const c = useChat();
  return (
    <div>
      <pre data-testid="session">{JSON.stringify(c.session)}</pre>
      <code data-testid="failure">{c.failure ? `${c.failure.code}:${c.failure.retryable}` : ''}</code>
      <span data-testid="draft">{c.draft}</span>
      <pre data-testid="draft-attachments">{JSON.stringify(c.draftAttachments)}</pre>
      <span data-testid="busy">{String(c.busy)}</span>
      <span data-testid="reply-pulse">{c.replyPulse?.id}</span>
      <span data-testid="queue">{JSON.stringify(c.queue.map((q) => q.text))}</span>
      <span data-testid="error">{c.error ?? ''}</span>
      <span data-testid="history">{JSON.stringify(c.history.map((h) => h.id))}</span>
      <button onClick={() => c.setDraft('hello pi')} data-testid="set-draft" />
      <button onClick={() => c.setDraft('queued msg')} data-testid="set-draft-queued" />
      <button onClick={() => c.setDraft('third msg')} data-testid="set-draft-third" />
      <button onClick={() => c.setDraft('second queued msg')} data-testid="set-draft-queued-2" />
      <button onClick={() => c.setAgentEligibleEntries(ELIGIBLE_ENTRIES, true)} data-testid="set-eligible" />
      <button onClick={() => c.setAgentEligibleEntries(ELIGIBLE_ENTRIES, false)} data-testid="set-eligible-custom-default" />
      <button onClick={() => c.setAgentEligibleEntries(NOT_ELIGIBLE_ENTRIES, false)} data-testid="set-not-eligible" />
      <button onClick={() => c.setMode('default')} data-testid="set-mode-default" />
      <button onClick={() => c.setMode('custom')} data-testid="set-mode-custom" />
      <button onClick={() => c.setSystem('CUSTOM PROMPT')} data-testid="set-system" />
      <button onClick={() => c.setDraftAttachments([{ id: 'img1', name: 'a.png', mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }])} data-testid="set-image" />
      <button onClick={() => c.setDraftAttachments([{ id: 'img2', name: 'b.webp', mediaType: 'image/webp', dataUrl: 'data:image/webp;base64,BBBB' }])} data-testid="set-image-2" />
      <button onClick={() => c.setModel(INELIGIBLE_KEY)} data-testid="set-model-ineligible" />
      <button onClick={() => c.setModel(ELIGIBLE_KEY)} data-testid="set-model-eligible" />
      <button onClick={() => c.setModel(ELIGIBLE2_KEY)} data-testid="set-model-eligible2" />
      <button onClick={() => c.setAgentEligibleEntries(BOTH_ENTRIES, true)} data-testid="set-eligible-both" />
      <button onClick={() => c.setReasoningEffort('high')} data-testid="set-reasoning-high" />
      <button onClick={() => c.setSystem('EDITED PROMPT')} data-testid="set-system-edited" />
      <button onClick={() => c.send(token)} data-testid="send" />
      <button onClick={() => c.stop()} data-testid="stop" />
      <button onClick={() => c.retry(token)} data-testid="retry" />
      <button onClick={() => c.continueInCustom(token)} data-testid="continue-custom" />
      <button onClick={() => c.newChat()} data-testid="new-chat" />
      <button onClick={() => c.loadSession('saved-id')} data-testid="load-session" />
      <button onClick={() => c.history[0] && c.loadSession(c.history[0].id)} data-testid="load-latest-session" />
      <button onClick={() => c.deleteSession('saved-id')} data-testid="delete-session" />
      <button onClick={() => c.deleteSession(c.session.id)} data-testid="delete-current-session" />
    </div>
  );
}

function renderChat(token = 'tk') {
  return render(
    <ChatProvider>
      <Harness token={token} />
    </ChatProvider>,
  );
}

function session(view: ReturnType<typeof renderChat>): CurrentSession {
  return JSON.parse(view.getByTestId('session').textContent ?? '{}') as CurrentSession;
}

function historyOf(view: ReturnType<typeof renderChat>): string[] {
  return JSON.parse(view.getByTestId('history').textContent ?? '[]');
}

function queueOf(view: ReturnType<typeof renderChat>): string[] {
  return JSON.parse(view.getByTestId('queue').textContent ?? '[]');
}

describe('ChatContext spec 22 conversation state machine', () => {
  beforeEach(() => {
    localStorage.clear();
    sendAgentChatMock.mockReset();
    sendChatMock.mockReset();
    vi.mocked(playReplySound).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('starts and remains in Custom mode when agent capability discovery is empty', async () => {
    seedModel(ELIGIBLE_KEY);
    const view = renderChat();
    expect(session(view).mode).toBe('custom');

    fireEvent.click(view.getByTestId('set-eligible-custom-default'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));
  });

  it('starts with web search on for an eligible model and forwards only the user system prompt', async () => {
    seedModel(ELIGIBLE_KEY);
    seedSystem('REMEMBERED PROMPT');
    localStorage.setItem('ai-proxy-hub.chat.api-endpoint', '/responses');
    mockDefaultSuccess(CHECKPOINT);
    const view = renderChat();

    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));

    await waitFor(() => {
      const s = session(view);
      expect(s.mode).toBe('default');
      expect(s.checkpoint).toEqual(CHECKPOINT);
      expect(s.turns).toHaveLength(2);
      expect(s.turns[1].role).toBe('assistant');
      expect(s.turns[1].pending).toBe(false);
      expect(s.turns[1].sources).toEqual(SOURCES);
    });

    expect(sendAgentChatMock).toHaveBeenCalledTimes(1);
    const [, opts] = sendAgentChatMock.mock.calls[0];
    expect(opts.model).toBe(ELIGIBLE_ID);
    expect(opts.history).toEqual([]);
    expect(opts.checkpoint).toBeUndefined();
    expect(opts.input).toBe('hello pi');
    expect(opts.reasoningEffort).toBe('off');
    expect(opts.system).toBe('REMEMBERED PROMPT');
    expect(opts.endpoint).toBe('/responses');
    expect(localStorage.getItem('ai-proxy-hub.chat.system')).toBe('REMEMBERED PROMPT');
    expect(sendChatMock).not.toHaveBeenCalled();
  });

  it('notifies only when the Pi response completes, not when text starts streaming', async () => {
    seedModel(ELIGIBLE_KEY);
    let finish!: () => void;
    sendAgentChatMock.mockImplementation((_token, _options, handlers) => {
      handlers?.onDelta?.('answer text');
      return new Promise(resolve => { finish = () => resolve({ metadata: metadata(), sources: [] }); });
    });
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    expect(playReplySound).not.toHaveBeenCalled();
    expect(view.getByTestId('reply-pulse').textContent).toBe('');
    finish();
    await waitFor(() => expect(playReplySound).toHaveBeenCalledTimes(1));
    expect(view.getByTestId('reply-pulse').textContent).toBe(session(view).turns[1].id);
  });

  it('routes a Custom conversation through the native dispatcher with the custom prompt', async () => {
    seedModel(INELIGIBLE_KEY);
    sendChatMock.mockResolvedValue(metadata());
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-not-eligible'));

    await waitFor(() => expect(session(view).mode).toBe('custom'));
    fireEvent.click(view.getByTestId('set-system'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));

    await waitFor(() => {
      const s = session(view);
      expect(s.mode).toBe('custom');
      expect(s.turns).toHaveLength(2);
    });
    expect(sendChatMock).toHaveBeenCalledTimes(1);
    const [, , opts] = sendChatMock.mock.calls[0];
    expect(opts.system).toBe('CUSTOM PROMPT');
    expect(opts.model).toBe(INELIGIBLE_KEY);
    expect(sendAgentChatMock).not.toHaveBeenCalled();
    expect(playReplySound).not.toHaveBeenCalled();
  });

  it('keeps provider/model, reasoning and the custom prompt editable after the first turn; each turn uses the values at send time', async () => {
    seedModel(INELIGIBLE_KEY);
    sendChatMock.mockResolvedValue(metadata());
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-not-eligible'));

    await waitFor(() => expect(session(view).mode).toBe('custom'));
    fireEvent.click(view.getByTestId('set-system'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    expect(sendChatMock).toHaveBeenCalledTimes(1);
    const [, , firstOpts] = sendChatMock.mock.calls[0];
    expect(firstOpts.model).toBe(INELIGIBLE_KEY);
    expect(firstOpts.system).toBe('CUSTOM PROMPT');
    expect(firstOpts.reasoningEffort).toBe('off');

    // Post-turn: every control is still editable; the completed round keeps
    // its values and only the next submitted round picks up the edits.
    fireEvent.click(view.getByTestId('set-model-eligible'));
    fireEvent.click(view.getByTestId('set-system-edited'));
    fireEvent.click(view.getByTestId('set-reasoning-high'));
    const s = session(view);
    expect(s.model).toBe(ELIGIBLE_KEY);
    expect(s.system).toBe('EDITED PROMPT');
    expect(s.mode).toBe('custom'); // a model change never re-derives the mode

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(4));
    expect(sendChatMock).toHaveBeenCalledTimes(2);
    const [, , secondOpts] = sendChatMock.mock.calls[1];
    expect(secondOpts.model).toBe(ELIGIBLE_KEY);
    expect(secondOpts.system).toBe('EDITED PROMPT');
    expect(secondOpts.reasoningEffort).toBe('high');
  });

  it('keeps the agent-mode switch usable after the first turn for an eligible model', async () => {
    seedModel(ELIGIBLE_KEY);
    mockDefaultSuccess();
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));

    fireEvent.click(view.getByTestId('set-system'));
    fireEvent.click(view.getByTestId('set-model-eligible'));
    fireEvent.click(view.getByTestId('set-mode-custom'));
    let s = session(view);
    expect(s.mode).toBe('custom');
    expect(s.system).toBe('');
    expect(s.model).toBe(ELIGIBLE_KEY);

    fireEvent.click(view.getByTestId('set-mode-default'));
    expect(session(view).mode).toBe('default');
  });

  it('applies a mid-conversation model change to the next Default (agent) turn', async () => {
    seedModel(ELIGIBLE_KEY);
    mockDefaultSuccess();
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible-both'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(1);
    const [, firstOpts] = sendAgentChatMock.mock.calls[0];
    expect(firstOpts.model).toBe(ELIGIBLE_ID);

    // Swap the agent model mid-conversation: the mode stays Default (a model
    // change never re-derives the mode) and the next agent turn targets the
    // new catalog model — the agent route is per-request by contract.
    fireEvent.click(view.getByTestId('set-model-eligible2'));
    const s = session(view);
    expect(s.model).toBe(ELIGIBLE2_KEY);
    expect(s.mode).toBe('default');

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(4));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(2);
    const [, secondOpts] = sendAgentChatMock.mock.calls[1];
    expect(secondOpts.model).toBe(ELIGIBLE2_ID);
    expect(secondOpts.history).toHaveLength(2);
  });

  it.each(['retry', 'continue-custom'])('restores a failed search after remount, then %s uses the saved submission without poisoning context', async action => {
    seedModel(ELIGIBLE_KEY);
    sendAgentChatMock.mockImplementationOnce(async (_token, _opts, handlers) => {
      handlers?.onDelta?.('Partial answer before search failure');
      handlers?.onSearchStarted?.({ query_count: 1 });
      handlers?.onSearchCompleted?.({ result_count: 2, sources: SOURCES });
      throw Object.assign(new AgentChatError('agent_search_failed', true, 'Search failed'), { requestId: 'trace-search-failed' });
    });
    let view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('set-image'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_search_failed:true'));
    const before = session(view);
    expect(before.failedAttempts?.[0].failure.message).toContain(`session_id: ${before.id}`);
    expect(before.failedAttempts?.[0].failure.message).toContain('request_id: trace-search-failed');
    expect(before.failedAttempts?.[0].turns[1]).toMatchObject({
      content: 'Partial answer before search failure', sources: SOURCES,
    });
    expect(JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')[0]).toMatchObject({
      id: before.id, turns: [], retryAttemptId: before.failedAttempts?.[0].id,
    });
    const originalInput = sendAgentChatMock.mock.calls[0][1].input;
    view.unmount();
    view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    fireEvent.click(view.getByTestId('load-latest-session'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_search_failed:true'));
    expect(session(view).failedAttempts).toEqual(before.failedAttempts);
    expect(sendAgentChatMock).toHaveBeenCalledTimes(1);
    mockDefaultSuccess();
    sendChatMock.mockImplementationOnce(async (_token, _messages, _options, onDelta) => {
      onDelta('Custom recovered');
      return metadata();
    });
    fireEvent.click(view.getByTestId(action));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    if (action === 'retry') {
      expect(sendAgentChatMock.mock.calls[1][1].input).toEqual(originalInput);
      expect(sendAgentChatMock.mock.calls[1][1].history).toEqual([]);
      expect(session(view).failedAttempts).toEqual(before.failedAttempts);
    } else {
      expect(sendChatMock).toHaveBeenCalledTimes(1);
      expect(sendChatMock.mock.calls[0][0]).toBe('tk');
      expect(JSON.stringify(sendChatMock.mock.calls[0][1])).toContain('data:image/png;base64,AAAA');
      expect(JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
        .find((entry: { id: string }) => entry.id === before.id).failedAttempts).toEqual(before.failedAttempts);
    }
    expect(session(view).retryAttemptId).toBeUndefined();
  });

  it('rolls back only model context on a failed Default turn and Retry resubmits the conversation', async () => {
    seedModel(ELIGIBLE_KEY);
    sendAgentChatMock.mockRejectedValueOnce(new AgentChatError('agent_busy', true, 'bridge busy'));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_busy:true'));

    expect(session(view).turns).toHaveLength(0);
    expect(view.getByTestId('draft').textContent).toBe('');

    mockDefaultSuccess(CHECKPOINT);
    fireEvent.click(view.getByTestId('retry'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(2);
    expect(view.getByTestId('failure').textContent).toBe('');
  });

  it('archives a failed Custom round as an actionable retry target that survives a remount', async () => {
    // Real-browser QA: a Custom failure kept its submitted image in the saved
    // entry but dropped the retry identity, so Load showed the attempt with no
    // way to resend it and the composer never got the attachment back.
    seedModel(INELIGIBLE_KEY);
    sendChatMock.mockRejectedValueOnce(new Error('upstream 500'));
    let view = renderChat();
    fireEvent.click(view.getByTestId('set-not-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('set-image'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('error').textContent).toBe('upstream 500'));

    const before = session(view);
    expect(before.turns).toHaveLength(0);
    expect(before.failedAttempts?.[0]).toMatchObject({
      afterTurn: 0,
      turns: [{ role: 'user', content: 'hello pi', attachments: [{ id: 'img1' }] }],
      failure: { code: 'agent_runtime_unavailable', message: 'upstream 500' },
    });
    expect(before.retryAttemptId).toBe(before.failedAttempts?.[0].id);
    const wire = JSON.stringify(sendChatMock.mock.calls[0][1]);
    expect(wire).toContain('data:image/png;base64,AAAA');

    view.unmount();
    view = renderChat();
    fireEvent.click(view.getByTestId('set-not-eligible'));
    fireEvent.click(view.getByTestId('load-latest-session'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_runtime_unavailable:true'));
    expect(session(view).failedAttempts).toEqual(before.failedAttempts);
    expect(sendChatMock).toHaveBeenCalledTimes(1);

    sendChatMock.mockImplementationOnce(async (_token, _messages, _options, onDelta) => {
      onDelta('Custom recovered');
      return metadata();
    });
    fireEvent.click(view.getByTestId('retry'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    expect(sendChatMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(sendChatMock.mock.calls[1][1])).toContain('data:image/png;base64,AAAA');
    expect(JSON.stringify(sendChatMock.mock.calls[1][1])).toContain('hello pi');
    expect(JSON.stringify(sendChatMock.mock.calls[1][1])).toBe(wire);
    expect(session(view).retryAttemptId).toBeUndefined();
  });

  it('preserves the mode of a loaded failure-only conversation across discovery and model edits', async () => {
    seedModel(INELIGIBLE_KEY);
    seedHistory([{
      id: 'saved-id', title: 'Failed Custom session', model: ELIGIBLE_KEY,
      mode: 'custom', reasoningEffort: 'off', turns: [], createdAt: 1, updatedAt: 2,
      failedAttempts: [{
        id: 'attempt-a', afterTurn: 0, createdAt: 2,
        turns: [{ role: 'user', content: 'Search this' }],
        failure: { code: 'agent_runtime_unavailable', message: 'Unavailable', retryable: true },
      }],
    }]);
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible-both'));
    fireEvent.click(view.getByTestId('load-session'));
    expect(session(view).mode).toBe('custom');
    fireEvent.click(view.getByTestId('set-eligible-both'));
    expect(session(view).mode).toBe('custom');
    fireEvent.click(view.getByTestId('set-model-eligible2'));
    expect(session(view).mode).toBe('custom');
    expect(sendAgentChatMock).not.toHaveBeenCalled();
    expect(sendChatMock).not.toHaveBeenCalled();
  });

  it('supersedes the failed snapshot after a new manual message', async () => {
    seedModel(ELIGIBLE_KEY);
    sendAgentChatMock.mockRejectedValueOnce(new AgentChatError('agent_busy', true, 'busy'));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-image'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_busy:true'));
    mockDefaultSuccess();
    fireEvent.click(view.getByTestId('set-draft-third'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    fireEvent.click(view.getByTestId('retry'));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(2);
    expect(sendAgentChatMock.mock.calls[1][1].input).toBe('third msg');
  });

  it('aborting a Default turn rolls back without reporting a failure', async () => {
    seedModel(ELIGIBLE_KEY);
    sendAgentChatMock.mockImplementationOnce((_token, opts, _handlers) => new Promise((_res, rej) => {
      if (opts.signal?.aborted) {
        rej(new AgentChatError('aborted', false, 'aborted'));
        return;
      }
      opts.signal?.addEventListener('abort', () => rej(new AgentChatError('aborted', false, 'aborted')));
    }));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    fireEvent.click(view.getByTestId('stop'));

    await waitFor(() => expect(session(view).turns).toHaveLength(0));
    expect(view.getByTestId('failure').textContent).toBe('');
    expect(view.getByTestId('draft').textContent).toBe('');
    fireEvent.click(view.getByTestId('retry'));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the new session clean after switching away from an in-flight Default round', async () => {
    seedModel(ELIGIBLE_KEY);
    seedHistory([{
      id: 'saved-id',
      title: 'saved',
      model: ELIGIBLE_KEY,
      mode: 'default',
      turns: [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'old answer' }],
      createdAt: 1,
      updatedAt: 2,
    }]);
    sendAgentChatMock.mockImplementationOnce((_token, opts, _handlers) => new Promise((_res, rej) => {
      if (opts.signal?.aborted) { rej(new AgentChatError('aborted', false, 'aborted')); return; }
      opts.signal?.addEventListener('abort', () => rej(new AgentChatError('aborted', false, 'aborted')));
    }));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));

    // Switch away while the round is still in flight; loadSession aborts it.
    fireEvent.click(view.getByTestId('load-session'));
    await waitFor(() => expect(session(view).id).toBe('saved-id'));
    await waitFor(() => expect(view.getByTestId('busy').textContent).toBe('false'));

    // The aborted round's rollback must not leak the old composer/queue/
    // failure state into the newly loaded session.
    expect(view.getByTestId('draft').textContent).toBe('');
    expect(view.getByTestId('failure').textContent).toBe('');
    expect(view.getByTestId('error').textContent).toBe('');
    expect(queueOf(view)).toEqual([]);
    expect(session(view).turns).toHaveLength(2);
  });

  it('Continue in Custom copies a completed Default transcript into a fresh Custom conversation', async () => {
    seedModel(ELIGIBLE_KEY);
    mockDefaultSuccess(CHECKPOINT);
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));

    const before = session(view);
    fireEvent.click(view.getByTestId('continue-custom'));
    const after = session(view);

    expect(after.id).not.toBe(before.id);
    expect(after.mode).toBe('custom');
    expect(after.turns).toHaveLength(2);
    expect(after.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(after.turns[0].id).not.toBe(before.turns[0].id);
    expect(after.turns[0].content).toBe('hello pi');
    expect(sendChatMock).not.toHaveBeenCalled();
  });

  it('Continue in Custom resends the failed message in a fresh Custom conversation', async () => {
    seedModel(ELIGIBLE_KEY);
    sendAgentChatMock.mockRejectedValueOnce(new AgentChatError('agent_busy', true, 'bridge busy'));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_busy:true'));

    const before = session(view);
    sendChatMock.mockResolvedValue(metadata());
    fireEvent.click(view.getByTestId('continue-custom'));
    const after = session(view);

    expect(after.id).not.toBe(before.id);
    expect(after.mode).toBe('custom');
    await waitFor(() => expect(sendChatMock).toHaveBeenCalledTimes(1));
    expect(sendChatMock.mock.calls[0][1]).toEqual([{ role: 'user', content: 'hello pi' }]);
    expect(view.getByTestId('draft').textContent).toBe('');
  });

  it('restores a saved Default conversation with saved mode, checkpoint, reasoning and sources', async () => {
    seedHistory([{
      id: 'saved-id',
      title: 'saved',
      model: ELIGIBLE_KEY,
      mode: 'default',
      reasoningEffort: 'high',
      checkpoint: CHECKPOINT,
      turns: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'answer', sources: SOURCES },
      ],
      createdAt: 10,
      updatedAt: 11,
    }]);
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    fireEvent.click(view.getByTestId('load-session'));
    await waitFor(() => {
      const s = session(view);
      expect(s.mode).toBe('default');
      expect(s.checkpoint).toEqual(CHECKPOINT);
      expect(s.reasoning).toBe('high');
      expect(s.turns).toHaveLength(2);
      expect(s.turns[1].sources).toEqual(SOURCES);
    });
  });

  it('treats a legacy saved conversation without a mode as Custom', async () => {
    seedHistory([{
      id: 'saved-id',
      title: 'legacy',
      model: INELIGIBLE_KEY,
      turns: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'answer' }],
      createdAt: 10,
      updatedAt: 11,
    }]);
    const view = renderChat();
    fireEvent.click(view.getByTestId('load-session'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));
  });

  it('deleting a browser conversation removes only its local history', async () => {
    seedHistory([
      { id: 'saved-id', title: 'a', model: INELIGIBLE_KEY, turns: [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }], createdAt: 1, updatedAt: 2 },
      { id: 'other', title: 'b', model: INELIGIBLE_KEY, turns: [{ role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' }], createdAt: 3, updatedAt: 4 },
    ]);
    const view = renderChat();
    // Derived order: 'other' has the newer updatedAt, so it lists first.
    await waitFor(() => expect(historyOf(view)).toEqual(['other', 'saved-id']));
    fireEvent.click(view.getByTestId('delete-session'));
    await waitFor(() => expect(historyOf(view)).toEqual(['other']));
  });
  it('keeps a mid-conversation Custom prompt across Default saves, reloads and continue-in-custom', async () => {
    // A prompt edited in Custom mode must survive a later Default-mode
    // auto-save (persist used to drop the system prompt for non-custom
    // modes), a reload must restore it, and continue-in-custom must use the
    // conversation's saved prompt rather than the (possibly stale)
    // remembered prompt from localStorage.
    seedModel(ELIGIBLE_KEY);
    seedSystem('REMEMBERED PROMPT');
    mockDefaultSuccess();
    const view = renderChat();

    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    fireEvent.click(view.getByTestId('set-mode-custom'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));
    fireEvent.click(view.getByTestId('set-system'));
    await waitFor(() => expect(session(view).system).toBe('CUSTOM PROMPT'));
    fireEvent.click(view.getByTestId('set-mode-default'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    expect(session(view).system).toBe('CUSTOM PROMPT');

    // The Default round auto-saves the session; the entry must keep the
    // edited Custom prompt even though the saved mode is default.
    const sessionId = session(view).id;
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(session(view).turns).toHaveLength(2));
    const saved = (JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]') as Array<Record<string, unknown>>)
      .find((e) => e.id === sessionId);
    expect(saved).toBeTruthy();
    expect(saved?.mode).toBe('default');
    expect(saved?.system).toBe('CUSTOM PROMPT');

    // Reload the same conversation (retagged to the harness id) and switch
    // back to Custom: the restored session must carry the saved prompt.
    const entries = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    for (const e of entries as Array<Record<string, unknown>>) {
      if (e.id === sessionId) e.id = 'saved-id';
    }
    localStorage.setItem(HISTORY_KEY, JSON.stringify(entries));
    fireEvent.click(view.getByTestId('load-session'));
    await waitFor(() => expect(session(view).id).toBe('saved-id'));
    expect(session(view).mode).toBe('default');
    expect(session(view).system).toBe('CUSTOM PROMPT');

    // The remembered prompt may have moved on in another conversation; the
    // reloaded conversation's saved prompt must win over it.
    seedSystem('STALE REMEMBERED');
    fireEvent.click(view.getByTestId('continue-custom'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));
    expect(session(view).system).toBe('CUSTOM PROMPT');

    sendChatMock.mockResolvedValue(metadata());
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(sendChatMock).toHaveBeenCalledTimes(1));
    const [, , opts] = sendChatMock.mock.calls[0];
    expect(opts.system).toBe('CUSTOM PROMPT');
  });

  it('keeps a queued message after a failed flush, holds off auto-reflush, and Retry resubmits', async () => {
    seedModel(ELIGIBLE_KEY);
    // Round 1 suspends until we have queued a message, then fails.
    let rejectRound1: ((e: Error) => void) | null = null;
    sendAgentChatMock.mockImplementationOnce((_t, _o) => new Promise((_res, rej) => {
      rejectRound1 = (e) => rej(e);
    }));
    const inputs: AgentChatOptions['input'][] = [];
    sendAgentChatMock.mockImplementation((_t, o, _h) => {
      inputs.push(o.input);
      return Promise.resolve({ metadata: metadata(), sources: [] });
    });
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('busy').textContent).toBe('true'));
    fireEvent.click(view.getByTestId('set-draft-queued'));
    fireEvent.click(view.getByTestId('send'));
    expect(queueOf(view)).toEqual(['queued msg']);

    rejectRound1!(new AgentChatError('agent_invalid_request', false, 'bad'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe('agent_invalid_request:false'));
    // The failed message is retained separately; neither the live draft nor
    // the later queue is used as its retry source.
    expect(view.getByTestId('draft').textContent).toBe('');
    expect(queueOf(view)).toEqual(['queued msg']);
    expect(session(view).turns).toHaveLength(0);

    // While the failure is surfaced the queue must not auto-reflush.
    await new Promise((r) => setTimeout(r, 30));
    expect(sendAgentChatMock).toHaveBeenCalledTimes(1);

    // Retry resends the original message first. Only after it succeeds may
    // the later queue flush as a separate round.
    fireEvent.click(view.getByTestId('retry'));
    await waitFor(() => expect(view.getByTestId('failure').textContent).toBe(''));
    await waitFor(() => expect(sendAgentChatMock).toHaveBeenCalledTimes(3));
    expect(inputs).toEqual(['hello pi', 'queued msg']);
    expect(queueOf(view)).toEqual([]);
    expect(session(view).turns).toHaveLength(4);
  });

  it('prunes a flush only after success and keeps messages queued later in the queue', async () => {
    seedModel(ELIGIBLE_KEY);
    const pending: Array<() => void> = [];
    const inputs: AgentChatOptions['input'][] = [];
    sendAgentChatMock.mockImplementation((_t, o, h) =>
      new Promise((resolve) => {
        inputs.push(o.input);
        h?.onDelta?.('answer');
        pending.push(() => resolve({ metadata: metadata(), sources: [] }));
      }),
    );
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));

    // Round 1 (manual) in flight; a second message joins the queue.
    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.click(view.getByTestId('set-draft-queued'));
    fireEvent.click(view.getByTestId('send'));
    expect(queueOf(view)).toEqual(['queued msg']);

    // Round 1 settles -> the flush starts as its own round.
    pending[0]();
    await waitFor(() => expect(pending).toHaveLength(2));
    // A third message queues while the flush is in flight (the flushed
    // item was cleared up front when the flush started).
    fireEvent.click(view.getByTestId('set-draft-third'));
    fireEvent.click(view.getByTestId('send'));
    expect(queueOf(view)).toEqual(['third msg']);

    // The flush settles successfully and the remaining item auto-flushes
    // in the same settle; both clears are up front, so the queue is empty
    // as soon as the new round is pending.
    pending[1]();
    await waitFor(() => expect(pending).toHaveLength(3));
    expect(queueOf(view)).toEqual([]);

    // The final flush settles and the queue stays empty.
    pending[2]();
    await waitFor(() => expect(queueOf(view)).toEqual([]));
    expect(inputs).toEqual(['hello pi', 'queued msg', 'third msg']);
    expect(session(view).turns).toHaveLength(6);
  });

  it('rolls back a Custom round that failed before any content and restores the draft', async () => {
    seedModel(ELIGIBLE_KEY);
    sendChatMock.mockRejectedValueOnce(new Error('upstream 500'));
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    // Route the first round through the native dispatcher on purpose.
    fireEvent.click(view.getByTestId('set-mode-custom'));
    await waitFor(() => expect(session(view).mode).toBe('custom'));

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(view.getByTestId('error').textContent).toBe('upstream 500'));

    // No content was produced: the whole round (user turn included) is
    // rolled back, so the transcript does not end on a user turn.
    expect(session(view).turns).toHaveLength(0);
    expect(view.getByTestId('draft').textContent).toBe('hello pi');
    expect(sendChatMock).toHaveBeenCalledTimes(1);

    // The Default route afterwards sees a valid (empty) history, not a
    // trailing orphan user turn.
    fireEvent.click(view.getByTestId('set-mode-default'));
    await waitFor(() => expect(session(view).mode).toBe('default'));
    sendAgentChatMock.mockResolvedValue({ metadata: metadata(), sources: [] });
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(sendAgentChatMock).toHaveBeenCalledTimes(1));
    const [, opts] = sendAgentChatMock.mock.calls[0];
    expect(opts.history).toEqual([]);
    expect(opts.input).toBe('hello pi');
  });

  it('trims a legacy trailing user turn from the agent history on Default send', async () => {
    // An older failure kept the user turn while dropping the empty
    // assistant: the saved transcript ends on a user turn.
    seedHistory([{
      id: 'saved-id',
      title: 'legacy',
      model: ELIGIBLE_KEY,
      mode: 'default',
      turns: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'orphan' },
      ],
      createdAt: 10,
      updatedAt: 11,
    }]);
    const view = renderChat();
    fireEvent.click(view.getByTestId('set-eligible'));
    fireEvent.click(view.getByTestId('load-session'));
    await waitFor(() => expect(session(view).turns).toHaveLength(3));
    sendAgentChatMock.mockResolvedValue({ metadata: metadata(), sources: [] });

    fireEvent.click(view.getByTestId('set-draft'));
    fireEvent.click(view.getByTestId('send'));
    await waitFor(() => expect(sendAgentChatMock).toHaveBeenCalledTimes(1));
    const [, opts] = sendAgentChatMock.mock.calls[0];
    expect(opts.history).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'answer' },
    ]);
    expect(opts.input).toBe('hello pi');
  });

});
