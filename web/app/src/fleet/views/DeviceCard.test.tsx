import { LangProvider } from '../../i18n/i18n';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as baseRender, waitFor } from '@testing-library/react';
import DeviceCard from './DeviceCard';
afterEach(cleanup);
it('renames inline, cancels edits, and only removes after successful confirmation', async () => {
  const rename = vi.fn().mockRejectedValueOnce(new Error('Rename failed')).mockResolvedValue(undefined);
  const disconnect = vi.fn().mockRejectedValueOnce(new Error('Try again')).mockResolvedValue(undefined);
  const ui = render(<DeviceCard device={{ id: 'one', name: 'Laptop', platform: 'macOS', online: true }}
    rename={rename} disconnect={disconnect} />);
  expect(ui.getByRole('button', { name: 'Rename Laptop' }).textContent).toBe('Laptop');
  expect(ui.queryByText('Rename', { exact: true })).toBeNull();
  expect(ui.getByRole('button', { name: 'Disconnect Laptop' }).previousElementSibling.textContent).toBe('Online');
  fireEvent.click(ui.getByRole('button', { name: 'Rename Laptop' }));
  fireEvent.change(ui.getByRole('textbox', { name: 'Device name' }), { target: { value: 'Work laptop' } });
  expect(ui.queryByRole('button', { name: 'Save', exact: true })).toBeNull();
  expect(ui.queryByRole('button', { name: 'Cancel', exact: true })).toBeNull();
  fireEvent.blur(ui.getByRole('textbox', { name: 'Device name' }));
  await waitFor(() => expect(ui.getByRole('alert').textContent).toBe('Rename failed'));
  expect(ui.queryByRole('textbox')).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Rename Laptop' }));
  fireEvent.change(ui.getByRole('textbox'), { target: { value: 'Work laptop' } });
  expect(ui.getByRole('textbox').closest('form')).toBeNull();
  fireEvent.keyDown(ui.getByRole('textbox'), { key: 'Enter' });
  await waitFor(() => expect(rename).toHaveBeenCalledWith('one', 'Work laptop'));
  await waitFor(() => expect(ui.queryByRole('textbox')).toBeNull());
  fireEvent.click(ui.getByRole('button', { name: 'Rename Laptop' }));
  fireEvent.keyDown(ui.getByRole('textbox'), { key: 'Escape' });
  expect(ui.queryByRole('textbox')).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Disconnect Laptop' }));
  fireEvent.click(ui.getByRole('button', { name: 'Cancel', exact: true }));
  expect(disconnect).not.toHaveBeenCalled();
  fireEvent.click(ui.getByRole('button', { name: 'Disconnect Laptop' }));
  fireEvent.click(ui.getByRole('button', { name: 'Disconnect', exact: true }));
  await waitFor(() => expect(ui.getByRole('alert').textContent).toBe('Try again'));
  fireEvent.click(ui.getByRole('button', { name: 'Disconnect', exact: true }));
  await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  expect(disconnect).toHaveBeenLastCalledWith('one');
});

it('starts a session on the clicked device and disables offline creation', async () => {
  const startSession = vi.fn().mockResolvedValue(undefined);
  const ui = render(<DeviceCard device={{ id: 'one', name: 'Laptop', online: true }}
    startSession={startSession} />);
  fireEvent.click(ui.getByRole('button', { name: '+ New session' }));
  await waitFor(() => expect(startSession).toHaveBeenCalledWith('one'));
  ui.unmount();
  const offline = render(<DeviceCard device={{ id: 'two', name: 'PC', online: false }} startSession={startSession} />);
  expect(offline.getByRole('button', { name: '+ New session' }).disabled).toBe(true);
});

it('offers the gateway upgrade command only on upgradable devices', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const plain = render(<DeviceCard device={{ id: 'one', name: 'Laptop', platform: 'macOS', online: true }}
    rename={vi.fn()} disconnect={vi.fn()} />);
  expect(plain.queryByRole('button', { name: 'Gateway update available' })).toBeNull();
  plain.unmount();
  const ui = render(<DeviceCard device={{ id: 'one', name: 'Laptop', platform: 'macOS', online: true, gatewayUpgradable: true }}
    rename={vi.fn()} disconnect={vi.fn()} />);
  fireEvent.click(ui.getByRole('button', { name: 'Gateway update available' }));
  const dialog = await waitFor(() => ui.getByRole('dialog', { name: 'Upgrade device gateway' }));
  expect(ui.getByRole('textbox', { name: 'Connection command' }).value)
    .toBe(`~/.hub-fleet-gateway/hub-fleet-gateway upgrade --origin ${window.location.origin}`);
  fireEvent.click(ui.getByRole('button', { name: 'Windows', exact: true }));
  expect(ui.getByRole('textbox', { name: 'Connection command' }).value)
    .toBe(`irm '${window.location.origin}/connect.ps1' | iex`);
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  await waitFor(() => expect(writeText).toHaveBeenCalled());
  vi.unstubAllGlobals();
});

function render(ui) { return baseRender(ui, { wrapper: LangProvider }); }
