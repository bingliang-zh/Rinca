// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { TooltipLayer } from '@hub/shared';
import ChatPane from './ChatSession';
import { LangProvider } from '../../i18n/i18n';
import { FleetConnectionLost } from '../FleetStatusOverlay';

const { commands, executeCommand, updateSession, snapshot, sendPi, usedSession, connection, abortSession, respondUi, watchSession, enableUi, outcomeUnknown } = vi.hoisted(() => ({
  commands: vi.fn(),
  executeCommand: vi.fn(),
  updateSession: vi.fn(),
  snapshot: vi.fn(),
  sendPi: vi.fn(),
  usedSession: vi.fn(),
  connection: vi.fn(),
  abortSession: vi.fn(),
  respondUi: vi.fn(async () => ({})),
  watchSession: vi.fn(() => () => {}),
  enableUi: vi.fn(async () => ({})),
  outcomeUnknown: vi.fn(() => false),
}));
vi.mock('../../harness/api', () => ({ agentApi: () => ({ commands: () => Promise.resolve({ commands: [{ name: 'model' }] }), enableUi, abortSession, respondUi, watchSession, session: () => Promise.resolve(snapshot()) }) }));
vi.mock('../../config', () => ({ useConfig: () => null }));
vi.mock('../../harness/piThinking', () => ({ piCapable: () => true, piThinkingChoice: () => ({ options: ['off'] }) }));
vi.mock('../sessions', () => ({ useSessions: () => ({ updateSession }) }));
vi.mock('./ChatRich', async () => {
  const { default: ChatComposer } = await import('./ChatComposer');
  return { default: ({ disabled, error, notice, send, commands, actions, draft, interrupt, sendBlocked, blockedLabel, overlay }) => <>
  <div role="alert">{error}</div>
  <div role="status">{notice}</div>
  <div>{commands.map(command => command.name).join(', ')}</div>
  <div data-chat-actions>{actions}</div>
  {overlay}
  <ChatComposer {...{ draft, send, disabled, interrupt, sendBlocked, blockedLabel }} />
  <button onClick={() => send('/model p:m')}>Model</button>
  <button onClick={() => send('/goal keep arguments')}>Goal</button>
  <button onClick={() => send('/login')}>Login</button>
  <button onClick={() => send('/model')}>Choose model</button>
  </> };
});
vi.mock('./PiTerminal', () => ({ default: ({ session }) => <div data-testid="native-tui" data-pi-terminal>{session}</div> }));
vi.mock('./useSharedSession', () => ({ default: (_session, created, action, onDetail) => (usedSession(_session), {
    detail: snapshot(),
    connection: connection(),
    outcomeUnknown: outcomeUnknown(),
    send: async text => {
      // A draft send creates the session and adopts its id, like the real hook.
      if (!_session) created?.('created-session');
      const sent = snapshot()?.pi ? await sendPi(text) : await executeCommand(text).then(result => { action?.(result.action); onDetail?.(result.detail); });
      // The real hook flags an unknown outcome when the send resolves null.
      if (sent === null) outcomeUnknown.mockReturnValue(true);
      return sent;
    },
    executeCommand,
  }) }));
afterEach(() => { cleanup(); snapshot.mockReset(); sendPi.mockReset(); updateSession.mockReset(); usedSession.mockReset(); connection.mockReset(); abortSession.mockReset(); respondUi.mockClear(); watchSession.mockClear(); enableUi.mockClear(); outcomeUnknown.mockReset().mockReturnValue(false); delete (window as { __fleetCoarsePointer?: boolean }).__fleetCoarsePointer; });

it('attaches TUI mode to the same Pi session without a Chat prompt', async () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [] } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="tui" /></LangProvider>);
  expect((await ui.findByTestId('native-tui')).textContent).toBe('s1');
  expect(ui.queryByRole('dialog')).toBeNull();
  // One shared session stream serves both renderers from the common parent,
  // so the pane no longer opens a watch of its own.
  expect(usedSession).toHaveBeenLastCalledWith('s1');
  expect(watchSession).not.toHaveBeenCalled();
  // A fine-pointer terminal keeps arrow-key selectors: the browser dialog
  // channel stays disabled unless the pointer is coarse.
  await Promise.resolve();
  expect(enableUi).not.toHaveBeenCalled();
});

