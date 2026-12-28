// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { LangProvider } from '../../i18n/i18n';
import PiComponentDialog from './PiComponentDialog';

afterEach(() => {
  cleanup();
  delete (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer;
});

it('operates a native thinking prompt by keyboard without adding form controls', async () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const prompt = { componentId: 'thinking', kind: 'component' as const, title: 'Pi interaction', lines: ['Select thinking level', 'off', 'high'] };
  const view = (id: string) => <LangProvider><PiComponentDialog prompt={{ ...prompt, id }} respond={respond} error={false} /></LangProvider>;
  const ui = render(view('old'));
  const panel = ui.getByRole('group');
  expect(panel.querySelector('input, textarea, button')).toBeNull();
  fireEvent.keyDown(ui.getByText(/Select thinking level/), { key: 'ArrowDown' });
  expect(respond).toHaveBeenCalledExactlyOnceWith('key:ArrowDown');
  expect(ui.getByRole('status').textContent).toBe('waiting…');
  ui.rerender(view('new'));
  await waitFor(() => expect(ui.queryByRole('status')).toBeNull());
  fireEvent.keyDown(panel, { key: 'Enter' });
  expect(respond).toHaveBeenLastCalledWith('key:Enter');
});

it('edits model search locally and sends the complete query to Pi', () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const prompt = { id: 'old', componentId: 'models', kind: 'component' as const, title: 'Pi', lines: ['> ', 'model-a', 'model-b'], search: { query: '', canChangeScope: false } };
  const ui = render(<LangProvider><PiComponentDialog prompt={prompt} respond={respond} error={false} /></LangProvider>);
  const panel = ui.getByRole('group', { name: 'Choose a model' });
  expect(ui.queryByRole('textbox')).toBeNull();
  expect(ui.queryAllByRole('button', { name: /apply search|cancel/i })).toHaveLength(0);
  for (const key of 'model-b') fireEvent.keyDown(panel, { key });
  expect(panel.textContent).toContain('> model-b');
  expect(respond).not.toHaveBeenCalled();
  fireEvent.keyDown(panel, { key: 'Enter' });
  expect(respond).toHaveBeenCalledExactlyOnceWith('query:model-b');
  expect(ui.getByRole('status').textContent).toBe('waiting…');
});


it('keeps navigation silent and waiting status outside layout', () => {
  const prompt = { id: 'model', componentId: 'models', kind: 'component' as const, title: 'Pi', lines: ['> ', 'model-a', 'model-b'], search: { query: '', canChangeScope: false } };
  const respond = vi.fn().mockResolvedValue(undefined);
  const ui = render(<LangProvider><PiComponentDialog prompt={prompt} respond={respond} error={false} /></LangProvider>);
  fireEvent.keyDown(ui.getByRole('group'), { key: 'ArrowDown' });
  expect(respond).toHaveBeenCalledExactlyOnceWith('key:ArrowDown');
  expect(ui.queryByRole('status')).toBeNull();
  const css = readFileSync('src/fleet/styles/piLocalDialog.module.css', 'utf8');
  expect(css).toMatch(/\.panel\s*\{[^}]*position:\s*relative/);
  expect(css).toMatch(/\.waiting\s*\{[^}]*position:\s*absolute/);
});

it('queues rapid model navigation until each new Pi projection arrives', async () => {
  const respond = vi.fn().mockResolvedValue(undefined);
  const prompt = { componentId: 'models', kind: 'component' as const, title: 'Pi', lines: ['> ', 'model-a'], search: { query: '', canChangeScope: false } };
  const view = (id: string) => <LangProvider><PiComponentDialog prompt={{ ...prompt, id }} respond={respond} error={false} /></LangProvider>;
  const ui = render(view('1'));
  const panel = ui.getByRole('group');
  fireEvent.keyDown(panel, { key: 'ArrowDown' });
  fireEvent.keyDown(panel, { key: 'ArrowDown' });
  fireEvent.keyDown(panel, { key: 'ArrowUp' });
  fireEvent.keyDown(panel, { key: 'Enter' });
  expect(ui.queryByRole('status')).toBeNull();
  expect(respond.mock.calls).toEqual([['key:ArrowDown']]);
  ui.rerender(view('2'));
  await waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
  ui.rerender(view('3'));
  await waitFor(() => expect(respond).toHaveBeenCalledTimes(3));
  ui.rerender(view('4'));
  await waitFor(() => expect(respond.mock.calls).toEqual([['key:ArrowDown'], ['key:ArrowDown'], ['key:ArrowUp'], ['key:Enter']]));
});


