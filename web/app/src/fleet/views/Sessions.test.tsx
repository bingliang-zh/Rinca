import { LangProvider } from '../../i18n/i18n';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as baseRender, waitFor } from '@testing-library/react';
import Sessions from './Sessions';
const remove = vi.hoisted(() => vi.fn());
const openDeviceSession = vi.hoisted(() => vi.fn());
/* Mutable so individual tests can seed their own devices and sessions. */
const board = vi.hoisted(() => ({ lanes: [] as { id: string; name: string; online: boolean; loading: boolean; error: string; sessions: unknown[] }[] }));
vi.mock('../sessions', () => ({ useSessions: () => ({ loaded: true, remove, openDeviceSession }) }));
vi.mock('../useBoardDevices', () => ({ default: () => ({ loaded: true, error: '', reload: vi.fn(), lanes: board.lanes }) }));
const seed = (lanes: { id: string; name: string; sessions: unknown[] }[]) => {
  board.lanes = lanes.map(({ id, name, sessions }) => ({ id, name, online: true, loading: false, error: '', sessions }));
};
const numbered = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => ({
  id: `s${offset + index}`, title: `Session ${offset + index}`, status: 'idle', updatedAt: Date.now() - (offset + index) * 60000,
}));
/* Ids as Pi reports them: long, and unrelated to the title. */
const uuidy = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => ({
  id: `01a27de1-3dbe-7550-b59d-061a2c4c58${String(offset + index).padStart(2, '0')}`,
  title: `Session ${offset + index}`, status: 'idle', updatedAt: Date.now() - (offset + index) * 60000,
}));
afterEach(() => {
  cleanup(); remove.mockReset(); openDeviceSession.mockClear();
  seed([{ id: 'a', name: 'Laptop', sessions: numbered(1) }, { id: 'b', name: 'Server', sessions: numbered(1, 1) }]);
});
seed([{ id: 'a', name: 'Laptop', sessions: numbered(1) }, { id: 'b', name: 'Server', sessions: numbered(1, 1) }]);

const group = (ui: { container: HTMLElement }, name: string) =>
  ui.container.querySelector<HTMLElement>(`[data-session-group][aria-label="${name}"]`);
const rows = (ui: { container: HTMLElement }, name: string) =>
  [...(group(ui, name)?.querySelectorAll('[data-session-open] > span:first-child') ?? [])].map(node => node.textContent);
const pager = (ui: { container: HTMLElement }, name: string) =>
  group(ui, name)?.querySelector('[data-usage-pager]') ?? null;
const page = (ui: { container: HTMLElement }, name: string) =>
  rows(ui, name).map(title => Number(title?.replace('Session ', '')));
const button = (ui: { container: HTMLElement }, name: string, label: string) =>
  [...(group(ui, name)?.querySelectorAll<HTMLButtonElement>('[data-usage-pager] button') ?? [])]
    .find(node => node.textContent === label);
const next = (ui: { container: HTMLElement }, name: string) => button(ui, name, 'Next ›')!;
const prev = (ui: { container: HTMLElement }, name: string) => button(ui, name, '‹ Prev')!;

function render(ui) { return baseRender(ui, { wrapper: LangProvider }); }

it('keeps device groups, metadata, filtering and opening independent from deletion', () => {
  const ui = render(<Sessions paneId="pane" query="Session 1" />);
  const card = ui.getByRole('button', { name: /^Session 1 idle/ });
  expect(ui.getByRole('region', { name: 'Server' }).textContent).toContain('Session 1');
  expect(ui.container.textContent).not.toContain('Session 0');
  fireEvent.click(card);
  expect(openDeviceSession).toHaveBeenCalledWith('b', expect.objectContaining({ id: 's1' }), 'pane');
});
/* The id is the only handle a user has when they copied it from a log or a
   pane, so the filter matches it and the row carries it. */
