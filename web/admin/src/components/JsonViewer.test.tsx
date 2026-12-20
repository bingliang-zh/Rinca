// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { JsonViewer } from './JsonViewer';

describe('JsonViewer', () => {
  it('renders nested JSON with the original expand depth and scalar values', () => {
    const { container } = render(<JsonViewer value={{ name: 'fixture', nested: { count: 3 }, empty: null }} />);
    const nodes = [...container.querySelectorAll('details')];
    expect(nodes).toHaveLength(2);
    expect(nodes[0].open).toBe(true);
    expect(nodes[1].open).toBe(true);
    expect(container.textContent).toContain('"fixture"');
    expect(container.textContent).toContain('3');
    expect(container.textContent).toContain('null');
  });
});
