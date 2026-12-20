import { VIEWS, clamp } from './data.js';

export const GAP = 1;
// One ratio range for every pane pair: normalize clamps stored values and
// arrange clamps live resizes, so they must agree.
export const LIMITS = [.15, .85];
let sequence = 0;
const id = () => `pane-${Date.now().toString(36)}-${sequence++}`;
export const pane = (view = 'rich', session = null) => ({ type: 'pane', id: id(), view, session });
export const defaultTree = () => ({ type: 'split', id: id(), dir: 'h', ratio: .35,
  a: pane('sessions'), b: pane('rich', 's1') });

export function normalize(node) {
  if (!node || typeof node !== 'object') return pane();
  if (node.type === 'split' && ['h', 'v'].includes(node.dir) && node.a && node.b) {
    const ratio = Number(node.ratio);
    return { type: 'split', id: id(), dir: node.dir,
      ratio: Number.isFinite(ratio) ? clamp(ratio, ...LIMITS) : .5,
      a: normalize(node.a), b: normalize(node.b) };
  }
  return pane(Object.hasOwn(VIEWS, node.view) ? node.view : 'rich',
    typeof node.session === 'string' ? node.session : null);
}

export const strip = node => node.type === 'split'
  ? { type: 'split', dir: node.dir, ratio: node.ratio, a: strip(node.a), b: strip(node.b) }
  : { type: 'pane', view: node.view, session: node.session };
export const collectPanes = node => node.type === 'pane' ? [node]
  : [...collectPanes(node.a), ...collectPanes(node.b)];
export function replaceNode(node, target, update) {
  if (node.id === target) return update(node);
  if (node.type === 'pane') return node;
  const a = replaceNode(node.a, target, update), b = replaceNode(node.b, target, update);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}
// The one place an edge becomes a branch: left/top put the new leaf first.
const branch = (edge, first, second) => ({ type: 'split', id: id(),
  dir: edge === 'left' || edge === 'right' ? 'h' : 'v', ratio: .5,
  a: edge === 'left' || edge === 'top' ? first : second,
  b: edge === 'left' || edge === 'top' ? second : first });
const isEdge = edge => ['left', 'right', 'top', 'bottom'].includes(edge);

export function splitPane(tree, target, edge) {
  if (!isEdge(edge)) return tree;
  return replaceNode(tree, target, source => {
    if (source.type !== 'pane') return source;
    return branch(edge, pane(source.view, source.session), source);
  });
}
export function removePane(node, target) {
  if (node.type === 'pane') return node;
  if (node.a.id === target) return node.b;
  if (node.b.id === target) return node.a;
  return { ...node, a: removePane(node.a, target), b: removePane(node.b, target) };
}
export function movePane(tree, sourceId, targetId, edge) {
  const panes = collectPanes(tree), source = panes.find(p => p.id === sourceId);
  if (!source || sourceId === targetId || !panes.some(p => p.id === targetId) || !isEdge(edge)) return tree;
  return replaceNode(removePane(tree, sourceId), targetId, target => branch(edge, source, target));
}
export function reorderPanes(tree, sourceId, targetId, after = false) {
  const panes = collectPanes(tree), source = panes.find(p => p.id === sourceId);
  if (!source || sourceId === targetId || !panes.some(p => p.id === targetId)) return tree;
  const ordered = panes.filter(p => p !== source);
  ordered.splice(ordered.findIndex(p => p.id === targetId) + Number(after), 0, source);
  let index = 0;
  const fill = node => node.type === 'pane' ? ordered[index++] : { ...node, a: fill(node.a), b: fill(node.b) };
  return fill(tree);
}
export function dropZone(x, y, width, height) {
  const distances = [x / width, 1 - x / width, y / height, 1 - y / height];
  return ['left', 'right', 'top', 'bottom'][distances.indexOf(Math.min(...distances))];
}

export function arrange(tree, width, height, gap = GAP) {
  const panes = [], dividers = [];
  function visit(node, rect) {
    if (node.type === 'pane') { panes.push({ node, rect }); return; }
    const horizontal = node.dir === 'h';
    const axis = horizontal ? 'width' : 'height';
    const start = horizontal ? 'left' : 'top';
    const limits = LIMITS;
    const spacing = Math.min(gap, rect[axis]);
    const available = rect[axis] - spacing;
    // Rounding here keeps every pane and divider edge on a whole pixel.
    // Fractional edges make each 1px divider antialias into a 2px blur, and
    // they shift the header controls onto half pixels for the same reason.
    const first = Math.round(available * clamp(node.ratio, ...limits));
    visit(node.a, { ...rect, [axis]: first });
    dividers.push({ node, parent: rect, limits,
      rect: { ...rect, [start]: rect[start] + first, [axis]: spacing } });
    visit(node.b, { ...rect, [start]: rect[start] + first + spacing, [axis]: available - first });
  }
  visit(tree, { left: 0, top: 0, width, height });
  return { panes, dividers };
}
