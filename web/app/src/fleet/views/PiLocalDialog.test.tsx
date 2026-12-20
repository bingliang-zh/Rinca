// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LangProvider } from '../../i18n/i18n';
import PiLocalDialog from './PiLocalDialog';

afterEach(cleanup);
it('moves selection locally and sends only the selected value', () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const view = render(<LangProvider><PiLocalDialog prompt={{ id: '1', kind: 'select', title: 'Choose', options: ['Alpha', 'Beta'] }} respond={respond} /></LangProvider>);
  fireEvent.keyDown(view.getByRole('group'), { key: 'ArrowDown' });
  expect(view.getByRole('option', { name: /Beta/ }).getAttribute('aria-selected')).toBe('true');
  expect(respond).not.toHaveBeenCalled();
  fireEvent.keyDown(view.getByRole('group'), { key: 'Enter' });
  expect(respond).toHaveBeenCalledWith('Beta');
});
it('directs text prompts to TUI without form controls and dismisses with Escape', () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const view = render(<LangProvider><PiLocalDialog prompt={{ id: '2', kind: 'input', title: 'Name' }} respond={respond} /></LangProvider>);
  const panel = view.getByRole('group', { name: 'Name' });
  expect(panel.querySelector('input, textarea, button')).toBeNull();
  expect(view.getByText('Switch to TUI to enter text.')).toBeTruthy();
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(respond).toHaveBeenCalledExactlyOnceWith(null);
});
