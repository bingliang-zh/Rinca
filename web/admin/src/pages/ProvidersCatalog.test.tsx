// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ProvidersCatalog } from './ProvidersCatalog';
import styles from './ProvidersCatalog.module.css';

vi.mock('./LLMCatalog', () => ({ LLMCatalog: () => <div><input aria-label="LLM draft" /></div> }));
vi.mock('./ServiceCatalog', () => ({ ServiceCatalog: () => <div><input aria-label="Extra draft" /></div> }));

afterEach(cleanup);
function CurrentPath() { return <output data-testid="route-path">{useLocation().pathname}</output>; }

describe('providers catalog navigation', () => {
  it('has LLM and Extra tabs without discarding draft input', () => {
    render(<MemoryRouter><ProvidersCatalog /><CurrentPath /></MemoryRouter>);
    expect(screen.getByTestId('route-path').textContent).toBe('/');
    expect(screen.getByLabelText('LLM draft').closest(`.${styles.pane}`)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('LLM draft'), { target: { value: 'unsaved' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Extra' }));
    expect(screen.getByTestId('route-path').textContent).toBe('/providers/extra');
    fireEvent.change(screen.getByLabelText('Extra draft'), { target: { value: 'unsaved extra' } });
    fireEvent.click(screen.getByRole('tab', { name: 'LLM' }));
    expect(screen.getByTestId('route-path').textContent).toBe('/providers');
    expect((screen.getByLabelText('LLM draft') as HTMLInputElement).value).toBe('unsaved');
    fireEvent.click(screen.getByRole('tab', { name: 'Extra' }));
    expect(screen.getByRole('tab', { name: 'Extra' }).getAttribute('aria-selected')).toBe('true');
    expect((screen.getByLabelText('Extra draft') as HTMLInputElement).value).toBe('unsaved extra');
  });

  it('redirects legacy tab queries to canonical paths', async () => {
    render(<MemoryRouter initialEntries={['/providers?tab=extra']}><ProvidersCatalog /><CurrentPath /></MemoryRouter>);
    expect(screen.getByRole('tab', { name: 'Extra' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('Extra draft')).toBeTruthy();
    expect((await screen.findByTestId('route-path')).textContent).toBe('/providers/extra');
  });
});
