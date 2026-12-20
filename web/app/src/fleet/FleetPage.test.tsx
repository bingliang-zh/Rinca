// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { TooltipLayer } from '@hub/shared';
import { LangProvider } from '../i18n/i18n';
import { FleetPage } from '../FleetPage';
import type { WorkspaceBindings } from './replyTargets';
const state = vi.hoisted(() => ({ items: [{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }], dirty: false,
  failCreate: false, failDelete: false, failRename: false, failReorder: false, watch: vi.fn(), replies: vi.fn(), sound: vi.fn() }));
vi.mock('./App', async () => {
  const { useLayoutEffect } = await import('react');
  return { default: ({ workspaceId, pendingRef, onPaneBindings }: { workspaceId: string; pendingRef: { current: () => boolean };
    onPaneBindings: (workspace: string, panes: WorkspaceBindings) => void }) => {
    useLayoutEffect(() => onPaneBindings(workspaceId, new Map([['pane', { device: 'device', session: workspaceId }]])), [workspaceId, onPaneBindings]);
    pendingRef.current = () => state.dirty; return <div>Layout {workspaceId}</div>;
  } };
});
vi.mock('./realtime', async importOriginal => ({ ...await importOriginal<typeof import('./realtime')>(),
  fleetRealtime: () => ({ watchNotice: (...args: unknown[]) => { state.replies(...args); return () => {}; } }) }));
vi.mock('../replySound', () => ({ playReplySound: state.sound, useReplySoundActivation: () => {} }));
vi.mock('./Theme', () => ({ ThemeProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./api', () => ({
  layoutUrl: (name: string) => `/api/fleet/${name}`,
  useWorkspaceToken: () => {}, watchWorkspace: (...args: unknown[]) => { state.watch(...args); return () => {}; },
  getJSON: async () => ({ workspaces: state.items, defaultId: state.items[0]?.id ?? '' }),
  postJSON: async (_url, body) => {
    if (body?.targetId) {
      if (state.failReorder) throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return { id: body.targetId };
    }
    if (state.failCreate) throw Object.assign(new Error('HTTP 500'), { status: 500 });
    const id = body?.copyFrom ? 'd' : 'c', name = body?.copyFrom ? 'Nari copy' : 'Nari';
    state.items = [...state.items, { id, name }];
    return { id, name };
  }, patchJSON: async () => { if (state.failRename) throw Object.assign(new Error('HTTP 409'), { status: 409 }); },
  deleteJSON: async url => { if (state.failDelete) throw Object.assign(new Error('HTTP 500'), { status: 500 });
    const id = decodeURIComponent(String(url).split('/').at(-1)!); state.items = state.items.filter(item => item.id !== id); },
}));
function Location() { const location = useLocation(); return <output>{location.search}</output>; }
beforeEach(() => { state.items = [{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }];
  state.dirty = false; state.failCreate = false; state.failDelete = false;
  state.failRename = false; state.failReorder = false; });
afterEach(() => { cleanup(); state.watch.mockClear(); state.replies.mockClear(); state.sound.mockClear(); vi.restoreAllMocks(); });

