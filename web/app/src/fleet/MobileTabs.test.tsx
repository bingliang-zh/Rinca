// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LangProvider } from '../i18n/i18n';
import MobileTabs from './MobileTabs';
import type { PaneNode } from './types';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const panes: PaneNode[] = [
  { kind: 'pane', id: 'p1', view: 'chat', session: 's1' },
  { kind: 'pane', id: 'p2', view: 'chat', session: 's2' },
];

const pointer = (type: string, init: { pointerId: number; clientX: number; clientY: number }) =>
  Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: init.clientX, clientY: init.clientY }), {
    pointerId: init.pointerId,
    isPrimary: true,
  });

it('does not capture the pointer before long-press so horizontal swipe scrolling stays native', () => {
  vi.useFakeTimers();
  const select = vi.fn(), reorder = vi.fn();
  const ui = render(
    <LangProvider>
      <MobileTabs panes={panes} activeId="p1" label={p => ({ prefix: 'Chat', name: p.id })} select={select} reorder={reorder} />
    </LangProvider>,
  );
  const tab = ui.getByRole('button', { name: /p1/i });
  const capture = vi.fn();
  tab.setPointerCapture = capture;
  tab.hasPointerCapture = () => false;

  fireEvent(tab, pointer('pointerdown', { pointerId: 1, clientX: 50, clientY: 10 }));
  expect(capture).not.toHaveBeenCalled();

  fireEvent(tab, pointer('pointermove', { pointerId: 1, clientX: 80, clientY: 10 }));
  act(() => { vi.advanceTimersByTime(400); });
  expect(capture).not.toHaveBeenCalled();

  // Long-press without swiping still activates reorder and captures the pointer.
  fireEvent(tab, pointer('pointerdown', { pointerId: 2, clientX: 50, clientY: 10 }));
  act(() => { vi.advanceTimersByTime(360); });
  expect(capture).toHaveBeenCalledExactlyOnceWith(2);
});
