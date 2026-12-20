// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { LangProvider, useLang } from '../../i18n/i18n';
import ConnectDialog from './ConnectDialog';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
function Switch() { const { setLang } = useLang(); return <button onClick={() => setLang('zh')}>ZH</button>; }
const enrollToken = 'a'.repeat(43);
function stubMint() {
  // The dialog mints a one-time enrollment token; the fetch harness is the
  // whole seam (spec 63 embeds the token in the connector URL).
  return vi.fn().mockImplementation((url: string) => Promise.resolve(url.endsWith('/enrollments')
    ? { ok: true, json: async () => ({ token: enrollToken }) }
    : { ok: false, status: 404 }));
}
it('offers real platform commands in production, copies them, and follows the Hub language switch', async () => {
  vi.stubEnv('DEV', false); const writeText = vi.fn().mockResolvedValue();
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('fetch', stubMint());
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /><Switch /></LangProvider>);
  const unix = `curl -fsSL '${window.location.origin}/connect.sh?token=${enrollToken}' | bash`;
  // The mint resolves asynchronously; settle first, then query the elements
  // of the final render so field and copy come from the same tree.
  await waitFor(() => expect(ui.getByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' }).value).toBe(unix));
  const field = ui.getByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' });
  const copy = ui.getByRole('button', { name: 'Copy command' });
  expect(field.closest('[data-text-copy]')).toBe(copy.closest('[data-text-copy]'));
  expect(copy.closest('[data-text-copy]')).not.toBeNull();
  expect(copy.closest('[data-modal-actions]')).toBeNull();
  fireEvent.click(copy);
  expect(writeText).toHaveBeenLastCalledWith(unix);
  fireEvent.click(ui.getByRole('button', { name: 'Windows', exact: true }));
  const windows = `irm '${window.location.origin}/connect.ps1?token=${enrollToken}' | iex`;
  expect(ui.getByRole('textbox', { name: 'Enrollment command' }).value).toBe(windows);
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  expect(writeText).toHaveBeenLastCalledWith(windows);
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('Copied'));
  fireEvent.click(ui.getByRole('button', { name: 'ZH' }));
  expect(ui.getByRole('dialog', { name: '注册设备' })).toBeTruthy();
  expect(ui.getByRole('button', { name: '复制命令' })).toBeTruthy();
});

it('selects the command for manual copying when the clipboard is unavailable', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /></LangProvider>);
  const field = ui.getByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' });
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('Select and copy the command manually.'));
  expect(document.activeElement).toBe(field);
  expect(field.selectionStart).toBe(0);
  expect(field.selectionEnd).toBe(field.value.length);
  // A failed mint is not fatal: the connector still runs and prompts for the token.
  await waitFor(() => expect(field.value).toBe(`curl -fsSL '${window.location.origin}/connect.sh' | bash`));
});

it('presents the gateway upgrade command in an upgrade dialog', () => {
  const ui = render(<LangProvider><ConnectDialog mode="upgrade" origin="https://hub.example.test" close={() => {}} /></LangProvider>);
  expect(ui.getByRole('dialog', { name: 'Upgrade device gateway' })).toBeTruthy();
  expect(ui.getByRole('textbox', { name: 'Gateway upgrade command' }).value)
    .toBe('~/.hub-fleet-gateway/hub-fleet-gateway upgrade --origin https://hub.example.test');
  fireEvent.click(ui.getByRole('button', { name: 'Windows', exact: true }));
  // Windows has no hub-fleet-gateway CLI; re-running the connector performs the same
  // packaged, transactional update every platform's upgrade command drives.
  expect(ui.getByRole('textbox', { name: 'Gateway upgrade command' }).value)
    .toBe("irm 'https://hub.example.test/connect.ps1' | iex");
});
