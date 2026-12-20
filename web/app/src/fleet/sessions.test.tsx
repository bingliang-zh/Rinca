// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { SessionsProvider, useSessions, metaFor } from './sessions';
const api = vi.hoisted(() => ({ sessions: vi.fn(), remove: vi.fn() }));
vi.mock('../harness/api', () => ({ agentApi: () => api }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
function Controls() {
  const { sessions, remove, reload } = useSessions();
  return <><output>{sessions.length}</output><button onClick={() => void remove('one').catch(() => {})}>Delete</button><button onClick={reload}>Reload</button></>;
}
it('publishes only successful deletes and ignores stale list responses afterward', async () => {
  api.sessions.mockResolvedValue([{ id: 'one', title: 'A session' }]);
  api.remove.mockRejectedValueOnce(new Error('Failed')).mockResolvedValueOnce({ ok: true });
  const onRemoved = vi.fn(), ui = render(<SessionsProvider onRemoved={onRemoved} selectRuntime={() => {}} startSession={async () => {}} openDeviceSession={() => {}}><Controls /></SessionsProvider>);
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('1'));
  fireEvent.click(ui.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledTimes(1));
  expect(ui.getByRole('status').textContent).toBe('1'); expect(onRemoved).not.toHaveBeenCalled();
  fireEvent.click(ui.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('0'));
  expect(onRemoved).toHaveBeenCalledWith('one', 'legacy-default');
  fireEvent.click(ui.getByRole('button', { name: 'Reload' }));
  await waitFor(() => expect(api.sessions).toHaveBeenCalledTimes(2));
  expect(ui.getByRole('status').textContent).toBe('0');
});

it('keeps metadata for identical session IDs on separate devices', () => {
  const states = { 'a|same': { title: 'A', status: 'idle' }, 'b|same': { title: 'B', status: 'running' } };
  expect(metaFor(states, 'same', 'New', 'a').title).toBe('A');
  expect(metaFor(states, 'same', 'New', 'b').title).toBe('B');
});

function Stream() {
  const { sessions, byId, updateSession } = useSessions();
  return <><output data-testid="list">{sessions.map(session => session.title).join(',')}</output>
    <output data-testid="cache">{JSON.stringify(Object.fromEntries(Object.entries(byId).map(([key, state]) => [key, state.title ?? ''])))}</output>
    <button onClick={() => updateSession('one', { id: 'one', title: '', status: 'working', updatedAt: Date.now(), queue: [], compact: '', autoRename: { enabled: false, turns: 0, checking: false }, needsRecovery: false, interrupted: false, budget: { usedTokens: 0, elapsedMs: 0 } })}>Stream</button></>;
}

it('an empty title from a live snapshot never erases the titled list or cache entry', async () => {
  api.sessions.mockResolvedValue([{ id: 'one', title: 'Fleet 架构对齐', status: 'idle' }]);
  const knownSessions = new Map();
  const ui = render(<SessionsProvider knownSessions={knownSessions} selectRuntime={() => {}} startSession={async () => {}} openDeviceSession={() => {}}><Stream /></SessionsProvider>);
  await waitFor(() => expect(ui.getByTestId('list').textContent).toBe('Fleet 架构对齐'));
  fireEvent.click(ui.getByRole('button', { name: 'Stream' }));
  await waitFor(() => expect(ui.getByTestId('list').textContent).toBe('Fleet 架构对齐'));
  expect(JSON.parse(ui.getByTestId('cache').textContent)['legacy-default|one']).toBe('Fleet 架构对齐');
});
