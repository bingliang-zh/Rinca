// @vitest-environment jsdom
import { cleanup, renderHook, act } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import useRuntimeSelection from './useRuntimeSelection';
afterEach(() => { cleanup(); localStorage.clear(); });
it('restores the selected device before requests and isolates API-key namespaces', () => {
  const device = '5b98c422-9f90-444e-aa41-b3b5cef11e5d';
  const first = renderHook(() => useRuntimeSelection('owner-secret-a'));
  act(() => first.result.current[1](device)); first.unmount();
  const restored = renderHook(({ token }) => useRuntimeSelection(token), { initialProps: { token: 'owner-secret-a' } });
  expect(restored.result.current[0]).toBe(device);
  restored.rerender({ token: 'owner-secret-b' }); expect(restored.result.current[0]).toBe('');
  restored.rerender({ token: 'owner-secret-a' }); expect(restored.result.current[0]).toBe(device);
  expect(Object.keys(localStorage).join()).not.toContain('owner-secret');
  act(() => restored.result.current[1](''));
  expect(restored.result.current[0]).toBe('');
});
