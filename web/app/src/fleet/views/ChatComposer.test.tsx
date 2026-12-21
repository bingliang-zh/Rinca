import { LangProvider } from '../../i18n/i18n';
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as baseRender } from '@testing-library/react';
import ChatComposer from './ChatComposer';
import { createDraftStore } from './draftStore';

/* A controlled composer used to hold its draft in the parent's state; the
   tests hand it a store standing where that parent state used to be, and
   read back what the composer wrote. */
const draftWith = (value: string, onChange?: (value: string) => void) => {
  const draft = createDraftStore(value);
  if (onChange) { const set = draft.set.bind(draft); draft.set = next => { onChange(next); set(next); }; }
  return draft;
};

it('separates history layout from shared transcript message bodies', () => {
  const ui = render(<ChatComposer draft={draftWith("")} send={() => {}} actions={<button>Apply choice</button>}>
    <article data-chat-bubble data-chat-role="user"><div data-chat-content>Visible reply</div></article>
  </ChatComposer>);
  const history = ui.getByText('Visible reply').closest('[data-chat-history-region]');
  const actions = ui.getByRole('button', { name: 'Apply choice' }).closest('[data-chat-actions]');
  expect(actions).toBeTruthy();
  expect(history?.nextElementSibling).toBe(actions);
  expect(actions?.nextElementSibling).toBe(ui.getByRole('textbox').closest('[data-chat-composer]'));
});

it('offers every upstream command and scrolls through the full list', () => {
  const commands = Array.from({ length: 52 }, (_, index) => ({ name: `cmd-${index}`, description: '' }));
  let sent = '';
  const ui = render(<ChatComposer draft={draftWith("/")} send={text => { sent = text; }} commands={commands} />);
  const field = ui.getAllByRole('textbox').at(-1);
  expect(ui.getAllByRole('option')).toHaveLength(52);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(sent).toBe('/cmd-1');
});

it('syncs a partial draft to the command Enter completes, so upstream clears it', () => {
  let sent = '', changed = '';
  const ui = render(<ChatComposer draft={draftWith("/m", value => { changed = value; })} send={text => { sent = text; }}
    commands={[{ name: 'model', description: 'Choose a model' }]} />);
  fireEvent.keyDown(ui.getAllByRole('textbox').at(-1), { key: 'Enter' });
  expect(sent).toBe('/model');
  expect(changed).toBe('/model');
});

it('completes the selected command with Tab', () => {
  let changed = '';
  const ui = render(<ChatComposer draft={draftWith("/mod", value => { changed = value; })} send={() => {}}
    commands={[{ name: 'model', description: 'Choose a model', argumentHint: '<model>' }]} />);
  fireEvent.keyDown(ui.getAllByRole('textbox').at(-1), { key: 'Tab' });
  expect(changed).toBe('/model ');
});

it('dismisses completion with Escape before clearing the draft', () => {
  let cleared = false;
  const ui = render(<ChatComposer draft={draftWith("/mod", () => { cleared = true; })} send={() => {}}
    commands={[{ name: 'model', description: 'Choose a model' }]} />);
  fireEvent.keyDown(ui.getAllByRole('textbox').at(-1), { key: 'Escape' });
  expect(ui.container.querySelector('[role="listbox"]')).toBeNull();
  fireEvent.keyDown(ui.getAllByRole('textbox').at(-1), { key: 'Escape' });
  expect(cleared).toBe(true);
});

it('interrupts a Pi turn with Escape even while waiting, without clearing the draft', () => {
  const interrupt = vi.fn(), setInput = vi.fn();
  const ui = render(<ChatComposer draft={draftWith("Keep this draft", setInput)} send={() => {}} waiting interrupt={interrupt} />);
  const field = ui.getAllByRole('textbox').at(-1);
  fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
  expect(interrupt).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: 'Escape' });
  fireEvent.keyDown(field, { key: 'Escape', repeat: true });
  expect(interrupt).toHaveBeenCalledTimes(1);
  ui.rerender(<ChatComposer draft={draftWith("Keep this draft", setInput)} send={() => {}} />);
  fireEvent.keyDown(field, { key: 'Escape', repeat: true });
  expect(setInput).not.toHaveBeenCalled();
});

it('keeps idle commands visible but disabled while busy', () => {
  const ui = render(<ChatComposer draft={draftWith("/")} send={() => {}} busy commands={[{ name: 'reload', description: 'Reload', availability: 'idle' }]} />);
  const option = ui.container.querySelector('[role="option"]');
  expect(option?.getAttribute('aria-disabled')).toBe('true');
  expect(option?.getAttribute('data-tip')).toBe('Requires an idle session');
});

