import { test } from 'vitest';
import assert from 'node:assert/strict';
import { GAP, reorderPanes, arrange, collectPanes, defaultTree, normalize, bindLegacyRuntime, pane, splitPane, movePane, dropZone, removePane, strip, navigatePane, stepPane } from './tree';

test('split, directional move and close retain surviving pane identities', () => {
  const original = pane('rich', 's3');
  const tree = splitPane(original, original.id, 'right');
  assert.equal(tree.a, original);
  const moved = movePane(tree, original.id, tree.b.id, 'bottom');
  assert.equal(moved.dir, 'v');
  assert.equal(moved.b, original);
  assert.equal(removePane(moved, moved.a.id), original);
  assert.equal(removePane(original, original.id), original);
});
test('layout follows split ratios without recursive minimum pane sizes', () => {
  const source = pane();
  let tree = splitPane(source, source.id, 'right');
  tree = splitPane(tree, tree.b.id, 'bottom');
  tree.ratio = .2;
  const layout = arrange(tree, 700, 300);
  assert.equal(layout.panes.length, 3);
  assert.equal(layout.panes[0].rect.width + layout.panes[1].rect.width + GAP, 700);
  assert.equal(layout.panes[1].rect.height + layout.panes[2].rect.height + GAP, 300);
  assert.ok([...layout.panes, ...layout.dividers].every(({ rect }) =>
    Number.isInteger(rect.left) && Number.isInteger(rect.width)), 'edges land on whole pixels');
});
test('stored trees normalize invalid ratios and untrusted view/session values', () => {
  const tree = normalize({ type: 'split', dir: 'h', ratio: 'bad',
    a: { view: '__proto__', session: {} }, b: { view: 'tui', session: 's3' } });
  assert.equal(tree.ratio, .5);
  assert.equal(normalize({ view: 'rich', session: 'legacy' }, 'legacy-default').runtime, 'legacy-default');
  assert.equal(normalize({ view: 'rich', session: 'legacy' }, 'device-a').runtime, 'device-a');
  assert.deepEqual(collectPanes(tree).map(({ view, session }) => ({ view, session })),
    [{ view: 'sessions', session: null }, { view: 'tui', session: 's3' }]);
});
test('directional moves collapse the old branch and reject invalid drops', () => {
  const a = pane(), b = pane(), c = pane();
  const tree = { type: 'split', id: 'root', dir: 'h', ratio: .4, a,
    b: { type: 'split', id: 'nested', dir: 'v', ratio: .3, a: b, b: c } };
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    const moved = movePane(tree, c.id, a.id, edge);
    assert.equal(moved.b, b);
    assert.equal(moved.a.dir, ['left', 'right'].includes(edge) ? 'h' : 'v');
    assert.equal(moved.a[['left', 'top'].includes(edge) ? 'a' : 'b'], c);
    assert.deepEqual(new Set(collectPanes(moved)), new Set([a, b, c]));
  }
  for (const [from, to, edge] of [[a.id, a.id, 'top'], ['external', b.id, 'left'], [a.id, b.id, 'center']])
    assert.equal(movePane(tree, from, to, edge), tree);
  assert.deepEqual([[1, 100], [399, 100], [200, 1], [200, 199]].map(([x, y]) => dropZone(x, y, 400, 200)), ['left', 'right', 'top', 'bottom']);
});
test('repeated splits survive persistence beyond the former depth limit', () => {
  let tree = pane();
  for (let i = 0; i < 12; i++) tree = splitPane(tree, collectPanes(tree)[0].id, 'right');
  assert.equal(collectPanes(normalize(JSON.parse(JSON.stringify(tree)))).length, 13);
  const { panes, dividers } = arrange(tree, 700, 100);
  assert.ok(dividers.every(({ rect, parent }) => rect.width <= parent.width));
  assert.ok([...panes, ...dividers].every(({ rect }) => rect.width >= 0
    && rect.left + rect.width <= 700 + 1e-6));
});
test('tab reorder inserts existing leaves while retaining split structure and ratios', () => {
  const a = pane('sessions'), b = pane('rich', 's1'), c = pane('tui', 's2');
  const tree = { type: 'split', id: 'root', dir: 'v', ratio: .4, a,
    b: { type: 'split', id: 'nested', dir: 'h', ratio: .3, a: b, b: c } };
  const moved = reorderPanes(tree, a.id, c.id, true);
  assert.deepEqual(collectPanes(moved), [b, c, a]);
  assert.deepEqual({ ...moved, a: tree.a, b: { ...moved.b, a: b, b: c } }, tree);
  assert.deepEqual(collectPanes(reorderPanes(moved, a.id, b.id, false)), [a, b, c]);
  assert.equal(reorderPanes(tree, a.id, 'external', false), tree);
  assert.equal(reorderPanes(tree, a.id, a.id, true), tree);
});
test('directional creation places a fresh leaf beside the pane it came from', () => {
  const source = pane('tui', 's3');
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    const tree = splitPane(source, source.id, edge), first = ['left', 'top'].includes(edge);
    assert.equal(tree.dir, ['left', 'right'].includes(edge) ? 'h' : 'v');
    assert.equal(tree[first ? 'b' : 'a'], source);
    // A split opens a window the way a first window opens, not a copy of the
    // pane it came from, so the two surfaces are never the same session.
    assert.notEqual(tree[first ? 'a' : 'b'].id, source.id);
    assert.deepEqual({ ...tree[first ? 'a' : 'b'], id: 'fresh' }, { ...defaultTree(), id: 'fresh' });
  }
  assert.equal(splitPane(source, source.id, 'invalid'), source);
});

