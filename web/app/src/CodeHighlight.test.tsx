// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import CodeHighlight from './CodeHighlight';

afterEach(cleanup);

it('highlights a supported language and keeps the source accessible', async () => {
  const view = render(<CodeHighlight language="ts" code="const answer = 42;" />);
  await waitFor(() => expect(view.container.querySelector('.hljs-keyword')).not.toBeNull());
  expect(view.container.textContent).toContain('answer');
});
