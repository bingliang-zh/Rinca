// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { LangProvider, useLang } from '../../i18n/i18n';
import ConnectDialog from './ConnectDialog';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function Switch() { const { setLang } = useLang(); return <button onClick={() => setLang('zh')}>ZH</button>; }
it('offers real platform commands in production, copies them, and follows the Hub language switch', async () => {
  vi.stubEnv('DEV', false); const writeText = vi.fn().mockResolvedValue();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /><Switch /></LangProvider>);
  const unix = `curl -fsSL '${window.location.origin}/connect.sh' | bash`;
  const field = ui.getByRole('textbox');
  const copy = ui.getByRole('button', { name: 'Copy command' });
  expect(field.value).toBe(unix);
  expect(field.closest('[data-text-copy]')).toBe(copy.closest('[data-text-copy]'));
  expect(copy.closest('[data-text-copy]')).not.toBeNull();
  expect(copy.closest('[data-modal-actions]')).toBeNull();
  fireEvent.click(copy);
  expect(writeText).toHaveBeenLastCalledWith(unix);
  fireEvent.click(ui.getByRole('button', { name: 'Windows', exact: true }));
  const windows = `irm '${window.location.origin}/connect.ps1' | iex`;
  expect(ui.getByRole('textbox').value).toBe(windows);
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  expect(writeText).toHaveBeenLastCalledWith(windows);
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('Copied'));
  fireEvent.click(ui.getByRole('button', { name: 'ZH' }));
  expect(ui.getByRole('dialog', { name: '连接设备' })).toBeTruthy();
  expect(ui.getByRole('button', { name: '复制命令' })).toBeTruthy();
});

it('selects the command for manual copying when the clipboard is unavailable', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } });
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /></LangProvider>);
  const field = ui.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('Select and copy the command manually.'));
  expect(document.activeElement).toBe(field);
  expect(field.selectionStart).toBe(0);
  expect(field.selectionEnd).toBe(field.value.length);
});

it('presents the gateway upgrade command in an upgrade dialog', () => {
  const ui = render(<LangProvider><ConnectDialog mode="upgrade" origin="https://hub.example.test" close={() => {}} /></LangProvider>);
  expect(ui.getByRole('dialog', { name: 'Upgrade device gateway' })).toBeTruthy();
  expect(ui.getByRole('textbox', { name: 'Connection command' }).value)
    .toBe('~/.hub-fleet-gateway/hub-fleet-gateway upgrade --origin https://hub.example.test');
  fireEvent.click(ui.getByRole('button', { name: 'Windows', exact: true }));
  // Windows has no hub-fleet-gateway CLI; re-running the connector performs the same
  // packaged, transactional update every platform's upgrade command drives.
  expect(ui.getByRole('textbox', { name: 'Connection command' }).value)
    .toBe("irm 'https://hub.example.test/connect.ps1' | iex");
});