it('marks a background workspace, deduplicates the chime, and dismisses the mark without changing tabs', async () => {
  const ui = render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /></LangProvider></MemoryRouter>);
  await ui.findByText('Layout a');
  fireEvent.click(ui.getByRole('button', { name: 'Maria' }));
  await ui.findByText('Layout b');
  const [topic, listener] = state.replies.mock.lastCall!;
  expect(topic).toEqual({ kind: 'replies' });
  const reply = { type: 'reply.completed', device: 'device', session: 'a', completionId: 'reply' };
  act(() => { listener.event({ ...reply, device: 'wrong-device' }); listener.event(reply); listener.event(reply); });
  const badge = ui.getByRole('button', { name: 'Dismiss new Pi reply in Yagi' });
  expect(state.sound).toHaveBeenCalledTimes(1);
  fireEvent.click(badge);
  expect(ui.queryByRole('button', { name: 'Dismiss new Pi reply in Yagi' })).toBeNull();
  expect(ui.getByText('Layout b')).toBeTruthy();
});
it('blocks the workspace tabs and canvas and closes confirmations while reconnecting', async () => {
  const ui = render(<MemoryRouter initialEntries={['/fleet']}><LangProvider><TooltipLayer /><FleetPage token="x" /></LangProvider></MemoryRouter>);
  const layout = await ui.findByText('Layout a');
  const tab = ui.getByRole('button', { name: 'Maria' });
  fireEvent.click(ui.getByRole('button', { name: 'Delete workspace' }));
  expect(await ui.findByRole('dialog')).toBeTruthy();
  const [, disconnected, ready] = state.watch.mock.lastCall!;
  act(() => disconnected({ status: 503, code: 'connection_lost' }));
  expect(ui.queryByRole('dialog')).toBeNull();
  const label = 'Reconnecting to Hub…';
  const indicator = ui.getByRole('status', { name: label });
  expect(ui.queryByText(label)).toBeNull();
  fireEvent.mouseOver(indicator);
  expect(ui.getByRole('tooltip').textContent).toBe(label);
  expect(ui.getByText('Layout a')).toBe(layout);
  expect(tab.closest('[inert]')?.contains(layout)).toBe(true);
  act(() => ready());
  expect(ui.queryByRole('status', { name: label })).toBeNull();
  expect(tab.closest('[inert]')).toBeNull();
});
it('resolves the default URL and protects unsaved changes while switching', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const ui = render(<MemoryRouter initialEntries={['/fleet']}><LangProvider><FleetPage token="x" /><Location /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=a'));
  state.dirty = true;
  fireEvent.click(ui.getByRole('button', { name: 'Maria' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(ui.getByText('Layout a')).toBeTruthy();
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=a'));
  state.dirty = false;
  fireEvent.click(ui.getByRole('button', { name: 'Maria' }));
  await waitFor(() => expect(ui.getByText('Layout b')).toBeTruthy());
  expect(ui.getByRole('status').textContent).toBe('?workspace=b');
});
it('blocks browser history navigation out of Fleet while a layout is unsaved', async () => {
  window.history.replaceState({ idx: 2 }, '', '/app/fleet?workspace=a');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const go = vi.spyOn(window.history, 'go').mockImplementation(() => {});
  render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(document.body.textContent).toContain('Layout a'));
  state.dirty = true;
  window.history.replaceState({ idx: 1 }, '', '/app/chat');
  window.dispatchEvent(new PopStateEvent('popstate', { state: { idx: 1 } }));
  expect(confirm).toHaveBeenCalled(); expect(go).toHaveBeenCalledWith(1);
});

it('reverts a staged tab order when the server rejects the reorder', async () => {
  state.failReorder = true;
  const ui = render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  const source = ui.getByText('Yagi').closest('[data-workspace-tab]')!;
  const target = ui.getByText('Maria').closest('[data-workspace-tab]')!;
  const transfer = { setData: vi.fn(), getData: () => 'a', effectAllowed: 'move', dropEffect: 'move' };
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'clientX', { value: 80 });
  Object.defineProperty(drop, 'dataTransfer', { value: transfer });
  fireEvent.dragStart(source, { dataTransfer: transfer });
  fireEvent(target, drop);
  await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  expect([...ui.baseElement.querySelectorAll('[data-workspace-tab]')].map(item => item.getAttribute('data-workspace-tab'))).toEqual(['a', 'b']);
});

it('reverts staged create, rename and delete when their requests fail', async () => {
  state.failCreate = true;
  const ui = render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'New' }));
  await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  expect(ui.queryByText('New workspace')).toBeNull();
  expect(ui.getByText('Layout a')).toBeTruthy();
  state.failCreate = false; state.failRename = true;
  fireEvent.click(ui.getByRole('button', { name: 'Yagi' }));
  const input = ui.getByRole('textbox', { name: 'Workspace name' });
  fireEvent.change(input, { target: { value: 'Nari' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  expect(ui.getByRole('button', { name: 'Yagi' })).toBeTruthy();
  state.failRename = false; state.failDelete = true;
  fireEvent.click(ui.getByRole('button', { name: 'Delete workspace' }));
  await waitFor(() => expect(ui.getByRole('dialog')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(ui.getByRole('alert')).toBeTruthy());
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  expect(ui.getByRole('button', { name: 'Yagi' })).toBeTruthy();
});

it('creates a blank workspace and duplicates the active layout', async () => {
  state.items = [{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }];
  const ui = render(<MemoryRouter initialEntries={['/fleet']}><LangProvider><FleetPage token="x" /><Location /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'New' }));
  await waitFor(() => expect(ui.getByText('Layout c')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=c'));
  fireEvent.click(ui.getByRole('button', { name: 'Duplicate' }));
  await waitFor(() => expect(ui.getByText('Layout d')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=d'));
});

it('switches to the adjacent workspace after deleting the active one', async () => {
  state.items = [{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }, { id: 'c', name: 'Nari' }];
  const ui = render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /><Location /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'Delete workspace' }));
  await waitFor(() => expect(ui.getByRole('dialog')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(ui.getByText('Layout b')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=b'));
  expect(ui.queryByRole('button', { name: 'Yagi' })).toBeNull();
});

it('deletes the last workspace through DoubleConfirmDialog and recreates it', async () => {
  state.items = [{ id: 'a', name: 'Yagi' }];
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const ui = render(<MemoryRouter initialEntries={['/fleet?workspace=a']}><LangProvider><FleetPage token="x" /><Location /></LangProvider></MemoryRouter>);
  await waitFor(() => expect(ui.getByText('Layout a')).toBeTruthy());
  fireEvent.click(ui.getByRole('button', { name: 'Delete workspace' }));
  expect(confirm).not.toHaveBeenCalled();
  await waitFor(() => expect(ui.getByRole('dialog')).toBeTruthy());
  const confirmButton = ui.getByRole('button', { name: 'Delete' });
  fireEvent.mouseDown(confirmButton);
  fireEvent.mouseUp(confirmButton);
  fireEvent.click(confirmButton);
  await waitFor(() => expect(state.items).toEqual([]));
  await waitFor(() => expect(ui.getByText('No workspaces yet.')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe(''));
  fireEvent.click(ui.getByRole('button', { name: '+ create' }));
  await waitFor(() => expect(ui.getByText('Layout c')).toBeTruthy());
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('?workspace=c'));
});
