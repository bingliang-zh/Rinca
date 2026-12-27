// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { LangProvider, useLang } from '../../i18n/i18n';
import ConnectDialog from './ConnectDialog';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function Switch() { const { setLang } = useLang(); return <button onClick={() => setLang('zh')}>ZH</button>; }
const token = 'a'.repeat(43);
const mint = () => Response.json({ token });
it('creates one token explicitly and copies both platform commands with that token outside the URL', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('fetch', vi.fn(mint));
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /><Switch /></LangProvider>);
  expect(fetch).not.toHaveBeenCalled();
  expect(ui.queryByRole('textbox')).toBeNull();
  fireEvent.click(ui.getByRole('button', { name: 'Create enrollment token' }));
  const unix = `curl -fsSL '${window.location.origin}/fleet/enroll.sh' | TOKEN='${token}' bash`;
  const field = await ui.findByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' });
  expect(field.value).toBe(unix);
  const copy = ui.getByRole('button', { name: 'Copy command' });
  expect(field.closest('[data-text-copy]')).toBe(copy.closest('[data-text-copy]'));
  expect(copy.closest('[data-text-copy]')).not.toBeNull();
  expect(copy.closest('[data-modal-actions]')).toBeNull();
  fireEvent.click(copy);
  expect(writeText).toHaveBeenLastCalledWith(unix);
  fireEvent.click(ui.getByRole('button', { name: 'Windows' }));
  const windows = `$env:TOKEN='${token}'; irm '${window.location.origin}/fleet/enroll.ps1' | iex`;
  expect(ui.getByRole<HTMLTextAreaElement>('textbox').value).toBe(windows);
  expect(fetch).toHaveBeenCalledTimes(1);
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  expect(writeText).toHaveBeenLastCalledWith(windows);
  await waitFor(() => expect(ui.getByRole('status').textContent).toBe('Copied'));
  fireEvent.click(ui.getByRole('button', { name: 'ZH' }));
  expect(ui.getByRole('dialog', { name: '注册设备' })).toBeTruthy();
  expect(ui.getByRole('button', { name: '复制命令' })).toBeTruthy();
});

it('offers retry instead of a tokenless command, then supports manual copy', async () => {
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } });
  vi.stubGlobal('fetch', vi.fn(mint).mockRejectedValueOnce(new Error('offline')));
  const ui = render(<LangProvider><ConnectDialog close={() => {}} /></LangProvider>);
  const create = ui.getByRole('button', { name: 'Create enrollment token' });
  fireEvent.click(create);
  await ui.findByRole('alert');
  expect(ui.queryByRole('textbox')).toBeNull();
  fireEvent.click(create);
  const field = await ui.findByRole<HTMLTextAreaElement>('textbox');
  fireEvent.click(ui.getByRole('button', { name: 'Copy command' }));
  await ui.findByText('Select and copy the command manually.');
  expect(document.activeElement).toBe(field);
  expect(field.selectionStart).toBe(0);
  expect(field.selectionEnd).toBe(field.value.length);
});
