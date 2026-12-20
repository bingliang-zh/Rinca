// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ProviderInfo } from '../api';
import { ProviderDiagnostics } from './ProviderDiagnostics';
import styles from './ProviderDiagnostics.module.css';

afterEach(cleanup);

it('renders diagnostics inside its feature-owned hashed style scope', () => {
  const provider: ProviderInfo = {
    id: 'alpha', name: 'Alpha', configured: true, available: true,
    models: [{ id: 'alpha-chat', supportedEndpoints: ['chat'] }],
  };
  const view = render(<ProviderDiagnostics providers={[provider]} loading={false} onOpenSettings={vi.fn()} onOpenJson={vi.fn()} />);
  expect(view.container.firstElementChild?.classList.contains(styles.root)).toBe(true);
  expect(screen.getByText('Alpha')).toBeTruthy();
  expect(screen.getByText('alpha-chat')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open Alpha settings' })).toBeTruthy();
});
