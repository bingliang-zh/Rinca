// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { LangProvider } from '../i18n/i18n';
import App from './App';
const calls = vi.hoisted(() => ({ create: vi.fn(), runtimes: [], select: vi.fn(), error: null as string | null, errorStatus: null as number | null }));
vi.mock('../harness/api', () => ({ agentApi: (_, runtime) => {
  calls.runtimes.push(runtime);
  return { sessions: async () => [], create: () => calls.create(runtime) };
} }));
vi.mock('./useSyncedLayout', () => ({ default: url => {
  const [value, setValue] = useState(url.endsWith('devices-order') ? { ids: [] } : { type: 'split', id: 'root', dir: 'h', ratio: .5,
    a: { type: 'pane', id: 'first', view: 'devices' },
    b: { type: 'pane', id: 'second', view: 'rich', session: 'old', runtime: 'current' } });
  return { value, setValue, error: calls.error, errorStatus: calls.errorStatus };
} }));
vi.mock('./useStoredLayout', () => ({ default: () => ({ value: { ids: [] }, setValue: () => {} }) }));
vi.mock('./useRuntimeSelection', () => ({ default: () => {
  const [runtime, setRuntime] = useState('current');
  return [runtime, value => { calls.select(value); setRuntime(value); }];
} }));
vi.mock('./views/Devices', async () => {
  const { useSessions } = await import('./sessions');
  return { default: () => {
    const { startSession, openDeviceSession } = useSessions();
    const [error, setError] = useState('');
    return <><button onClick={() => startSession('other', 'second').catch(e => setError(e.message))}>Create</button><button onClick={() => openDeviceSession('other', { id: 'existing', title: 'Existing', status: 'idle' }, 'first')}>Open</button><button onClick={() => openDeviceSession('other', { id: 'old', title: 'Same', status: 'idle' }, 'first')}>Open same ID</button><output>{error}</output></>;
  } };
});
vi.mock('./SplitWorkspace', async () => {
  const { default: Devices } = await import('./views/Devices');
  const SplitWorkspace = ({ tree, notice, preparing }: { tree: unknown; notice: React.ReactNode; preparing: Record<string, { runtime: string; error?: string }> }) => (
    <>
      {notice}
    <Devices preparing={preparing} />
    {Object.values(preparing ?? {}).map((prepare: { runtime: string; error?: string }, index: number) => <output key={index}>
      {prepare.runtime}{prepare.error && `|${prepare.error}`}
    </output>)}
      <pre>{JSON.stringify(tree)}</pre>
    </>
  );
  return { default: SplitWorkspace };
});
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
afterEach(() => { cleanup(); vi.clearAllMocks(); calls.runtimes.length = 0; calls.error = null; calls.errorStatus = null; });
it('creates on the explicit device after showing a ready-state placeholder', async () => {
  calls.create.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ state: { id: 'new-id' } });
  const ui = render(<LangProvider><App token="test" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect([...ui.container.querySelectorAll('output')].at(-1)?.textContent).toBe('other|Offline'));
  expect(calls.select).not.toHaveBeenCalled();
  const failedTree = JSON.parse(ui.container.querySelector('pre').textContent);
  expect(failedTree.b).toMatchObject({ id: 'second', view: 'rich', session: 'old', runtime: 'current' });
  fireEvent.click(ui.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(calls.select).toHaveBeenCalledWith('other'));
  await waitFor(() => expect([...ui.container.querySelectorAll('output')].some(output => output.textContent?.includes('other|Offline'))).toBe(false));
  const tree = JSON.parse(ui.container.querySelector('pre').textContent);
  expect(tree.b).toMatchObject({ id: 'second', view: 'rich', session: 'new-id' });
  expect(tree.a).toMatchObject({ id: 'first', view: 'devices' });
  expect(calls.create).toHaveBeenLastCalledWith('other');
});

it('opens an existing card on its owning runtime without changing another leaf', async () => {
  const ui = render(<LangProvider><App token="test" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Open' }));
  await waitFor(() => expect(calls.select).toHaveBeenCalledWith('other'));
  const tree = JSON.parse(ui.container.querySelector('pre').textContent);
  expect(tree.a).toMatchObject({ view: 'rich', session: 'existing', runtime: 'other' });
  expect(tree.b).toMatchObject({ view: 'rich', session: 'old', runtime: 'current' });
  expect(calls.create).not.toHaveBeenCalled();
});

it('does not confuse identical session IDs on different devices', async () => {
  const ui = render(<LangProvider><App token="test" /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Open same ID' }));
  await waitFor(() => expect(calls.select).toHaveBeenCalledWith('other'));
  const tree = JSON.parse(ui.container.querySelector('pre').textContent);
  expect([tree.a, tree.b].map(({ session, runtime }) => ({ session, runtime }))).toEqual([
    { session: 'old', runtime: 'other' }, { session: 'old', runtime: 'current' },
  ]);
});

it('explains how to reduce an oversized layout without hiding other errors', () => {
  calls.error = 'Layout not saved: HTTP 413'; calls.errorStatus = 413;
  const ui = render(<LangProvider><App token="test" /></LangProvider>);
  expect(ui.getByRole('alert').textContent).toMatch(/too large.*panes.*history/i);
  calls.error = 'Layout not saved: HTTP 500'; calls.errorStatus = 500;
  ui.rerender(<LangProvider><App token="test" /></LangProvider>);
  expect(ui.getByRole('alert').textContent).toContain('HTTP 500');
});
