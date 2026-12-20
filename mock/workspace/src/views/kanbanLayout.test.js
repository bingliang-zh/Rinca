import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBoard, moveCard } from './kanbanLayout.js';

test('board normalization retains device order and includes each session once', () => {
  const board = normalizeBoard({ devices: [{ id: 'spark', collapsed: true }],
    cards: { todo: ['s2', 's2', 'unknown'], progress: ['s2'] } });
  assert.equal(board.devices[0].id, 'spark');
  assert.equal(board.devices[0].collapsed, true);
  assert.equal(Object.values(board.cards).flat().length, 7);
  assert.deepEqual(board.cards.todo.slice(0, 1), ['s2']);
});
test('moves cannot cross devices and reorder within a device column', () => {
  const board = normalizeBoard(null);
  assert.equal(moveCard(board, 's2', 'spark', 'todo'), board);
  const moved = moveCard(board, 's2', 'riko', 'progress', 's1');
  assert.equal(moved.cards.progress[0], 's2');
});
