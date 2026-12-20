// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { ChatHistoryPanel } from './ChatHistoryPanel';
import { LangProvider } from './i18n/i18n';
import squareStyles from '../../shared/src/components/SquareControls.module.css';

const callbacks = vi.hoisted(() => ({ loadSession: vi.fn(), deleteSession: vi.fn(), renameSession: vi.fn() }));
vi.mock('./contexts/ChatContext', () => ({
  useChat: () => ({ ...callbacks, session: { id: 'current' }, history: [{ id: 'saved', title: 'Saved conversation', model: 'model', turns: [], updatedAt: 1 }] }),
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('shares the row shell and action order and confirms only the chosen conversation', () => {
  const view = render(<LangProvider><ChatHistoryPanel onLoad={vi.fn()} /></LangProvider>);
  expect(view.container.querySelector('.history-header')).toBeNull();
  expect(Array.from(view.container.querySelectorAll('[data-history-actions] button'), (button) => button.textContent)).toEqual(['Resume', 'Rename', 'Delete']);
  expect(view.queryByRole('button', { name: 'Download' })).toBeNull();
  fireEvent.click(view.getByRole('button', { name: 'Delete' }));
  expect(callbacks.deleteSession).not.toHaveBeenCalled();
  fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  expect(callbacks.deleteSession).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'Delete' }));
  fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  expect(callbacks.deleteSession).toHaveBeenCalledExactlyOnceWith('saved');
  fireEvent.click(view.getByRole('button', { name: 'Resume' }));
  expect(callbacks.loadSession).toHaveBeenCalledExactlyOnceWith('saved');
});

it('renames through the shared module-styled input', () => {
  const view = render(<LangProvider><ChatHistoryPanel onLoad={vi.fn()} /></LangProvider>);
  fireEvent.click(view.getByRole('button', { name: 'Rename' }));
  const input = view.getByRole('textbox');
  expect(input.closest(`.${squareStyles.rename}`)).toBeTruthy();
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: ' New name ' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(callbacks.renameSession).toHaveBeenCalledExactlyOnceWith('saved', 'New name');
});
