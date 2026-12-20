// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { LangProvider } from '../i18n/i18n';
import { DeepSeekHarnessPage } from './DeepSeekHarnessPage';
afterEach(cleanup);
it('documents scoped provider URLs, credentials, discovery, and thinking compatibility', () => {
  const view = render(<LangProvider><DeepSeekHarnessPage /></LangProvider>);
  const text = view.container.textContent ?? '';
  expect(text).toContain('/api/deepseek/v1');
  expect(text).toContain('/api/self-host/v1');
  expect(text).toContain('/api/v1/models');
  expect(text).toContain('thinkingFormat: deepseek');
  expect(text).toContain('AI_PROXY_HUB_API_KEY');
});
