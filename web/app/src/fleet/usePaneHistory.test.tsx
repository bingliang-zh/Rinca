// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { navigatePane, pane } from './tree';
import usePaneHistory from './usePaneHistory';
it('delegates back to the stored leaf', () => {
  const node = navigatePane(pane('devices'), { view: 'sessions' }), update = vi.fn();
  const { result } = renderHook(() => usePaneHistory(node, update));
  result.current.back();
  expect(update.mock.calls[0][1](node).view).toBe('devices');
});
