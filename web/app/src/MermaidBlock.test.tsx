// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import MermaidBlock from './MermaidBlock';

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: vi.fn().mockRejectedValue(new Error('bad graph')) } }));

afterEach(cleanup);

it('falls back to readable source when a graph fails to render', async () => {
  const view = render(<MermaidBlock code="flowchart TD" />);
  await waitFor(() => expect(view.container.textContent).toContain('bad graph'));
  expect(view.container.textContent).toContain('flowchart TD');
});