it('answers Pi select dialogs from a touchable TUI overlay instead of arrow keys', async () => {
  (window as { __fleetCoarsePointer?: boolean }).__fleetCoarsePointer = true;
  const prompt = { revision: 1, prompt: { id: 'm1', kind: 'select', title: 'Choose a model', options: ['alpha', 'beta'] } };
  const view = () => <LangProvider><ChatPane paneId="pane" session="s1" mode="tui" /></LangProvider>;
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [], ui: { revision: 0, prompt: null } } });
  const ui = render(view());
  // Spec 65: a coarse-pointer TUI pane takes Pi dialogs into the browser.
  await waitFor(() => expect(enableUi).toHaveBeenCalledWith('s1'));
  // The prompt arrives on the one shared stream: the next snapshot carries it.
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [], ui: prompt } });
  ui.rerender(view());
  await waitFor(() => expect(ui.getByRole('group', { name: 'Choose a model' })).toBeTruthy());
  const sheet = ui.getByRole('group', { name: 'Choose a model' });
  expect(sheet.closest('[data-touch-dialog]')).toBeTruthy();
  fireEvent.click(ui.getByRole('option', { name: 'beta' }));
  await waitFor(() => expect(respondUi).toHaveBeenCalledWith('s1', 'm1', 'beta'));
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [], ui: { revision: 2, prompt: null } } });
  ui.rerender(view());
  await waitFor(() => expect(ui.queryByRole('group', { name: 'Choose a model' })).toBeNull());
});

it('keeps touch dialogs out of fine-pointer TUI panes', async () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [], ui: { revision: 1, prompt: { id: 'm1', kind: 'select', title: 'Choose a model', options: ['alpha', 'beta'] } } } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="tui" /></LangProvider>);
  await ui.findByTestId('native-tui');
  await Promise.resolve();
  // A fine pointer never enables the browser dialog channel, so even a prompt
  // carried by the shared stream stays inside the terminal.
  expect(enableUi).not.toHaveBeenCalled();
  expect(ui.queryByRole('group', { name: 'Choose a model' })).toBeNull();
});

it('sends and interrupts from Chat after switching away from a working native TUI', async () => {
  abortSession.mockResolvedValue({});
  sendPi.mockResolvedValue(true);
  connection.mockReturnValue('live');
  snapshot.mockReturnValue({ state: { id: 's1', status: 'working' }, messages: [], pi: { commands: [] } });
  const view = (mode: 'rich' | 'tui' = 'rich') => <LangProvider><ChatPane paneId="pane" session="s1" runtime="device" mode={mode} /></LangProvider>;
  const ui = render(view('tui'));
  expect((await ui.findByTestId('native-tui')).textContent).toBe('s1');
  ui.rerender(view());
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: 'append this' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(field.value).toBe(''));
  expect(sendPi).toHaveBeenCalledWith('append this');
  fireEvent.change(field, { target: { value: 'draft' } });
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(abortSession.mock.calls).toEqual([['s1']]);
  expect(field.value).toBe('draft');
  snapshot.mockReturnValue({ ...snapshot(), state: { id: 's1', status: 'idle' } });
  ui.rerender(view());
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(abortSession).toHaveBeenCalledTimes(1);
  expect(field.value).toBe('');
});

it('keeps the draft when a send while Pi is working has an unknown outcome', async () => {
  // The reported live failure: an outdated device gateway answers a prompt
  // during a streaming turn with 503 outcome_unknown. The typed text must
  // stay in the composer so the user can check the session and retry it.
  connection.mockReturnValue('live');
  snapshot.mockReturnValue({ state: { id: 's1', status: 'working' }, messages: [], pi: { commands: [] } });
  sendPi.mockResolvedValue(null);
  const view = () => <LangProvider><ChatPane paneId="pane" session="s1" runtime="device" mode="rich" /></LangProvider>;
  const ui = render(view());
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: 'steer during a working turn' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(sendPi).toHaveBeenCalledWith('steer during a working turn'));
  await waitFor(() => { ui.rerender(view()); expect(ui.getByRole('alert').textContent).toMatch(/outcome is unknown/i); });
  expect(field.value).toBe('steer during a working turn');
  // Retrying after the outcome turned out to be a real failure sends again.
  sendPi.mockResolvedValue(true);
  outcomeUnknown.mockReturnValue(false);
  fireEvent.change(field, { target: { value: 'steer during a working turn' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(field.value).toBe(''));
  expect(sendPi).toHaveBeenCalledTimes(2);
});

it('hands keyboard focus to the composer when the pane switches back from TUI', async () => {
  sendPi.mockResolvedValue(true);
  connection.mockReturnValue('live');
  snapshot.mockReturnValue({ state: { id: 's1', status: 'working' }, messages: [], pi: { commands: [] } });
  const view = (mode: 'rich' | 'tui') => <LangProvider><ChatPane paneId="pane" session="s1" runtime="device" mode={mode} /></LangProvider>;
  const ui = render(view('tui'));
  await ui.findByTestId('native-tui');
  // Like xterm's helper textarea: the element holding the keyboard while the
  // terminal was up. It is gone once the pane switches back to Chat mode.
  const helper = document.createElement('textarea');
  document.body.appendChild(helper);
  helper.focus();
  ui.rerender(view('rich'));
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  await waitFor(() => expect(field.readOnly).toBe(false));
  helper.remove();
  // What the user types next belongs to the visible composer, not to the
  // abandoned terminal or the pane-chrome button that switched the mode.
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: 'typed right after the switch' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(field.value).toBe(''));
  expect(sendPi).toHaveBeenCalledWith('typed right after the switch');
});

