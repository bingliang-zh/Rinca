// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TooltipLayer } from '@hub/shared';
import { LangProvider } from '../../i18n/i18n';
import PiTerminal from './PiTerminal';

const state = vi.hoisted(() => ({ watch: vi.fn(), input: vi.fn(), onData: null as any, finishWrite: null as any }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  cols = 80; rows = 24; loadAddon() {} open() {} focus() {} dispose() {} reset() {} write(_text: string, done: () => void) { state.finishWrite = done; }
  onData(fn: any) { state.onData = fn; return { dispose() {} }; }
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('../../harness/api', () => ({ agentApi: () => ({ watchTerminal: state.watch, terminalInput: state.input, terminalResize: vi.fn() }) }));
vi.mock('../api', () => ({ authToken: () => '', runtimeId: () => 'device', runtimeRequestId: (id: string) => id }));
afterEach(() => { cleanup(); state.watch.mockReset(); state.input.mockReset(); vi.unstubAllGlobals(); });
it('explains an unavailable terminal endpoint rather than claiming a disconnect', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  state.watch.mockImplementation((_id, _resume, _output, end) => { queueMicrotask(() => end({ status: 404 })); return () => {}; });
  render(<LangProvider><TooltipLayer /><PiTerminal session="session" /></LangProvider>);
  const indicator = await screen.findByRole('status', { name: 'Pi terminal unavailable' });
  expect(screen.queryByText('Pi terminal unavailable')).toBeNull();
  fireEvent.mouseOver(indicator);
  expect(screen.getByRole('tooltip').textContent).toBe('Pi terminal unavailable');
});
it('does not replay queued input after a disconnect and warns when a sent input fails', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let ready: any, end: any, fail: any, output: any;
  state.watch.mockImplementation((_id, _resume, _output, disconnect, connected) => {
    output = _output; ready = connected; end = () => disconnect({ status: 503, code: 'terminal_backpressure' }); return () => {};
  });
  state.input.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  render(<LangProvider><PiTerminal session="session" /></LangProvider>);
  act(() => { ready(); output({ type: 'terminal', cursor: 0, stream: 'stream', data: '', reset: false, replayComplete: true }, () => {}); });
  act(() => { state.onData('first'); state.onData('queued'); });
  await act(async () => { end(); await Promise.resolve(); });
  expect(screen.getByRole('status', { name: 'Terminal output backlog' })).toBeTruthy();
  await act(async () => { fail(Error('network')); await Promise.resolve(); });
  expect(state.input).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/outcome is unknown/i)).toBeTruthy();
});

it('keeps the terminal covered until the replay marker is applied', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let ready: any, output: any;
  state.watch.mockImplementation((_id, _resume, onOutput, _end, onReady) => { output = onOutput; ready = onReady; return () => {}; });
  render(<LangProvider><PiTerminal session="session" /></LangProvider>);
  act(() => ready());
  expect(screen.getByRole('status', { name: 'Connecting to Pi…' })).toBeTruthy();
  act(() => { output({ type: 'terminal', cursor: 1, stream: 's', data: 'x', reset: false }, () => {}); output({ type: 'terminal', cursor: 1, stream: 's', data: '', reset: false, replayComplete: true }, () => {}); });
  expect(screen.getByRole('status')).toBeTruthy();
  act(() => state.finishWrite());
  expect(screen.queryByRole('status')).toBeNull();
});
