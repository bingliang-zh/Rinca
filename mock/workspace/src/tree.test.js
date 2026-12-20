import test from 'node:test';
import assert from 'node:assert/strict';
import { GAP, reorderPanes, arrange, collectPanes, normalize, pane, splitPane, movePane, dropZone, removePane } from './tree.js';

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
  assert.deepEqual(collectPanes(tree).map(({ view, session }) => ({ view, session })),
    [{ view: 'rich', session: null }, { view: 'tui', session: 's3' }]);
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
test('directional creation places only the new leaf on the requested side', () => {
  const source = pane('tui', 's3');
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    const tree = splitPane(source, source.id, edge), first = ['left', 'top'].includes(edge);
    assert.equal(tree.dir, ['left', 'right'].includes(edge) ? 'h' : 'v');
    assert.equal(tree[first ? 'b' : 'a'], source);
    assert.deepEqual({ ...tree[first ? 'a' : 'b'], id: source.id }, source);
  }
  assert.equal(splitPane(source, source.id, 'invalid'), source);
});
