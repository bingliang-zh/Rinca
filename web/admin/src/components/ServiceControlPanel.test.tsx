// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ServiceControls, type ManualPanel } from './ServiceControlPanel';

afterEach(cleanup);
const panel: ManualPanel = {
  pools: [{ kind: 'unifiedMiB', total: 8192, free: 4096, headroom: 1024, pending: 1024 }],
  rows: [{ id: 'a', name: 'First', state: 'running', memoryBudget: { unifiedMiB: 8192 }, isLlm: true, backend: 'Basalt' },
    { id: 'b', name: 'Second', state: 'stopped', memoryBudget: { unifiedMiB: 2049 }, isLlm: false, backend: '' }],
};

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
