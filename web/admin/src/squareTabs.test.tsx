// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SquareTabs } from '@hub/shared';

describe('SquareTabs (shared square band tab bar)', () => {
  const tabs = [
    { value: 'usage', label: 'Usage' },
    { value: 'settings', label: 'Settings' },
  ];
  const three = [...tabs, { value: 'audit', label: 'Audit' }];

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders the tablist with the active tab selected and roving tabindex', () => {
    render(
      <SquareTabs idPrefix="llm-catalog" tabs={tabs} value="usage" onChange={() => {}} ariaLabel="Sections" />,
    );
    const list = screen.getByRole('tablist', { name: 'Sections' });
    expect(list.className).toContain('square-tabs');
    const [usage, settings] = screen.getAllByRole('tab');
    expect(usage.getAttribute('aria-selected')).toBe('true');
    expect(usage.getAttribute('data-active')).toBe('true');
    expect(usage.tabIndex).toBe(0);
    expect(settings.getAttribute('aria-selected')).toBe('false');
    expect(settings.getAttribute('data-active')).toBe('false');
    expect(settings.tabIndex).toBe(-1);
    expect(document.getElementById('llm-catalog-tab-usage')).toBe(usage);
  });

  it('selects the clicked tab', () => {
    const onChange = vi.fn();
    render(<SquareTabs idPrefix="p" tabs={tabs} value="usage" onChange={onChange} ariaLabel="Sections" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(onChange).toHaveBeenCalledWith('settings');
  });

  it('moves the selection with arrow keys (wrapping) and Home/End', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SquareTabs idPrefix="p" tabs={three} value="usage" onChange={onChange} ariaLabel="Sections" />,
    );
    const list = screen.getByRole('tablist');
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('settings');
    rerender(<SquareTabs idPrefix="p" tabs={three} value="settings" onChange={onChange} ariaLabel="Sections" />);
    fireEvent.keyDown(list, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith('usage');
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenLastCalledWith('audit'); // wraps past the last tab
    fireEvent.keyDown(list, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith('audit');
    fireEvent.keyDown(list, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith('usage');
  });

  it('focuses the newly selected tab after an arrow navigation (MUI Tabs behavior)', () => {
    vi.useFakeTimers();
    render(
      <SquareTabs idPrefix="p" tabs={tabs} value="usage" onChange={() => {}} ariaLabel="Sections" />,
    );
    const list = screen.getByRole('tablist');
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    vi.runAllTimers();
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Settings' }));
  });
});
