// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProviderStatusSummary } from './ProviderStatusSummary';
import styles from './ProviderStatusSummary.module.css';

afterEach(cleanup);

it('defaults to enabled and preserves access state when disabled', () => {
  const onAccessChange = vi.fn();
  const props = {
    mode: 'access' as const,
    entries: [{ key: 'deepseek', label: 'DeepSeek official', tone: 'ok' as const, stateLabel: 'Ready' }],
    access: { deepseek: true },
    onAccessChange,
  };
  const view = render(<ProviderStatusSummary {...props} />);
  const toggle = screen.getByRole('switch', { name: 'DeepSeek official access' }) as HTMLInputElement;
  expect(toggle.disabled).toBe(false);
  expect(toggle.closest('[data-provider-summary-access][data-provider-summary]')).toBeTruthy();
  view.rerender(<ProviderStatusSummary {...props} enabled={false} />);
  expect(toggle.disabled).toBe(true);
  expect(screen.getByText('DeepSeek official').closest(`.${styles.item}`)?.getAttribute('data-enabled')).toBe('false');
  expect(toggle.checked).toBe(true);
  toggle.click();
  expect(onAccessChange).not.toHaveBeenCalled();
  view.rerender(<ProviderStatusSummary {...props} enabled />);
  expect(toggle.disabled).toBe(false);
  expect(screen.getByText('DeepSeek official').closest(`.${styles.item}`)?.getAttribute('data-enabled')).toBe('true');
  expect(toggle.checked).toBe(true);
});