test('stored Chat panes require a selected session', () => {
  assert.equal(normalize({ view: 'rich', session: null }).view, 'sessions');
  assert.equal(normalize({ view: 'tui', session: 'chosen' }).view, 'tui');
});

test('persists complete leaf navigation and runtime across both branches', () => {
  let node = pane('sessions');
  for (let i = 0; i < 25; i++) node = navigatePane(node, { view: i % 2 ? 'devices' : 'sessions' });
  node = navigatePane(node, { view: 'rich', session: 'same', runtime: 'device-a' });
  node = navigatePane(node, { view: 'rich', session: 'same', runtime: 'device-b' });
  node = stepPane(node, 'back');
  assert.equal(node.runtime, 'device-a');
  const restored = normalize(strip(node));
  assert.deepEqual(restored.history, node.history);
  assert.equal(stepPane(restored, 'forward').runtime, 'device-b');
  assert.equal(navigatePane(restored, { view: 'kanban' }).history.future.length, 0);
  let first = restored;
  while (first.history.past.length) first = stepPane(first, 'back');
  assert.equal(first.view, 'sessions');
  assert.equal(first.history.future.length, 26);
});

test('treats rich and TUI as one chat navigation location', () => {
  let node = navigatePane(pane('sessions'), { view: 'rich', session: 'same', runtime: 'device-a' });
  const past = node.history;
  node = navigatePane(node, { view: 'tui' });
  assert.equal(node.view, 'tui');
  assert.deepEqual(node.history, past);
  node = navigatePane(node, { view: 'sessions' });
  assert.equal(node.history.past.at(-1)?.view, 'tui');
});

test('preserves node IDs across storage and assigns deterministic IDs to legacy trees', () => {
  const old = { type: 'split', dir: 'h', ratio: .5, a: { type: 'pane', view: 'sessions' }, b: { type: 'pane', view: 'devices' } };
  const first = normalize(old), second = normalize(old);
  assert.equal(first.id, second.id);
  assert.deepEqual(collectPanes(first).map(p => p.id), collectPanes(second).map(p => p.id));
  assert.deepEqual(normalize(strip(first)), first);
  assert.notEqual(pane().id, pane().id);
});

test('binds legacy sessions and history to the gateway default without navigating', () => {
  const source = normalize({ view: 'rich', session: 's', history: { past: [{ view: 'rich', session: 'old' }],
    future: [{ view: 'rich', session: 'other', runtime: 'device-b' }] } }, 'legacy-default');
  const bound = bindLegacyRuntime(source, 'device-a');
  assert.equal(bound.runtime, 'device-a');
  assert.equal(bound.history.past[0].runtime, 'device-a');
  assert.equal(bound.history.future[0].runtime, 'device-b');
  assert.equal(bindLegacyRuntime(bound, 'device-a'), bound);
});
