// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { fireEvent, render, within } from '@testing-library/react';
import CommandMenu from './CommandMenu';

it('navigates choices with arrow keys and executes the selected one', () => {
  const calls = [];
  const ui = render(<CommandMenu label="Choose a model" onClose={() => {}} items={[
    { id: 'm1', title: 'Model one', onSelect: () => calls.push('m1') },
    { id: 'm2', title: 'Model two', onSelect: () => calls.push('m2') },
  ]} />);
  const menu = ui.getByRole('listbox');
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  expect(ui.getByRole('option', { selected: true }).textContent).toBe('Model two');
  fireEvent.keyDown(menu, { key: 'Enter' });
  expect(calls).toEqual(['m2']);
  expect(menu.getAttribute('role')).toBe('listbox');
});

it('restores the input focus after Escape', () => {
  const ui = render(<><textarea aria-label="Message" /><CommandMenu label="Choose" onClose={() => {}} items={[{ id: 'one', title: 'One', onSelect: () => {} }]} /></>);
  const input = ui.getByRole('textbox');
  input.focus();
  fireEvent.keyDown(ui.container.querySelector('[role="listbox"]'), { key: 'Escape' });
  expect(document.activeElement).toBe(input);
});

it('closes on Escape and supports direct selection', () => {
  const calls = [];
  const ui = render(<CommandMenu label="Choose" onClose={() => calls.push('close')} items={[
    { id: 'one', title: 'One', onSelect: () => calls.push('one') },
  ]} />);
  fireEvent.click(within(ui.container).getAllByRole('option')[0]);
  expect(calls).toEqual(['one']);
  fireEvent.keyDown(within(ui.container).getByRole('listbox'), { key: 'Escape' });
  expect(calls).toEqual(['one', 'close']);
});
