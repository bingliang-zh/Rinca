// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Modal } from '@hub/shared';
afterEach(cleanup);

it('moves focus inside, traps Tab, and only closes the topmost modal', () => {
  const outerClose = vi.fn();
  const innerClose = vi.fn();
  render(<>
    <Modal open onClose={outerClose} title="Outer"><button>Outer action</button></Modal>
    <Modal open onClose={innerClose} title="Inner"><button disabled>Disabled</button><button>First</button><button>Last</button></Modal>
  </>);
  expect(screen.getByRole('dialog', { name: 'Inner' }).parentElement?.parentElement).toBe(document.body);
  expect(document.activeElement).toBe(screen.getByText('First'));
  screen.getByText('Last').focus();
  fireEvent.keyDown(document.activeElement!, { key: 'Tab' });
  expect(document.activeElement).toBe(screen.getByText('First'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(innerClose).toHaveBeenCalledTimes(1);
  expect(outerClose).not.toHaveBeenCalled();
});

it('restores the connected trigger after the dialog closes', async () => {
  const trigger = document.createElement('button');
  document.body.append(trigger);
  trigger.focus();
  const view = render(<Modal open onClose={() => {}} title="Settings"><input aria-label="Name" /></Modal>);
  expect(document.activeElement).toBe(screen.getByLabelText('Name'));
  view.rerender(<Modal open={false} onClose={() => {}} title="Settings"><input /></Modal>);
  await Promise.resolve();
  expect(document.activeElement).toBe(trigger);
  trigger.remove();
});
