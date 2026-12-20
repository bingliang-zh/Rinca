import { expect, it } from 'vitest';
import { layoutChanges } from './layoutChanges';

it('emits guarded field changes and treats history arrays atomically', () => {
  expect(layoutChanges({ root: { a: 1, past: ['a'], b: 2 } }, { root: { a: 3, past: ['a', 'b'], b: 2 } })).toEqual([
    { path: ['root', 'a'], before: { present: true, value: 1 }, after: { present: true, value: 3 } },
    { path: ['root', 'past'], before: { present: true, value: ['a'] }, after: { present: true, value: ['a', 'b'] } },
  ]);
  expect(layoutChanges(null, { root: {} })[0].path).toEqual([]);
});

it('keeps a leaf update atomic so simultaneous edits to it conflict', () => {
  const old = { type: 'pane', id: 'a', view: 'sessions', session: null };
  const next = { ...old, view: 'rich', session: 's1' };
  expect(layoutChanges({ root: old }, { root: next })).toEqual([
    { path: ['root'], before: { present: true, value: old }, after: { present: true, value: next } },
  ]);
});
