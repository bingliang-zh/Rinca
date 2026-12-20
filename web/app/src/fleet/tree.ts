import { VIEWS, VIEW_ALIASES, clamp, isChat, type PaneView } from './data';
import type { DividerNode, PaneEdge, PaneNode, PaneLocation, PaneRect, PaneTree, PositionedPane, SplitNode, StoredTree } from './types';

export const GAP = 1;
// One ratio range for every pane pair: normalize clamps stored values and
// arrange clamps live resizes, so they must agree.
export const LIMITS: [number, number] = [.15, .85];
let sequence = 0;
const id = () => `pane-${globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${sequence++}`}`;
export const pane = (view: PaneView = 'rich', session: string | null = null): PaneNode =>
  ({ type: 'pane', id: id(), view, session });
// One pane to start. Devices is the entry point because a first visit has no
// runtime bound to the key yet, so every other pane would have nothing to
// show; the user opens what they want from there.
export const defaultTree = (): PaneTree => pane('devices');

export function normalize(node: unknown, fallbackRuntime = 'managed', path = 'root'): PaneTree {
  if (!node || typeof node !== 'object') return { ...pane('sessions'), id: `legacy-${path}` };
  const raw = node as Record<string, unknown>;
  if (raw.type === 'split' && ['h', 'v'].includes(String(raw.dir)) && raw.a && raw.b) {
    const ratio = Number(raw.ratio);
    const normalized: PaneTree = { type: 'split', id: typeof raw.id === 'string' && raw.id ? raw.id : `legacy-${path}`, dir: raw.dir as 'h' | 'v',
      ratio: Number.isFinite(ratio) ? clamp(ratio, ...LIMITS) : .5,
      a: normalize(raw.a, fallbackRuntime, `${path}-a`), b: normalize(raw.b, fallbackRuntime, `${path}-b`) };
    return normalized;
  }
  const alias = VIEW_ALIASES[String(raw.view)] as PaneView | undefined;
  const view = alias ?? raw.view as PaneView;
  const session = typeof raw.session === 'string' && raw.session.trim() ? raw.session : null;
  const next: PaneView = Object.hasOwn(VIEWS, view) ? view : 'sessions';
  const runtime = typeof raw.runtime === 'string' && raw.runtime ? raw.runtime : session ? fallbackRuntime : null;
  const location = (value: unknown): PaneLocation | null => {
    if (!value || typeof value !== 'object') return null;
    const item = value as Record<string, unknown>, view = item.view as PaneView;
    if (!Object.hasOwn(VIEWS, view)) return null;
    const session = typeof item.session === 'string' && item.session.trim() ? item.session : null;
    if (isChat(view) && !session) return null;
    return { view, session, runtime: typeof item.runtime === 'string' && item.runtime ? item.runtime : session ? fallbackRuntime : null };
  };
  const history = raw.history && typeof raw.history === 'object' ? raw.history as Record<string, unknown> : {};
  const entries = (value: unknown) => Array.isArray(value) ? value.map(location).filter((item): item is PaneLocation => !!item) : [];
  return { ...pane(isChat(next) && !session ? 'sessions' : next, session), id: typeof raw.id === 'string' && raw.id ? raw.id : `legacy-${path}`, runtime,
    history: { past: entries(history.past), future: entries(history.future) } };
}

export const strip = (node: PaneTree): StoredTree => node.type === 'split'
  ? { type: 'split', id: node.id, dir: node.dir, ratio: node.ratio, a: strip(node.a), b: strip(node.b) }
  : { type: 'pane', id: node.id, view: node.view, session: node.session, runtime: node.runtime ?? null, history: node.history ?? { past: [], future: [] } };
const currentLocation = (node: PaneNode): PaneLocation => ({ view: node.view, session: node.session, runtime: node.runtime ?? null });
export function navigatePane(node: PaneNode, change: Partial<PaneLocation>): PaneNode {
  const next = { ...currentLocation(node), ...change }, current = currentLocation(node);
  if (next.view === current.view && next.session === current.session && next.runtime === current.runtime) return node;
  // Rich and TUI are two renderers for the same chat location; switching them
  // changes presentation, not the leaf's navigation history.
  if (isChat(current.view) && isChat(next.view) && next.session === current.session
    && next.runtime === current.runtime) return { ...node, view: next.view };
  const history = node.history ?? { past: [], future: [] };
  return { ...node, ...next, history: { past: [...history.past, current], future: [] } };
}
export function stepPane(node: PaneNode, direction: 'back' | 'forward'): PaneNode {
  const history = node.history ?? { past: [], future: [] }, back = direction === 'back';
  const next = back ? history.past.at(-1) : history.future[0];
  if (!next) return node;
  return { ...node, ...next, history: back
    ? { past: history.past.slice(0, -1), future: [currentLocation(node), ...history.future] }
    : { past: [...history.past, currentLocation(node)], future: history.future.slice(1) } };
}
// Resolve legacy gateway routing without treating migration as navigation.
export function bindLegacyRuntime(node: PaneTree, device: string): PaneTree {
  if (!device || device === 'legacy-default') return node;
  if (node.type === 'split') {
    const a = bindLegacyRuntime(node.a, device), b = bindLegacyRuntime(node.b, device);
    return a === node.a && b === node.b ? node : { ...node, a, b };
  }
  const bind = <T extends PaneLocation>(location: T): T => location.session && location.runtime === 'legacy-default'
    ? { ...location, runtime: device } : location;
  const current = bind(node), history = node.history;
  if (!history) return current;
  const past = history.past.map(bind), future = history.future.map(bind);
  return current === node && past.every((item, i) => item === history.past[i]) && future.every((item, i) => item === history.future[i])
    ? node : { ...current, history: { past, future } };
}

export const collectPanes = (node: PaneTree): PaneNode[] => node.type === 'pane' ? [node]
  : [...collectPanes(node.a), ...collectPanes(node.b)];
export function replaceNode(node: PaneTree, target: string, update: (pane: PaneTree) => PaneTree): PaneTree {
  if (node.id === target) return update(node);
  if (node.type === 'pane') return node;
  const a = replaceNode(node.a, target, update), b = replaceNode(node.b, target, update);
  return a === node.a && b === node.b ? node : { ...node, a, b };
}
// The one place an edge becomes a branch: left/top put the new leaf first.
const branch = (edge: PaneEdge, first: PaneTree, second: PaneTree): SplitNode => ({ type: 'split', id: id(),
  dir: edge === 'left' || edge === 'right' ? 'h' : 'v', ratio: .5,
  a: edge === 'left' || edge === 'top' ? first : second,
  b: edge === 'left' || edge === 'top' ? second : first });
const isEdge = (edge: unknown): edge is PaneEdge =>
  ['left', 'right', 'top', 'bottom'].includes(String(edge));

export function splitPane(tree: PaneTree, target: string, edge: PaneEdge): PaneTree {
  if (!isEdge(edge)) return tree;
  return replaceNode(tree, target, source => {
    if (source.type !== 'pane') return source;
    // The new pane starts as a fresh window would rather than as a copy of
    // the pane it was split from: two surfaces showing the same session are
    // two views of one thing, and the split control is how you go look at
    // something else.
    return branch(edge, defaultTree(), source);
  });
}
export function removePane(node: PaneTree, target: string): PaneTree {
  if (node.type === 'pane') return node;
  if (node.a.id === target) return node.b;
  if (node.b.id === target) return node.a;
  return { ...node, a: removePane(node.a, target), b: removePane(node.b, target) };
}
export function movePane(tree: PaneTree, sourceId: string, targetId: string, edge: PaneEdge): PaneTree {
  const panes = collectPanes(tree), source = panes.find(p => p.id === sourceId);
  if (!source || sourceId === targetId || !panes.some(p => p.id === targetId) || !isEdge(edge)) return tree;
  return replaceNode(removePane(tree, sourceId), targetId, target => branch(edge, source, target));
}
export function reorderPanes(tree: PaneTree, sourceId: string, targetId: string, after = false): PaneTree {
  const panes = collectPanes(tree), source = panes.find(p => p.id === sourceId);
  if (!source || sourceId === targetId || !panes.some(p => p.id === targetId)) return tree;
  const ordered = panes.filter(p => p !== source);
  ordered.splice(ordered.findIndex(p => p.id === targetId) + Number(after), 0, source);
  let index = 0;
  const fill = (node: PaneTree): PaneTree => node.type === 'pane' ? ordered[index++] : { ...node, a: fill(node.a), b: fill(node.b) };
  return fill(tree);
}
export function dropZone(x: number, y: number, width: number, height: number): PaneEdge {
  const distances = [x / width, 1 - x / width, y / height, 1 - y / height];
  return ['left', 'right', 'top', 'bottom'][distances.indexOf(Math.min(...distances))] as PaneEdge;
}

export function arrange(tree: PaneTree, width: number, height: number, gap = GAP): { panes: PositionedPane[]; dividers: DividerNode[] } {
  const panes: PositionedPane[] = [], dividers: DividerNode[] = [];
  function visit(node: PaneTree, rect: PaneRect) {
    if (node.type === 'pane') { panes.push({ node, rect }); return; }
    const horizontal = node.dir === 'h';
    const axis = horizontal ? 'width' : 'height';
    const spacing = Math.min(gap, rect[axis]);
    const available = rect[axis] - spacing;
    // Rounding here keeps every pane and divider edge on a whole pixel.
    // Fractional edges make each 1px divider antialias into a 2px blur, and
    // they shift the header controls onto half pixels for the same reason.
    const first = Math.round(available * clamp(node.ratio, ...LIMITS));
    visit(node.a, horizontal ? { ...rect, width: first } : { ...rect, height: first });
    dividers.push({ node, parent: rect, limits: LIMITS,
      rect: horizontal ? { ...rect, left: rect.left + first, width: spacing }
        : { ...rect, top: rect.top + first, height: spacing } });
    visit(node.b, horizontal ? { ...rect, left: rect.left + first + spacing, width: available - first }
      : { ...rect, top: rect.top + first + spacing, height: available - first });
  }
  visit(tree, { left: 0, top: 0, width, height });
  return { panes, dividers };
}
