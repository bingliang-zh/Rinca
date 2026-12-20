// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { useSettingsDraft } from './useSettingsDraft';
afterEach(cleanup);
it('starts empty, removes deep reverts, and preserves edits made while saving', () => {
  const { result } = renderHook(() => useSettingsDraft({ nested: { url: 'old', enabled: true }, models: ['a'] }));
  expect(result.current.changedSettings).toEqual({});
  act(() => result.current.update(current => ({ ...current, nested: { ...current.nested, url: 'new' } })));
  expect(result.current.changedSettings).toEqual({ nested: { url: 'new' } });
  const submitted = result.current.changedSettings;
  act(() => result.current.update(current => ({ ...current, nested: { ...current.nested, url: 'newer' } })));
  act(() => result.current.acknowledge(submitted));
  expect(result.current.saved.nested.url).toBe('new');
  expect(result.current.current.nested.url).toBe('newer');
  expect(result.current.dirty).toBe(true);
  act(() => result.current.update(current => ({ ...current, nested: { ...current.nested, url: 'new' } })));
  expect(result.current.changedSettings).toEqual({});
  expect(result.current.dirty).toBe(false);
});