it('finds a session by its id and carries the id on the row', () => {
  seed([{ id: 'a', name: 'Laptop', sessions: uuidy(3) }]);
  const ui = render(<Sessions paneId="pane" query="061a2c4c5801" />);
  expect(rows(ui, 'Laptop')).toEqual(['Session 1']);
  const hint = ui.container.querySelector('[data-session-id]');
  expect(hint?.textContent).toBe('01a27de1-3dbe-7550-b59d-061a2c4c5801');
  // The hint is decorative: it must not leak into the open button's name.
  expect(hint?.getAttribute('aria-hidden')).toBe('true');
  expect(ui.getByRole('button', { name: /^Session 1 idle/ })).toBeTruthy();
});
it('filters ids case-insensitively and drops devices without a match', () => {
  seed([{ id: 'a', name: 'Laptop', sessions: uuidy(2) }, { id: 'b', name: 'Server', sessions: uuidy(2, 10) }]);
  const ui = render(<Sessions paneId="pane" query="4C5801" />);
  expect(rows(ui, 'Laptop')).toEqual(['Session 1']);
  expect(group(ui, 'Server')).toBeNull();
});
it('keeps the empty hint inside the full-height list region', () => {
  const setView = vi.fn();
  const ui = render(<Sessions paneId="pane" query="no matching session" setView={setView} />);
  const list = ui.container.querySelector('[data-session-list]');
  expect(list?.textContent).toContain('No sessions found. Create new session in');
  fireEvent.click(ui.getByRole('button', { name: 'Devices' }));
  expect(setView).toHaveBeenCalledWith('pane', 'devices');
});
it('hides the pager while every device list fits on one page', () => {
  const ui = render(<Sessions paneId="pane" />);
  expect(ui.container.querySelectorAll('[data-session-row]')).toHaveLength(2);
  expect(ui.container.querySelectorAll('[data-usage-pager]')).toHaveLength(0);
});
it('confirms deletion, keeps failures retryable and never opens a chat from Delete', async () => {
  remove.mockRejectedValueOnce(new Error('Runtime unavailable')).mockResolvedValueOnce(undefined);
  const ui = render(<Sessions paneId="pane" />);
  fireEvent.click(ui.getByRole('button', { name: 'Delete session: Session 1' }));
  expect(ui.getByRole('dialog').textContent).toContain('Delete session: "Session 1"?');
  expect(ui.queryByRole('button', { name: 'Cancel', exact: true })).toBeNull();
  fireEvent.keyDown(document.activeElement, { key: 'Escape' });
  await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(ui.getByRole('button', { name: 'Delete session: Session 1' }));
  fireEvent.click(document.querySelector('.MuiBackdrop-root'));
  await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(ui.getByRole('button', { name: 'Delete session: Session 1' }));
  fireEvent.click(ui.getByRole('button', { name: 'Delete', exact: true }));
  await waitFor(() => expect(ui.getByRole('alert').textContent).toBe('Runtime unavailable'));
  fireEvent.click(ui.getByRole('button', { name: 'Delete', exact: true }));
  await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  expect(remove).toHaveBeenLastCalledWith('s1', 'b');
  expect(openDeviceSession).not.toHaveBeenCalled();
});

/* Edge case: one device only — its own list still paginates, ten per page. */
it('paginates a single device list at ten per page', () => {
  seed([{ id: 'a', name: 'Laptop', sessions: numbered(45) }]);
  const ui = render(<Sessions paneId="pane" />);
  expect(rows(ui, 'Laptop')).toHaveLength(10);
  expect(page(ui, 'Laptop')).toEqual([...Array(10).keys()]);
  expect(pager(ui, 'Laptop')?.textContent).toContain('5');
  for (let pageIndex = 1; pageIndex < 5; pageIndex++) fireEvent.click(next(ui, 'Laptop'));
  expect(page(ui, 'Laptop')).toEqual([40, 41, 42, 43, 44]);
  expect(next(ui, 'Laptop')).toHaveProperty('disabled', true);
  expect(prev(ui, 'Laptop')).toHaveProperty('disabled', false);
});

/* Edge case: several devices — each list pages on its own. */
it('paginates each device list independently', () => {
  seed([{ id: 'a', name: 'Laptop', sessions: numbered(45) }, { id: 'b', name: 'Server', sessions: numbered(45, 100) }]);
  const ui = render(<Sessions paneId="pane" />);
  expect(ui.container.querySelectorAll('[data-usage-pager]')).toHaveLength(2);
  expect(rows(ui, 'Laptop')).toHaveLength(10);
  expect(rows(ui, 'Server')).toHaveLength(10);
  // Turn Laptop's page without touching Server's.
  fireEvent.click(next(ui, 'Laptop'));
  expect(page(ui, 'Laptop')).toEqual([...Array(10).keys()].map(i => i + 10));
  expect(page(ui, 'Server')).toEqual([...Array(10).keys()].map(i => i + 100));
  expect(pager(ui, 'Server')?.textContent).toContain('5');
});

/* Edge case: a device drops to a single page — its pager disappears. */
it('hides a device pager once its list fits on one page after search', () => {
  seed([{ id: 'a', name: 'Laptop', sessions: numbered(45) }, { id: 'b', name: 'Server', sessions: numbered(45, 100) }]);
  const ui = render(<Sessions paneId="pane" />);
  fireEvent.click(next(ui, 'Laptop'));
  expect(rows(ui, 'Laptop')).toHaveLength(10);
  ui.rerender(<Sessions paneId="pane" query="Session 44" />);
  // A narrowed search leaves a single page; the stale page resets to 1.
  expect(rows(ui, 'Laptop')).toEqual(['Session 44']);
  expect(pager(ui, 'Laptop')).toBeNull();
  expect(pager(ui, 'Server')).toBeNull();
});
