// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HardwareModeSwitch } from './HardwareModeSwitch';

const status = {
  targetId: 'rebecca', label: 'Rebecca', enabled: true, observedMode: 'strata-exclusive', ready: true,
  services: { strata: 'ready', comfyui: 'inactive' }, operation: null, errorCode: null,
  modes: [
    { id: 'strata-exclusive', label: 'Strata', compactLabel: 'Strata' },
    { id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
    { id: 'tensorfold-exclusive', label: 'TensorFold', compactLabel: 'TensorFold' },
  ],
} as const;

afterEach(cleanup);

describe('Hardware mode switch', () => {
  it('requires the confirmation popover and keeps the observed mode until the request finishes', async () => {
    let finish!: () => void;
    const onSetMode = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<HardwareModeSwitch targetId="rebecca" status={status} enabled onSetMode={onSetMode} />);
    const group = screen.getByRole('group', { name: 'rebecca mode' });
    const exclusive = screen.getByRole('button', { name: 'Strata' });
    expect(exclusive.getAttribute('aria-pressed')).toBe('true');
    expect(group.closest('.hardware-mode-switch-wrap')?.getAttribute('data-tooltip')).toBe('Current: Strata');
    fireEvent.click(screen.getByRole('button', { name: 'Hybrid' }));
    expect(await screen.findByText('Switch to Hybrid mode (Basalt + ComfyUI + BreezeTTS)?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.click(document.querySelector('.MuiBackdrop-root')!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onSetMode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hybrid' }));
    expect(exclusive.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm switch' }));
    await waitFor(() => expect(onSetMode).toHaveBeenCalledWith('basalt-comfyui'));
    expect(exclusive.getAttribute('aria-pressed')).toBe('true');
    expect((group.querySelectorAll('button')[1] as HTMLButtonElement).disabled).toBe(true);
    expect(group.getAttribute('aria-busy')).toBe('true');
    expect(group.closest('.hardware-mode-switch-wrap')?.getAttribute('data-tooltip')).toContain('Switching to Hybrid');
    finish();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Hybrid' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('locks a switch while the remote agent reports a pending transition', () => {
    const view = render(<HardwareModeSwitch targetId="rebecca" enabled onSetMode={vi.fn(async () => {})}
      status={{ ...status, operation: { state: 'pending', phase: 'applying' } }} />);
    expect((screen.getByRole('button', { name: 'Hybrid' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText('Mode transition pending')).toBeTruthy();
    view.rerender(<HardwareModeSwitch targetId="rebecca" enabled onSetMode={vi.fn(async () => {})}
      status={{ ...status, observedMode: 'mixed', operation: { state: 'failed', errorCode: 'strata_not_ready' } }} />);
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.getByRole('group', { name: 'rebecca mode' }).closest('.hardware-mode-switch-wrap')?.getAttribute('data-tooltip'))
      .toContain('Switch failed: strata_not_ready');
  });

  it('shows the TensorFold button and can switch to it', async () => {
    const onSetMode = vi.fn(async () => {});
    render(<HardwareModeSwitch targetId="rebecca" status={status} enabled onSetMode={onSetMode} />);
    expect(screen.getByRole('button', { name: 'TensorFold' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'TensorFold' }));
    expect(await screen.findByText('Switch to TensorFold?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm switch' }));
    await waitFor(() => expect(onSetMode).toHaveBeenCalledWith('tensorfold-exclusive'));
  });

  it('stays visible and disabled while the control status is stale', () => {
    const spark = { ...status, targetId: 'spark2', observedMode: 'miner-glm', modes: [
  { id: 'miner-dsv41', label: 'DS V4.1f', compactLabel: 'DS V4.1f' },
  { id: 'miner-glm', label: 'GLM 5.3', compactLabel: 'GLM 5.3' },
] };
    const view = render(<HardwareModeSwitch targetId="spark2" enabled onSetMode={vi.fn(async () => {})} status={spark} />);
    view.rerender(<HardwareModeSwitch targetId="spark2" enabled stale onSetMode={vi.fn(async () => {})} status={spark} />);
    const wrap = screen.getByRole('group', { name: 'spark2 mode' }).closest('.hardware-mode-switch-wrap');
    expect(wrap?.getAttribute('data-tooltip')).toBe('Status unavailable');
    expect(screen.queryByText('Stale')).toBeNull();
    const buttons = screen.getAllByRole('button', { name: /DS V4.1f|GLM 5.3/ }) as HTMLButtonElement[];
    expect(buttons).toHaveLength(2);
    expect(buttons.every((button) => button.disabled)).toBe(true);
  });
});