it('leaves the terminal alone in TUI mode', async () => {
  connection.mockReturnValue('live');
  snapshot.mockReturnValue({ state: { id: 's1', status: 'working' }, messages: [], pi: { commands: [] } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" runtime="device" mode="rich" /></LangProvider>);
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  field.blur();
  ui.rerender(<LangProvider><ChatPane paneId="pane" session="s1" runtime="device" mode="tui" /></LangProvider>);
  await ui.findByTestId('native-tui');
  // The native terminal claims its own focus; the switch must not yank it to
  // the hidden composer.
  expect(document.activeElement).not.toBe(field);
});

it('delegates /model to Pi rather than opening a cached model picker', async () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [{ name: 'model', source: 'builtin', status: 'ready' }] } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Choose model' }));
  await waitFor(() => expect(sendPi).toHaveBeenCalledWith('/model'));
  expect(ui.queryByRole('listbox')).toBeNull();
  const detail = snapshot();
  snapshot.mockReturnValue({ ...detail, pi: { ...detail.pi, ui: { prompt: {
    id: 'model', componentId: 'models', kind: 'component', title: 'Choose a model', lines: ['Test model'],
  } } } });
  ui.rerender(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  expect(ui.getByRole('group', { name: 'Choose a model' }).closest('[data-chat-actions]')).toBeTruthy();
  expect(ui.queryByRole('dialog')).toBeNull();
});


it('sends native Pi commands while keeping the browser view', async () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [{ name: 'model', source: 'builtin', status: 'ready' }, { name: 'login', source: 'builtin', status: 'ready' }] } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  expect(ui.getByText('model, login')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Login' }));
  await waitFor(() => expect(sendPi).toHaveBeenCalledWith('/login'));
  expect(ui.queryByRole('listbox')).toBeNull();
});

it('releases the chat reference when the pane switches to another view', () => {
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  expect(usedSession).toHaveBeenLastCalledWith('s1');
  ui.rerender(<LangProvider><ChatPane paneId="pane" session="s1" mode="devices" /></LangProvider>);
  expect(usedSession).toHaveBeenLastCalledWith(null);
});

it('offers discovered Pi commands and sends their arguments to Pi', async () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [], pi: { commands: [{ name: 'goal', source: 'extension', description: 'Set goal' }] } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  expect(ui.getByText('goal')).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Goal' }));
  await waitFor(() => expect(sendPi).toHaveBeenCalledWith('/goal keep arguments'));
});

it('publishes model answers to the shared session list without waiting for polling', async () => {
  executeCommand.mockResolvedValue({
    action: { kind: 'done' },
    detail: { state: { id: 's1', selection: { modelKey: 'p:m', thinkingLevel: 'high' } } },
  });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Model' }));
  await expect.poll(() => updateSession.mock.calls.at(0)).toEqual([
    's1', { id: 's1', selection: { modelKey: 'p:m', thinkingLevel: 'high' } }, 'legacy-default',
  ]);
});

it('keeps a preparing pane inert and reports the server failure directly', async () => {
  const ui = render(<LangProvider><ChatPane paneId="pane" session={null} mode="rich" disabled
    preparing={{ runtime: 'other', error: 'Pi not ready' }} /></LangProvider>);
  await waitFor(() => expect(ui.getAllByRole('alert').some(alert => alert.textContent === 'Pi not ready')).toBe(true));
  expect(ui.getAllByLabelText('Message').every(field => (field as HTMLTextAreaElement).disabled)).toBe(true);
  expect(commands).not.toHaveBeenCalled();
});

