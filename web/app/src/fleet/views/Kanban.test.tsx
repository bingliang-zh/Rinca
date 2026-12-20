// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { LangProvider } from '../../i18n/i18n';
import Kanban from './Kanban';
const openDeviceSession = vi.hoisted(() => vi.fn());
const kanbanMove = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../sessions', () => ({ useSessions: () => ({ openDeviceSession }) }));
vi.mock('../../harness/api', () => ({ agentApi: () => ({ kanbanMove }) }));
vi.mock('../api', () => ({ authToken: () => 'token' }));
vi.mock('../useBoardDevices', () => ({ default: () => ({ loaded: true, reload: vi.fn(), lanes: [
  { id: 'a', name: 'Laptop', online: true, sessions: [
    { id: 'done-1', title: 'Laptop task', status: 'idle', kanban: 'done' },
    { id: 'todo-1', title: 'Waiting for review', status: 'idle', kanban: 'todo' },
    { id: 'lease-1', title: 'Busy on device', status: 'idle', kanban: 'running' },
    { id: 'unclassified', title: 'No verdict yet', status: 'idle' },
  ] },
  { id: 'b', name: 'Server', online: true, sessions: [{ id: 'done-2', title: 'Server task', status: 'idle', kanban: 'done' }] },
  { id: 'c', name: 'Offline PC', online: false, sessions: [] },
  { id: 'd', name: 'Busy', online: true, sessions: [
    ...Array.from({ length: 12 }, (_, i) => ({ id: `done-${i}`, title: `Done ${i}`, status: 'idle', kanban: 'done' as const })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `todo-${i}`, title: `Idle ${i}`, status: 'idle', kanban: 'todo' as const })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `run-${i}`, title: `Run ${i}`, status: 'idle', kanban: 'running' as const })),
  ] },
] }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('maps the device-resolved enum straight into the three columns', () => {
  const ui = render(<LangProvider><Kanban paneId="board" /></LangProvider>);
  expect(ui.container.querySelectorAll('[data-device-lane]')).toHaveLength(4);
  expect(ui.getAllByRole('heading', { level: 2 }).map(el => el.textContent)).toEqual(['Todo / Pending', 'In progress', 'Finished']);
  const laptop = ui.getByRole('region', { name: 'Laptop' });
  expect(laptop.querySelector('[aria-label="Finished"]')?.textContent).toContain('Laptop task');
  expect(laptop.querySelector('[aria-label="In progress"]')?.textContent).toContain('Busy on device');
  // A session the device never classified defaults to Todo without local judging.
  expect(laptop.querySelector('[aria-label="Todo / Pending"]')?.textContent).toContain('Waiting for review');
  expect(laptop.querySelector('[aria-label="Todo / Pending"]')?.textContent).toContain('No verdict yet');
  expect(laptop.textContent).not.toContain('Server task');
  fireEvent.click(ui.getByRole('button', { name: 'Server task' }));
  expect(openDeviceSession).toHaveBeenCalledWith('b', expect.objectContaining({ id: 'done-2' }), 'board');
});

it('renders In progress as read-only and the judgment columns as drag sources', () => {
  const ui = render(<LangProvider><Kanban paneId="board" /></LangProvider>);
  const busy = ui.getByRole('region', { name: 'Busy' });
  for (const [column, draggable] of [['todo', true], ['running', false], ['done', true]] as const) {
    const cards = [...busy.querySelectorAll(`[data-board-column][data-column="${column}"] [data-board-session]`)];
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.every(card => (card as HTMLElement).draggable === draggable)).toBe(true);
  }
});

it('moves a card across judgment columns optimistically and asks the device to persist', () => {
  const ui = render(<LangProvider><Kanban paneId="board" /></LangProvider>);
  const busy = ui.getByRole('region', { name: 'Busy' });
  const card = [...busy.querySelectorAll('[data-board-column][data-column="todo"] [data-board-session]')]
    .find(el => el.textContent?.includes('Idle 9'))!;
  const finished = busy.querySelector('[data-board-column][data-column="done"]')!;
  const beforeCard = [...finished.querySelectorAll('[data-board-session]')].find(el => el.textContent?.includes('Done 2'))!;
  const data = new Map<string, string>([['text/kanban-card', JSON.stringify({ id: 'todo-9', from: 'todo' })]]);
  const transfer = { types: ['text/kanban-card'], getData: (type: string) => data.get(type) ?? '', setData: () => {} };
  fireEvent.drop(beforeCard, { dataTransfer: transfer });
  expect(kanbanMove).toHaveBeenCalledWith('todo-9', 'done', 'done-2');
  // The card is out of Todo and into Finished before any echo arrives.
  expect(busy.querySelector('[data-board-column][data-column="todo"]')?.textContent).not.toContain('Idle 9');
  expect(finished.textContent).toContain('Idle 9');
});

it('truncates overflowing columns to the recent six and toggles the full list with a chevron', () => {
  const ui = render(<LangProvider><Kanban paneId="board" /></LangProvider>);
  const busy = ui.getByRole('region', { name: 'Busy' });
  for (const column of ['todo', 'running', 'done']) {
    expect(busy.querySelectorAll(`[data-board-column][data-column="${column}"] [data-board-session]`)).toHaveLength(6);
    expect(busy.querySelector(`[data-board-column][data-column="${column}"] [data-column-toggle]`)?.getAttribute('aria-expanded')).toBe('false');
  }
  const toggle = busy.querySelector('[data-board-column][data-column="done"] [data-column-toggle]')!;
  fireEvent.click(toggle);
  expect(busy.querySelectorAll('[data-board-column][data-column="done"] [data-board-session]')).toHaveLength(12);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  // Lanes without overflow render no toggles at all.
  expect(ui.getByRole('region', { name: 'Laptop' }).querySelector('[data-column-toggle]')).toBeNull();
});
