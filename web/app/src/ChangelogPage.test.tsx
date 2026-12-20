// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LangProvider } from './i18n/i18n';
import { ChangelogPage } from './ChangelogPage';

describe('ChangelogPage styles', () => {
  it('renders entries with feature-owned CSS module classes', () => {
    const { container } = render(<LangProvider><ChangelogPage /></LangProvider>);
    const header = container.querySelector('header');
    const list = container.querySelector('header + div');
    const entry = screen.getAllByRole('article')[0];

    expect(header?.className).toBeTruthy();
    expect(list?.className).toBeTruthy();
    expect(entry.className).toBeTruthy();
    expect(container.querySelector('.changelog-entry')).toBeNull();
  });
});
