// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { LoginPage } from './LoginPage';
import styles from './LoginPage.module.css';
import { LangProvider } from './i18n/i18n';

it('uses hashed feature-owned classes for the login surface', () => {
  const { container } = render(<LangProvider><LoginPage onSubmit={() => {}} /></LangProvider>);
  expect(container.firstElementChild?.className).toBe(styles.page);
  expect(screen.getByRole('heading').parentElement?.className).toBe(styles.card);
});

it('keeps the sign-in error presentation owned by the login page', () => {
  render(<LangProvider><LoginPage onSubmit={() => {}} initialError="Invalid token" /></LangProvider>);
  expect(screen.getByText('Invalid token').classList.contains(styles.error)).toBe(true);
});
