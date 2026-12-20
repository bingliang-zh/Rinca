import { LangProvider } from '../i18n/i18n';
// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as baseRender } from '@testing-library/react';
import SplitWorkspace from './SplitWorkspace';
import usePaneHistory from './usePaneHistory';
import { pane, navigatePane, arrange } from './tree';
vi.mock('./sessions', () => ({ useSessions: () => ({ byId: { s1: { title: 'A long session name' } } }),
  metaFor: (byId, session) => ({ title: byId[session]?.title ?? session }) }));

afterEach(cleanup);
function Controls({ node, ctx }) {
  return <><output>{node.view}:{node.session}</output>
    <button onClick={() => ctx.setView(node.id, 'rich')}>Chat</button>
    <button onClick={() => ctx.setView(node.id, 'devices')}>Devices</button>
    <button onClick={() => ctx.openSession('chosen')}>Select session</button></>;
}
function Workspace() {
  const [tree, setTree] = useState(() => pane('sessions'));
  return <SplitWorkspace tree={tree} setTree={setTree} width={700} height={400} paneComponent={Controls} />;
}
it('rejects Chat transitions until a session is selected, then retains that choice', () => {
  const ui = render(<Workspace />);
  fireEvent.click(ui.getByRole('button', { name: 'Chat' }));
  expect(ui.getByRole('status').textContent).toBe('sessions:');
  fireEvent.click(ui.getByRole('button', { name: 'Select session' }));
  expect(ui.getByRole('status').textContent).toBe('rich:chosen');
  fireEvent.click(ui.getByRole('button', { name: 'Devices' }));
  fireEvent.click(ui.getByRole('button', { name: 'Chat' }));
  expect(ui.getByRole('status').textContent).toBe('rich:chosen');
});

it('gives the visible compact pane the full workspace dimensions', () => {
  const Capture = ({ rect, hidden }) => <output data-rect={JSON.stringify(rect)} hidden={hidden} />;
  const ui = render(<SplitWorkspace tree={pane('sessions')} setTree={() => {}} width={302} height={480} compact paneComponent={Capture} />);
  expect(JSON.parse(ui.getByRole('status').dataset.rect)).toEqual({ left: 0, top: 0, width: 300, height: '100%' });
});

it('keeps the focus frame outside pane clipping and follows focus in split and compact layouts', () => {
  const tree = { type: 'split', id: 'split', dir: 'h', ratio: .5, a: pane('sessions'), b: pane('devices') };
  const Focus = ({ node, ctx }) => <section className="pane"><button onClick={() => ctx.focus(node.id)}>{node.id}</button></section>;
  const props = { tree, setTree: () => {}, width: 700, height: 400, paneComponent: Focus };
  const ui = render(<SplitWorkspace {...props} tree={tree.a} />);
  const frame = () => ui.container.querySelector('[data-pane-frame]');
  expect(frame()).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: tree.a.id }));
  expect(frame()).toBeNull();
  ui.rerender(<SplitWorkspace {...props} />);

  expect(frame()?.closest('[data-pane]') ?? null).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: tree.b.id }));
  const rect = arrange(tree, 698, 398).panes[1].rect;
  expect(frame()?.style.left).toBe(`${rect.left}px`);
  expect(frame()?.style.width).toBe(`${rect.width}px`);
  ui.rerender(<SplitWorkspace {...props} compact />);
  expect(frame()).toBeNull();
  ui.rerender(<SplitWorkspace {...props} tree={tree.b} compact />);
  expect(frame()).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: tree.b.id }));
  expect(frame()).toBeNull();
  ui.rerender(<SplitWorkspace {...props} />);
  expect(frame()).not.toBeNull();
});

function HistoryPane({ node, ctx }) {
  const history = usePaneHistory(node, ctx.updatePane);
  return <output role="status" data-state={`${node.view}:${history.canBack ? 1 : 0}`}>{node.view}:{history.canBack ? 1 : 0}
    <button onClick={() => ctx.split(node.id, 'right')}>Split {node.id}</button>
    <button onClick={() => ctx.updatePane(node.id, current => navigatePane(current, { view: 'tui' }))}>Change {node.id}</button>
    <button onClick={() => ctx.close(node.id)}>Close {node.id}</button>
  </output>;
}
function HistoryWorkspace() {
  const [tree, setTree] = useState(() => pane('rich', 's1'));
  return <SplitWorkspace tree={tree} setTree={setTree} width={700} height={400} paneComponent={HistoryPane} />;
}
const panes = ui => [...ui.getAllByRole('status')].map(node => node.dataset.state);

it('keeps split, resize and close out of pane navigation history', () => {
  const ui = render(<HistoryWorkspace />);
  fireEvent.click(ui.getByRole('button', { name: /Change/ }));
  expect(panes(ui)).toEqual(['tui:0']);
  fireEvent.click(ui.getByRole('button', { name: /Split/ }));
  expect(panes(ui)).toEqual(['tui:0', 'devices:0']);
  fireEvent.focus(ui.getByRole('separator'));
  fireEvent.keyDown(ui.getByRole('separator'), { key: 'ArrowRight' });
  expect(panes(ui)).toEqual(['tui:0', 'devices:0']);
  fireEvent.click(ui.getAllByRole('button', { name: /Close/ })[1]);
  expect(panes(ui)).toEqual(['tui:0']);
});

function render(ui) { return baseRender(ui, { wrapper: LangProvider }); }

it('uses the session title for a compact chat tab', () => {
  const tree = { type: 'split', id: 'root', dir: 'h', ratio: .5,
    a: pane('rich', 's1'), b: pane('devices') };
  const ui = render(<SplitWorkspace tree={tree} setTree={() => {}} width={400} height={300} compact paneComponent={() => null} />);
  const tab = ui.getByRole('button', { name: /CHAT A long session name/ });
  expect(tab.querySelector('[data-tab-label]')?.textContent).toBe('A long session name');
});

