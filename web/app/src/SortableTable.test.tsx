// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DetailToggle, SortableTh } from '../../shared/src/components/SortableTable';
import styles from '../../shared/src/components/SortableTable.module.css';

afterEach(cleanup);

it('keeps sort controls styled and operable by keyboard', () => {
  const sort = vi.fn();
  const view = render(<table><thead><tr><SortableTh column="model" label="Model"
    sort={{ column: null, direction: null }} onSort={sort} /></tr></thead></table>);
  const header = screen.getByRole('button', { name: /Model/ });
  expect(header.classList.contains(styles.header)).toBe(true);
  expect(header.querySelector('span')?.classList.contains(styles.active)).toBe(false);
  fireEvent.keyDown(header, { key: 'Enter' });
  expect(sort).toHaveBeenCalledWith('model');
  view.rerender(<table><thead><tr><SortableTh column="model" label="Model"
    sort={{ column: 'model', direction: 'asc' }} onSort={sort} /></tr></thead></table>);
  expect(header.getAttribute('aria-sort')).toBe('ascending');
  expect(header.querySelector('span')?.classList.contains(styles.active)).toBe(true);
});

it('preserves the detail-toggle hook and click behavior', () => {
  const toggle = vi.fn();
  render(<DetailToggle expanded={false} onClick={toggle} />);
  const button = screen.getByRole('button', { name: 'Detail' });
  expect(button.classList.contains('detail-toggle')).toBe(true);
  expect(button.classList.contains(styles.detail)).toBe(true);
  fireEvent.click(button);
  expect(toggle).toHaveBeenCalledOnce();
});