it('marks unavailable commands disabled with a hover reason', () => {
  const commands = [
    { name: 'copy', description: 'Copy', availability: 'hasMessages' },
  ];
  const ui = render(<ChatComposer draft={draftWith("/")} send={() => {}} hasMessages={false} commands={commands} />);
  const option = ui.container.querySelector('[role="option"]');
  expect(option?.getAttribute('aria-disabled')).toBe('true');
  expect(option?.getAttribute('data-tip')).toBe('Requires at least one message');
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('touch text input', () => {
  const finger = { identifier: 1, clientX: 10, clientY: 20 };

  it('focuses the editor synchronously on a quick tap even without speech recognition', () => {
    vi.stubGlobal('__fleetCoarsePointer', true);
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    const ui = render(<ChatComposer draft={draftWith("")} send={vi.fn()} />);
    const editor = ui.getByRole('textbox');
    fireEvent.touchStart(editor, { touches: [finger] });
    expect(document.activeElement).not.toBe(editor);
    fireEvent.touchEnd(editor, { changedTouches: [finger] });
    expect(document.activeElement).toBe(editor);
    expect(ui.queryByRole('alert')).toBeNull();
  });

  it.each(['drag', 'cancel', 'waiting', 'disabled'])('does not grab focus after %s', kind => {
    vi.stubGlobal('__fleetCoarsePointer', true);
    const ui = render(<ChatComposer draft={draftWith("")} send={vi.fn()} waiting={kind === 'waiting'} disabled={kind === 'disabled'} />);
    const editor = ui.getByRole('textbox');
    fireEvent.touchStart(editor, { touches: [finger] });
    if (kind === 'drag') fireEvent.touchMove(editor, { touches: [{ ...finger, clientX: 60 }] });
    if (kind === 'cancel') fireEvent.touchCancel(editor, { changedTouches: [finger] });
    fireEvent.touchEnd(editor, { changedTouches: [finger] });
    expect(document.activeElement).not.toBe(editor);
  });

  it('leaves the editor blurred after touch dictation and refocuses on the next tap', () => {
    vi.useFakeTimers();
    vi.stubGlobal('__fleetCoarsePointer', true);
    vi.stubGlobal('SpeechRecognition', SpeechRecognition);
    const setInput = vi.fn(), send = vi.fn();
    const ui = render(<ChatComposer draft={draftWith("", setInput)} send={send} />);
    const editor = ui.getByRole('textbox');
    const previousRecognition = SpeechRecognition.current;
    const start = () => fireEvent.touchStart(editor, { touches: [finger] });
    const release = () => fireEvent.touchEnd(editor, { changedTouches: [finger] });

    start(); release();
    expect(document.activeElement).toBe(editor);
    expect(SpeechRecognition.current).toBe(previousRecognition);
    start();
    act(() => vi.advanceTimersByTime(450));
    expect(document.activeElement).not.toBe(editor);
    const recording = SpeechRecognition.current;
    expect(recording).not.toBe(previousRecognition);
    recording.say();
    expect(ui.getByText('from voice')).toBeTruthy();
    release();
    expect(setInput).toHaveBeenCalledWith('from voice');
    expect(send).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(editor);
    expect(recording.abort).toHaveBeenCalledTimes(1);

    start(); release();
    expect(document.activeElement).toBe(editor);
    expect(SpeechRecognition.current).toBe(recording);
  });
});

class SpeechRecognition {
  static current: SpeechRecognition;
  start = vi.fn(() => { SpeechRecognition.current = this; });
  stop = vi.fn();
  abort = vi.fn();
  onresult: ((event: unknown) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  say() {
    act(() => this.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: 'from voice' }, isFinal: false }] }));
  }
}

