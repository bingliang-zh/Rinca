// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ServiceControls, type ManualPanel } from './ServiceControlPanel';

afterEach(() => { cleanup(); localStorage.removeItem('ai-proxy-hub.app.lang'); });
const panel: ManualPanel = {
  pools: [{ kind: 'unifiedMiB', total: 8192, free: 4096, headroom: 1024, pending: 1024 }],
  rows: [{ id: 'a', name: 'First', state: 'running', memoryBudget: { unifiedMiB: 8192 }, isLlm: true, backend: 'Basalt' },
    { id: 'b', name: 'Second', state: 'stopped', memoryBudget: { unifiedMiB: 2049 }, isLlm: false, backend: '' }],
};

it.each([
  ['en', 'Model is not ready yet. Please wait.'],
  ['zh', '模型尚未就绪，请稍候。'],
])('keeps a warming model stoppable without an error alert (%s)', (lang, message) => {
  localStorage.setItem('ai-proxy-hub.app.lang', lang);
  const toggle = vi.fn().mockResolvedValue(undefined);
  const view = (error?: string, state: 'starting' | 'running' = 'running') => <ServiceControls initiallyOpen
    panel={{ ...panel, rows: [{ ...panel.rows[0], backend: '', state, error }] }} onToggle={toggle} />;
  const { rerender } = render(view(undefined, 'starting'));
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(screen.getByRole('switch', { checked: true }).hasAttribute('disabled')).toBe(false);
  rerender(view('model_not_ready'));
  expect(screen.getByRole('status').textContent).toBe(message);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('switch', { checked: true }).hasAttribute('disabled')).toBe(false);
  rerender(view());
  expect(screen.queryByRole('status')).toBeNull();
  rerender(view('command_failed'));
  expect(screen.getByRole('alert')).toBeTruthy();
  rerender(view(undefined, 'starting'));
  fireEvent.click(screen.getByRole('switch', { checked: true }));
  expect(toggle).toHaveBeenCalledWith('a', 'stop');
});

it('keeps stop available, gates starts by headroom and pending, and reopens after closing', async () => {
  const toggle = vi.fn().mockResolvedValue(undefined);
  render(<ServiceControls panel={panel} onToggle={toggle} />);
  const gear = screen.getByRole('button', { name: 'Service controls' });
  fireEvent.click(gear);
  expect((screen.getByRole('switch', { name: 'Start Second' }) as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('switch', { name: 'Stop First' }));
  expect(toggle).toHaveBeenCalledWith('a', 'stop');
  fireEvent.click(screen.getByLabelText('Close'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(gear);
  expect(screen.getByText('Unified')).toBeTruthy();
});
