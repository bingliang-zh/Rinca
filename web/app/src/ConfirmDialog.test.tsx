// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './ConfirmDialog';
import { LangProvider } from './i18n/i18n';

afterEach(cleanup);

it('uses the shared modal surface and cancels from backdrop or Escape', () => {
  const onCancel = vi.fn();
  const view = render(<LangProvider><ConfirmDialog open title="Delete" message="Confirm?" confirmLabel="Delete" onConfirm={vi.fn()} onCancel={onCancel} /></LangProvider>);
  const dialog = view.getByRole('dialog');
  expect(dialog.hasAttribute('data-modal')).toBe(true);
  const overlay = document.querySelector('[data-modal-overlay]');
  expect(overlay).toBeTruthy();
  fireEvent.mouseDown(overlay!, { target: overlay });
  expect(onCancel).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onCancel).toHaveBeenCalledTimes(2);
});
