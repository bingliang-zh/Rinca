// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { LangProvider } from '../i18n/i18n';
import WorkspaceSwitcher from './WorkspaceSwitcher';

afterEach(cleanup);
function dragTransfer() {
  const data = new Map<string, string>();
  return { setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '', effectAllowed: 'all', dropEffect: 'none' };
}

function dragAt(target: EventTarget, type: string, clientX: number, transfer: unknown) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clientX', { value: clientX });
  Object.defineProperty(event, 'dataTransfer', { value: transfer });
  fireEvent(target, event);
}

it('drags a tab onto either half of another tab to reorder', () => {
  const reorder = vi.fn();
  const ui = render(<LangProvider><WorkspaceSwitcher items={[{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }]}
    current="a" onSelect={vi.fn()} onCreate={vi.fn()} onDuplicate={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()} onReorder={reorder} /></LangProvider>);
  const source = ui.getByText('Yagi').closest('[data-workspace-tab]')!;
  const target = ui.getByText('Maria').closest('[data-workspace-tab]')! as HTMLElement;
  const transfer = dragTransfer();
  Object.defineProperty(target, 'getBoundingClientRect', { value: () => ({ left: 0, width: 100, top: 0, height: 22, right: 100, bottom: 22 }) });
  for (const [clientX, after] of [[20, false], [80, true]] as const) {
    fireEvent.dragStart(source, { dataTransfer: transfer });
    dragAt(target, 'dragover', clientX, transfer);
    dragAt(target, 'drop', clientX, transfer);
    expect(reorder).toHaveBeenCalledWith('a', 'b', after);
    reorder.mockClear();
  }
});

it('switches by tab and renames through the shared inline field', () => {
  const select = vi.fn(), rename = vi.fn();
  const ui = render(<LangProvider><WorkspaceSwitcher items={[{ id: 'a', name: 'Yagi' }, { id: 'b', name: 'Maria' }]}
    current="a" onSelect={select} onCreate={vi.fn()} onDuplicate={vi.fn()} onRename={rename} onDelete={vi.fn()} /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Maria' }));
  expect(select).toHaveBeenCalledWith('b');
  fireEvent.click(ui.getByRole('button', { name: 'Yagi' }));
  const input = ui.getByRole('textbox', { name: 'Workspace name' });
  fireEvent.change(input, { target: { value: 'Nari' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(rename).toHaveBeenCalledWith('Nari');
});