it('relies on Escape instead of adding a picker Cancel option', async () => {
  executeCommand.mockResolvedValue({ action: { kind: 'picker', command: 'model' }, detail: { state: { id: 's1' } } });
  const ui = render(<LangProvider><ChatPane paneId="pane" session="s1" mode="rich" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Model' }));
  await waitFor(() => expect(ui.getByRole('listbox', { name: 'Choose a model' })).toBeTruthy());
  expect(ui.queryByRole('option', { name: /Cancel/ })).toBeNull();
  fireEvent.click(ui.getByLabelText('Message'));
  fireEvent.keyDown(ui.getByLabelText('Message'), { key: 'Escape' });
  expect(ui.queryByRole('listbox')).toBeNull();
});


it('keeps the composer writable but send-blocked while a rich chat reconnects', () => {
  snapshot.mockReturnValue({ state: { id: 's1' }, messages: [{ id: '1', text: 'retained' }], pi: { commands: [] } });
  connection.mockReturnValue('disconnected');
  const view = (lost: boolean) => <LangProvider><TooltipLayer /><FleetConnectionLost.Provider value={lost}>
    <ChatPane paneId="pane" session="s1" mode="rich" />
  </FleetConnectionLost.Provider></LangProvider>;
  const ui = render(view(false));
  // Typing stays possible while the stream is down…
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  expect(field.disabled).toBe(false);
  fireEvent.change(field, { target: { value: 'typed during outage' } });
  expect((ui.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('typed during outage');
  // …Enter and the send button are held until the stream returns live.
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(sendPi).not.toHaveBeenCalled();
  // The desktop send button only renders where dictation is available.
  class Recognition {
    static current: Recognition;
    start = vi.fn(() => { Recognition.current = this; });
    stop = vi.fn();
    abort = vi.fn();
    onresult: ((event: unknown) => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;
  }
  vi.stubGlobal('SpeechRecognition', Recognition);
  ui.rerender(view(false));
  const send = ui.getByRole('button', { name: /^Send$/ });
  expect(send.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(send);
  expect(sendPi).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  // The reconnect notice stays inside the transcript with its own label.
  const indicator = ui.getByRole('status', { name: /reconnecting/i });
  expect(ui.queryByText(/reconnecting/i)).toBeNull();
  fireEvent.focusIn(indicator);
  expect(ui.getByRole('tooltip').textContent).toMatch(/reconnecting/i);
  fireEvent.click(ui.getByRole('button', { name: 'Choose model' }));
  expect(sendPi).not.toHaveBeenCalled();
  ui.rerender(view(true));
  expect(ui.queryByRole('status', { name: /reconnecting/i })).toBeNull();
});

it('adopts a created session together with the runtime that created it', async () => {
  // A draft pane that creates its first session must bind the owning device to
  // the leaf; without it the header resolves the title under another runtime
  // key and keeps showing the raw session id.
  connection.mockReturnValue('live');
  snapshot.mockReturnValue({ state: { id: 'created-session' }, messages: [], pi: { commands: [] } });
  sendPi.mockResolvedValue(true);
  const adopt = vi.fn();
  const ui = render(<LangProvider><ChatPane paneId="pane" session={null} runtime="device-b" mode="rich" adopt={adopt} /></LangProvider>);
  const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: 'start a session' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(adopt).toHaveBeenCalledWith('pane', 'created-session', 'device-b'));
});

it('keeps the shared pane title current while the native terminal runs in TUI mode', async () => {
  // The header billboard is one owner for both renderers, fed by the single
  // session stream the common parent subscribes: every refreshed snapshot a
  // TUI pane holds must reach updateSession, or a rename made inside the
  // terminal leaves the title stale until a mode switch.
  snapshot.mockReturnValue({ state: { id: 's1', title: 'First title' }, messages: [], pi: { commands: [] } });
  const view = () => <LangProvider><ChatPane paneId="pane" session="s1" mode="tui" /></LangProvider>;
  const ui = render(view());
  await ui.findByTestId('native-tui');
  await waitFor(() => expect(updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ title: 'First title' }), 'legacy-default'));
  updateSession.mockClear();
  // The runtime renamed the session (auto-rename or /name in the terminal):
  // the shared stream's next snapshot must publish the new title immediately.
  snapshot.mockReturnValue({ state: { id: 's1', title: 'Renamed by Pi' }, messages: [], pi: { commands: [] } });
  ui.rerender(view());
  await waitFor(() => expect(updateSession).toHaveBeenCalledWith('s1', expect.objectContaining({ title: 'Renamed by Pi' }), 'legacy-default'));
});
