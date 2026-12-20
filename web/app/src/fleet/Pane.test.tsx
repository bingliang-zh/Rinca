import { LangProvider } from '../i18n/i18n';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render as baseRender } from '@testing-library/react';
import Pane from './Pane';
import { navigatePane } from './tree';

const byId = { 'legacy-default|saved-session': { title: 'Selected session', status: 'idle', selection: { modelKey: 'gpt-6.1-sol', thinkingLevel: 'high' } } };
vi.mock('./sessions', () => ({ useSessions: () => ({ byId }), metaFor: () => ({ title: 'Selected session', status: 'idle' }), paneRuntime: (runtime?: string | null) => runtime || 'legacy-default' }));
vi.mock('./views/ChatSession', () => ({ default: () => null }));
afterEach(cleanup);
const ctx = () => ({ activeId: 'one', focus: vi.fn(), setView: vi.fn(), split: vi.fn(), close: vi.fn(), count: 1 });
const show = (view, session = null, context = ctx(), rect, dragProps) => render(<Pane node={{ id: 'one', view, session }}
  ctx={context} rect={rect} dragProps={dragProps} dragSource={{ current: null }}><div>Content</div></Pane>);

it('combines each view icon and picker without a duplicate title badge', () => {
  for (const view of ['sessions', 'devices', 'kanban', 'rich', 'tui']) {
    const ui = show(view, 'saved-session');
    const picker = ui.getByRole('combobox', { name: 'Pane view' });
    const group = picker.closest('[role="group"]');
    expect(group?.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    expect(group?.getAttribute('aria-label')).toBe(view === 'rich' || view === 'tui'
      ? 'Selected session · idle' : view[0].toUpperCase() + view.slice(1));
    expect(group?.matches('[data-tip], [title]')).toBe(false);
    expect(group?.querySelector('[data-tip], [title]')).toBeNull();
    expect(ui.container.querySelector('.island')).toBeNull();
    expect(group?.hasAttribute('tabindex')).toBe(false);
    ui.unmount();
  }
});
it('renders option icons, skips disabled Chat, and dismisses without changing view', () => {
  const context = ctx(), ui = show('sessions', null, context);
  const picker = ui.getByRole('combobox', { name: 'Pane view' });
  fireEvent.click(picker);
  expect(ui.getAllByRole('option').every(option => option.querySelector('svg') && !option.matches('[data-tip], [title]') && !option.querySelector('[data-tip], [title]'))).toBe(true);
  expect(ui.getAllByRole('option')).toHaveLength(4);
  expect(ui.getByRole('option', { name: 'Chat' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(ui.getByRole('option', { name: 'Chat' }));
  expect(context.setView).not.toHaveBeenCalled();
  fireEvent.keyDown(picker, { key: 'End' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(context.setView).toHaveBeenCalledWith('one', 'sessions');
  fireEvent.click(picker); fireEvent.keyDown(picker, { key: 'Escape' });
  expect(ui.queryByRole('listbox')).toBeNull();
  fireEvent.click(picker); fireEvent.pointerDown(document.body);
  expect(ui.queryByRole('listbox')).toBeNull();
});
it('selects Chat by keyboard only with an existing session', () => {
  const context = ctx(), ui = show('sessions', 'saved-session', context);
  const picker = ui.getByRole('combobox', { name: 'Pane view' });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.keyDown(picker, { key: 'End' });
  fireEvent.keyDown(picker, { key: 'Enter' });
  expect(context.setView).toHaveBeenCalledWith('one', 'rich');
});

it('combines model, thinking and session title into one accessible billboard', () => {
  const ui = show('tui', 'saved-session', ctx(), { width: 600, height: 200 });
  const billboard = ui.container.querySelector('[data-pane-state]');
  expect(billboard?.getAttribute('aria-label')).toBe('gpt-6.1-sol · high · Selected session');
  expect(billboard?.querySelectorAll('[data-marquee]')).toHaveLength(1);
  expect(ui.container.querySelector('[data-pane-picker]')?.nextElementSibling?.hasAttribute('data-pane-history')).toBe(true);
});

it('keeps pane dragging enabled only with another drop target', () => {
  const dragProps = { draggable: true, onDragStart: vi.fn() };
  const single = render(<Pane node={{ id: 'one', view: 'devices', session: null }} ctx={ctx()}
    dragProps={dragProps} dragSource={{ current: null }}><div>Content</div></Pane>, { wrapper: LangProvider });
  const disabledGrip = single.container.querySelector('[data-pane-header] > span');
  expect(disabledGrip?.getAttribute('data-drag-disabled')).toBe('true');
  expect(disabledGrip?.hasAttribute('draggable')).toBe(false);
  expect(disabledGrip?.hasAttribute('data-tip')).toBe(false);
  single.unmount();

  const multiple = render(<Pane node={{ id: 'one', view: 'devices', session: null }} ctx={{ ...ctx(), count: 2 }}
    dragProps={dragProps} dragSource={{ current: null }}><div>Content</div></Pane>, { wrapper: LangProvider });
  expect(multiple.container.querySelector('[data-pane-header] > span')?.getAttribute('draggable')).toBe('true');
  multiple.unmount();
});

it('keeps layout controls available while a session is preparing', () => {
  const dragProps = { draggable: true, onDragStart: vi.fn() };
  const ui = show('sessions', 'saved-session', { ...ctx(), count: 2, preparing: { one: { runtime: 'other' } } },
    { width: 600, height: 200 }, dragProps);
  expect(ui.container.querySelector('[data-pane-header] > span')?.getAttribute('draggable')).toBe('true');
  expect([...ui.container.querySelectorAll('[data-pane-split] button')].every(button => !button.hasAttribute('disabled'))).toBe(true);
  const close = ui.getByRole('button', { name: 'Close pane' });
  expect(close.hasAttribute('disabled')).toBe(false);
  expect(close.querySelector('svg[aria-hidden="true"] path')).toBeTruthy();
  expect(close.parentElement.lastElementChild).toBe(close);
  expect(ui.getByRole('combobox', { name: 'Pane view' }).hasAttribute('disabled')).toBe(true);
  expect(ui.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true);
  expect(ui.getByRole('button', { name: 'Chat mode' }).hasAttribute('disabled')).toBe(true);
});

it('keeps the picker at 200px and presents retired controls in header order', () => {
  const ui = show('tui', 'saved-session', { ...ctx(), updatePane: vi.fn() }, { width: 200, height: 200 });
  expect(ui.getByRole('combobox', { name: 'Pane view' })).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'More pane controls' }));
  const panel = ui.getByRole('group', { name: 'More pane controls' });
  expect([...panel.children].map(element => Object.keys(element.dataset))).toEqual([['paneHistory'], ['paneState'], ['paneSplit']]);
  expect(panel.querySelector('[data-pane-state]')?.textContent).toContain('Selected session');
});

it('exposes history on non-chat views and navigates between them', () => {
  const Harness = () => {
    const [node, setNode] = useState({ id: 'one', view: 'devices', session: null });
    return <Pane node={node} ctx={{ ...ctx(), updatePane: (id, update) => setNode(update),
      setView: (id, view) => setNode(current => navigatePane(current, { view })) }}
      rect={{ width: 600, height: 200 }} dragSource={{ current: null }}><div>Content</div></Pane>;
  };
  const ui = render(<Harness />);
  fireEvent.click(ui.getByRole('combobox', { name: 'Pane view' }));
  fireEvent.click(ui.getByRole('option', { name: 'Sessions' }));
  expect(ui.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(ui.getByRole('button', { name: 'Back' }));
  expect(ui.getByRole('group', { name: 'Devices' })).toBeTruthy();
  fireEvent.click(ui.getByRole('button', { name: 'Forward' }));
  expect(ui.getByRole('group', { name: 'Sessions' })).toBeTruthy();
});

it('keeps chat mode toggles out of pane navigation history', () => {
  let setNode;
  const Harness = () => {
    const [node, set] = useState({ id: 'one', view: 'rich', session: 'saved-session' });
    setNode = set;
    return <Pane node={node} ctx={{ ...ctx(), updatePane: (id, update) => set(update) }}
      dragSource={{ current: null }}><div>Content</div></Pane>;
  };
  const ui = render(<Harness />);
  expect(ui.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true);
  act(() => setNode(node => navigatePane(node, { view: 'tui' })));
  expect(ui.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true);
  expect(ui.queryByRole('button', { name: 'Clear navigation history' })).toBeNull();
});

function render(ui) { return baseRender(ui, { wrapper: LangProvider }); }

it('portals the billboard and overflow split hints outside clipped containers', () => {
  const ui = show('tui', 'saved-session', { ...ctx(), updatePane: vi.fn() }, { width: 200, height: 200 });
  fireEvent.click(ui.getByRole('button', { name: 'More pane controls' }));
  fireEvent.mouseMove(document.querySelector('[data-pane-header-panel] [data-pane-state]'), { clientX: 100, clientY: 40 });
  expect(ui.getByRole('tooltip').textContent).toContain('Selected session');
  fireEvent.mouseLeave(document.querySelector('[data-pane-header-panel] [data-pane-state]'));
  const split = ui.getByRole('button', { name: 'New pane right' });
  fireEvent.mouseEnter(split);
  const position = ui.getByRole('tooltip').getAttribute('style');
  fireEvent.mouseMove(split, { clientX: 110, clientY: 50 });
  expect(ui.getByRole('tooltip').getAttribute('style')).toBe(position);
  expect(ui.getByRole('tooltip').textContent).toBe('New pane right');
  expect(ui.getByRole('tooltip').closest('[data-pane-header-panel]')).toBeNull();
});

it('keeps the overflow picker open while its portal menu is used', () => {
  vi.useFakeTimers();
  try {
    const ui = show('tui', 'saved-session', { ...ctx(), updatePane: vi.fn() }, { width: 80, height: 200 });
    fireEvent.mouseEnter(ui.getByRole('button', { name: 'More pane controls' }).parentElement.parentElement);
    const panel = ui.getByRole('group', { name: 'More pane controls' });
    fireEvent.click(ui.getByRole('combobox', { name: 'Pane view' }));
    fireEvent.mouseLeave(panel);
    act(() => { vi.advanceTimersByTime(200); });
    const option = ui.getByRole('option', { name: 'Sessions' });
    fireEvent.pointerDown(option);
    expect(ui.getByRole('group', { name: 'More pane controls' })).toBeTruthy();
    expect(ui.getByRole('option', { name: 'Sessions' })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});
