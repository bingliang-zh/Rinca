// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { ApiKeyNameVisibilityProvider, useApiKeyNameVisibility, API_KEY_NAMES_VISIBLE_KEY, MASKED_API_KEY_NAME } from './apiKeyNameVisibility';
import { ApiKeyNameVisibilitySwitch } from './ApiKeyNameVisibilitySwitch';
function Probe() {
  const { showKeyNames, displayName, toggle } = useApiKeyNameVisibility();
  return (
    <>
      <span data-testid="name">{displayName('production')}</span>
      <ApiKeyNameVisibilitySwitch showKeyNames={showKeyNames} onChange={toggle} />
    </>
  );
}
/*
 * The control is the monochrome icon-button switch (DESIGN §4): a real
 * <button type="button" role="switch"> whose single glyph flips between
 * the open and closed eye. Native button semantics own keyboard
 * activation, so the test only asserts the button form — no custom
 * keydown wiring.
 */
describe('global API-key name visibility', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());
  it('starts visible and persists the hidden state after the eye switch is clicked', () => {
    const view = render(<ApiKeyNameVisibilityProvider><Probe /></ApiKeyNameVisibilityProvider>);
    const toggle = view.getByRole('switch', { name: 'Show API key names' });
    expect(view.getByTestId('name').textContent).toBe('production');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.querySelector('path[d="m4 4 16 16"]')).toBeNull();
    fireEvent.click(toggle);
    expect(view.getByTestId('name').textContent).toBe(MASKED_API_KEY_NAME);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(localStorage.getItem(API_KEY_NAMES_VISIBLE_KEY)).toBe('false');
    expect(toggle.querySelector('path[d="m4 4 16 16"]')).toBeTruthy();
  });
  it('restores a persisted hidden state without putting the original name in the display', () => {
    localStorage.setItem(API_KEY_NAMES_VISIBLE_KEY, 'false');
    const view = render(<ApiKeyNameVisibilityProvider><Probe /></ApiKeyNameVisibilityProvider>);
    expect(view.getByTestId('name').textContent).toBe(MASKED_API_KEY_NAME);
    expect(view.getByRole('switch', { name: 'Show API key names' }).getAttribute('aria-checked')).toBe('false');
  });
  it('is a native button so the browser owns keyboard activation and focus', () => {
    const view = render(<ApiKeyNameVisibilityProvider><Probe /></ApiKeyNameVisibilityProvider>);
    const toggle = view.getByRole('switch', { name: 'Show API key names' });
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle.getAttribute('type')).toBe('button');
  });
});
