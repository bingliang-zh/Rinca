// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { UnsavedChangesProvider, useUnsavedChanges } from './unsavedChanges';
function Editor() {
  const [name, setName] = useState('saved'); useUnsavedChanges(name !== 'saved');
  return <><input aria-label="Name" value={name} onChange={e => setName(e.target.value)} /><Link to="/other">Other page</Link></>;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('blocks dirty route changes and discards after confirmation', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const router = createMemoryRouter([{ element: <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider>, children: [{ path: '/settings', element: <Editor /> }, { path: '/other', element: <p>Other content</p> }] }], { initialEntries: ['/other', '/settings'], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'draft' } });
  fireEvent.click(screen.getByText('Other page'));
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(router.state.location.pathname).toBe('/settings');
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByText('Other page'));
  await screen.findByText('Other content');
});
it('removes native unload protection when fields revert to saved values', () => {
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <Editor /> }])} />);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'draft' } });
  const dirty = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(dirty); expect(dirty.defaultPrevented).toBe(true);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'saved' } });
  const clean = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(clean);
  expect(clean.defaultPrevented).toBe(false);
});
