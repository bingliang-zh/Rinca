// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LangProvider } from '../i18n/i18n';
import { WorkspaceEmpty } from './WorkspaceEmpty';

afterEach(() => { cleanup(); localStorage.clear(); });
it('shows the first-workspace action in Chinese', () => {
  localStorage.setItem('ai-proxy-hub.app.lang', 'zh');
  const ui = render(<LangProvider><WorkspaceEmpty onCreate={vi.fn()} /></LangProvider>);
  expect(ui.getByRole('button', { name: '+ 创建' })).toBeTruthy();
});