describe('desktop send button', () => {
  it('dispatches the trimmed draft exactly like Enter', () => {
    const send = vi.fn();
    const ui = render(<ChatComposer draft={draftWith("  Hello there  ")} send={send} />);
    fireEvent.click(ui.getByRole('button', { name: 'Send' }));
    expect(send).toHaveBeenCalledWith('Hello there');
  });

  it('completes the highlighted command before sending', () => {
    let changed = '', sent = '';
    const ui = render(<ChatComposer draft={draftWith("/m", value => { changed = value; })} send={text => { sent = text; }}
      commands={[{ name: 'model', description: 'Choose a model' }]} />);
    fireEvent.click(ui.getByRole('button', { name: 'Send' }));
    expect(sent).toBe('/model');
    expect(changed).toBe('/model');
  });

  it('hides the send button while desktop dictation records', () => {
    vi.stubGlobal('SpeechRecognition', SpeechRecognition);
    const ui = render(<ChatComposer draft={draftWith("x")} send={vi.fn()} />);
    expect(ui.getByRole('button', { name: 'Send' })).toBeTruthy();
    fireEvent.click(ui.getByRole('button', { name: 'Start dictation' }));
    expect(ui.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(ui.queryByRole('button', { name: 'Cancel dictation' })).toBeNull();
  });

  it('keeps a blocked send visible and dimmed while the draft still types', () => {
    // A reconnecting chat stream holds the send but never the composer: the
    // button stays in the DOM with its reason, Enter and clicks send nothing.
    const send = vi.fn();
    const ui = render(<ChatComposer draft={draftWith("hold this")} send={send} sendBlocked blockedLabel="Reconnecting session…" />);
    const button = ui.getByRole('button', { name: 'Send' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('data-tooltip')).toBe('Reconnecting session…');
    fireEvent.click(button);
    const field = ui.getByLabelText('Message') as HTMLTextAreaElement;
    expect(field.disabled).toBe(false);
    fireEvent.change(field, { target: { value: 'still typing' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    expect(field.value).toBe('still typing');
  });

  it('is hidden on touch and while waiting, mirroring Enter being inert there', () => {
    const cleanupCoarse = () => delete (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer;
    (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer = true;
    const coarse = render(<ChatComposer draft={draftWith("x")} send={vi.fn()} />);
    expect(coarse.queryByRole('button', { name: 'Send' })).toBeNull();
    coarse.unmount();
    cleanupCoarse();
    const waiting = render(<ChatComposer draft={draftWith("x")} send={vi.fn()} waiting />);
    expect(waiting.queryByRole('button', { name: 'Send' })).toBeNull();
  });
});

describe('desktop voice input', () => {
  it.each([false, true])('adds desktop dictation to the unsent draft (TUI: %s)', terminal => {
    vi.stubGlobal('SpeechRecognition', SpeechRecognition);
    const setInput = vi.fn(), send = vi.fn();
    const ui = render(<ChatComposer draft={draftWith("Existing draft", setInput)} send={send} terminal={terminal} />);
    fireEvent.click(ui.getByRole('button', { name: 'Start dictation' }));
    const recognition = SpeechRecognition.current;
    expect(recognition.start).toHaveBeenCalledTimes(1);
    recognition.say();
    expect(ui.getByText('from voice')).toBeTruthy();
    fireEvent.click(ui.getByRole('button', { name: 'Stop dictation' }));
    expect(recognition.stop).toHaveBeenCalledTimes(1);
    expect(setInput).toHaveBeenCalledWith('Existing draft from voice');
    expect(send).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(ui.getByRole('textbox', { name: 'Message' }));
  });

  it('discards desktop dictation on waiting or unmount', () => {
    vi.stubGlobal('SpeechRecognition', SpeechRecognition);
    const setInput = vi.fn(), send = vi.fn();
    const composer = (waiting = false) => <ChatComposer draft={draftWith("Keep this draft", setInput)} send={send} waiting={waiting} />;
    const ui = render(composer());
    const start = () => {
      fireEvent.click(ui.getByRole('button', { name: 'Start dictation' }));
      SpeechRecognition.current.say();
      return SpeechRecognition.current;
    };
    const waiting = start();
    ui.rerender(composer(true));
    expect(waiting.abort).toHaveBeenCalledTimes(1);
    expect(ui.queryByRole('button', { name: /dictation/ })).toBeNull();
    ui.rerender(composer());
    const unmounted = start();
    ui.unmount();
    expect(unmounted.abort).toHaveBeenCalledTimes(1);
    expect(setInput).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('lets the browser decide whether dictation is available on HTTP', () => {
    vi.stubGlobal('isSecureContext', false);
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', SpeechRecognition);
    const ui = render(<ChatComposer draft={draftWith("")} send={vi.fn()} />);
    fireEvent.click(ui.getByRole('button', { name: 'Start dictation' }));
    expect(ui.getByRole('button', { name: 'Stop dictation' })).toBeTruthy();
    expect(SpeechRecognition.current.start).toHaveBeenCalledTimes(1);
  });

  it('shows the unsupported and permission hints without blocking typing', () => {
    vi.stubGlobal('SpeechRecognition', undefined);
    vi.stubGlobal('webkitSpeechRecognition', undefined);
    const ui = render(<ChatComposer draft={draftWith("")} send={vi.fn()} />);
    const start = ui.getByRole('button', { name: 'Start dictation' });
    fireEvent.click(start);
    expect(ui.getByRole('alert').textContent).toMatch(/not supported/i);
    vi.stubGlobal('SpeechRecognition', SpeechRecognition);
    fireEvent.click(start);
    act(() => SpeechRecognition.current.onerror?.({ error: 'not-allowed' }));
    expect(ui.getByRole('alert').textContent).toMatch(/access was denied/i);
    expect(ui.getByRole('textbox', { name: 'Message' }).hasAttribute('readonly')).toBe(false);
  });
});

function render(ui) { return baseRender(ui, { wrapper: LangProvider }); }