it('does not replay queued navigation after a stale response fails', async () => {
  let reject;
  const respond = vi.fn().mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const prompt = { componentId: 'models', kind: 'component' as const, title: 'Pi', lines: ['> ', 'a'], search: { query: '', canChangeScope: false } };
  const view = (id: string) => <LangProvider><PiComponentDialog prompt={{ ...prompt, id }} respond={respond} error={false} /></LangProvider>;
  const ui = render(view('old'));
  fireEvent.keyDown(ui.getByRole('group'), { key: 'ArrowDown' });
  fireEvent.keyDown(ui.getByRole('group'), { key: 'Enter' });
  ui.rerender(view('other-client'));
  reject(new Error('stale'));
  await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
});

it('renders universal touch controls on coarse pointers for any raw Pi component', async () => {
  (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer = true;
  const respond = vi.fn().mockResolvedValue(undefined);
  const prompt = { componentId: 'tree', kind: 'component' as const, title: 'Pi interaction', lines: ['Session tree', '❯ root', '  child'] };
  const view = (id: string) => <LangProvider><PiComponentDialog prompt={{ ...prompt, id }} respond={respond} error={false} /></LangProvider>;
  const ui = render(view('1'));
  fireEvent.click(ui.getByRole('button', { name: 'Move down' }));
  expect(respond).toHaveBeenLastCalledWith('key:ArrowDown');
  ui.rerender(view('2'));
  await waitFor(() => expect(ui.queryByRole('status')).toBeNull());
  fireEvent.click(ui.getByRole('button', { name: 'Confirm' }));
  expect(respond).toHaveBeenLastCalledWith('key:Enter');
  ui.rerender(view('3'));
  await waitFor(() => expect(ui.queryByRole('status')).toBeNull());
  fireEvent.click(ui.getByRole('button', { name: 'Input' }));
  fireEvent.change(ui.getByPlaceholderText('Type text to send…'), { target: { value: 'hello' } });
  fireEvent.click(ui.getByRole('button', { name: 'Send' }));
  expect(respond).toHaveBeenLastCalledWith('text:hello');
  ui.rerender(view('4'));
  await waitFor(() => expect(ui.queryByRole('status')).toBeNull());
  fireEvent.click(ui.getByRole('button', { name: 'Cancel' }));
  expect(respond).toHaveBeenLastCalledWith(null);
});

it('toggles the touch filter input for searchable components', async () => {
  (globalThis as { __fleetCoarsePointer?: unknown }).__fleetCoarsePointer = true;
  const respond = vi.fn().mockResolvedValue(undefined);
  const prompt = { id: 'm1', componentId: 'models', kind: 'component' as const, title: 'Choose a model', lines: ['> ', '❯ claude', '  gpt-5'], search: { query: '', canChangeScope: true } };
  const ui = render(<LangProvider><PiComponentDialog prompt={prompt} respond={respond} error={false} /></LangProvider>);
  fireEvent.click(ui.getByRole('button', { name: 'Input' }));
  const input = ui.getByPlaceholderText('Filter…');
  fireEvent.change(input, { target: { value: 'gpt' } });
  fireEvent.click(ui.getByRole('button', { name: 'Apply' }));
  expect(respond).toHaveBeenCalledExactlyOnceWith('query:gpt');
});