it('shows and clears one drag preview', () => {
  const tree = { type: 'split', id: 'root', dir: 'h', ratio: .5, a: pane('sessions'), b: pane('devices') };
  const Capture = ({ node, setDropTarget, dragProps }) => <button {...dragProps} onClick={() => setDropTarget({ id: node.id, edge: 'left' })}>{node.id}</button>;
  const ui = render(<SplitWorkspace tree={tree} setTree={() => {}} width={700} height={400} paneComponent={Capture} />);
  fireEvent.click(ui.getByRole('button', { name: tree.b.id }));
  expect(ui.container.querySelector('[data-drop-preview]')).toBeTruthy();
  fireEvent.dragEnd(ui.getByRole('button', { name: tree.a.id }));
  expect(ui.container.querySelector('[data-drop-preview]')).toBeNull();
});

/* iPadOS never starts HTML5 drags from fingers, so the grip runs a pointer
   drag for touch input that has to land on the same drop zones. jsdom drops
   pointer init fields, so hand it a PointerEvent that keeps them, like the
   device-sort test does. */
class TestPointerEvent extends MouseEvent {
  pointerId: number; isPrimary: boolean; pointerType: string;
  constructor(type: string, init: Record<string, unknown> = {}) {
    super(type, init);
    this.pointerId = (init.pointerId as number) ?? 0;
    this.isPrimary = (init.isPrimary as boolean) ?? false;
    this.pointerType = (init.pointerType as string) ?? '';
  }
}
it('moves a pane with a touch drag from grip to target pane', () => {
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
  try {
  const tree = { type: 'split', id: 'root', dir: 'h', ratio: .5, a: pane('sessions'), b: pane('devices') };
  let current = tree;
  const Capture = ({ node, dragProps }) => <button {...dragProps}>{node.id}</button>;
  render(<SplitWorkspace tree={tree} setTree={value => { current = typeof value === 'function' ? value(current) : value; }}
    width={700} height={400} paneComponent={Capture} />);
  const grip = { pointerType: 'touch', isPrimary: true, button: 0, pointerId: 7 };
  const button = [...document.querySelectorAll('button')].find(node => node.textContent === tree.b.id) as HTMLElement;
  const target = arrange(tree, 698, 398).panes[0].rect;
  const drop = { clientX: target.left + target.width / 2, clientY: target.top + target.height / 2 };
  fireEvent.pointerDown(button, { ...grip, clientX: 600, clientY: 200 });
  fireEvent.pointerMove(button, { ...grip, ...drop });
  expect(document.querySelector('[data-drop-preview]')).toBeTruthy();
  fireEvent.pointerUp(button, { ...grip, ...drop });
  expect(current.a.id).toBe(tree.b.id);
  expect(document.querySelector('[data-drop-preview]')).toBeNull();
  } finally { delete (window as { PointerEvent?: unknown }).PointerEvent; }
});

it('ignores pointer drags for mouse input so HTML5 dragging stays in charge', () => {
  Object.defineProperty(window, 'PointerEvent', { configurable: true, value: TestPointerEvent });
  try {
  const tree = { type: 'split', id: 'root', dir: 'h', ratio: .5, a: pane('sessions'), b: pane('devices') };
  let current = tree;
  const Capture = ({ node, dragProps }) => <button {...dragProps}>{node.id}</button>;
  render(<SplitWorkspace tree={tree} setTree={value => { current = typeof value === 'function' ? value(current) : value; }}
    width={700} height={400} paneComponent={Capture} />);
  const button = [...document.querySelectorAll('button')].find(node => node.textContent === tree.b.id) as HTMLElement;
  const mouse = { pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 3 };
  fireEvent.pointerDown(button, { ...mouse, clientX: 600, clientY: 200 });
  fireEvent.pointerMove(button, { ...mouse, clientX: 100, clientY: 200 });
  fireEvent.pointerUp(button, { ...mouse, clientX: 100, clientY: 200 });
  expect(document.querySelector('[data-drop-preview]')).toBeNull();
  expect(current).toBe(tree);
  } finally { delete (window as { PointerEvent?: unknown }).PointerEvent; }
});

it('binds the creating runtime into the leaf when it adopts a new session', () => {
  const Adopter = ({ node, ctx }: any) => <><output>{node.view}</output>
    <button onClick={() => ctx.adopt(node.id, 'created-session', 'device-b')}>Adopt</button>
    <button onClick={() => ctx.adopt(node.id, 'next-session')}>Adopt again</button></>;
  function Harness() {
    const [tree, setTree] = useState(() => pane('sessions'));
    return <><SplitWorkspace tree={tree} setTree={setTree} width={700} height={400} paneComponent={Adopter} />
      <pre data-tree>{JSON.stringify(tree)}</pre></>;
  }
  const ui = render(<Harness />);
  const stored = () => JSON.parse(ui.container.querySelector('[data-tree]')!.textContent!);
  // A draft leaf has no stored runtime; adopting the created session must bind
  // the runtime that created it, or the header resolves the title under the
  // wrong device key and never updates.
  fireEvent.click(ui.getByRole('button', { name: 'Adopt' }));
  expect(stored()).toMatchObject({ type: 'pane', session: 'created-session', runtime: 'device-b' });
  // A later adoption without an explicit runtime keeps the owning device.
  fireEvent.click(ui.getByRole('button', { name: 'Adopt again' }));
  expect(stored()).toMatchObject({ session: 'next-session', runtime: 'device-b' });
});
