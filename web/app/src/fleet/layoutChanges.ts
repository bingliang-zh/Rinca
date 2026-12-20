export type LayoutCell = { present: boolean; value?: unknown };
export type LayoutChange = { path: string[]; before: LayoutCell; after: LayoutCell };
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cell = (present: boolean, value: unknown): LayoutCell => present ? { present, value } : { present };

/** A transaction compares fields individually; arrays remain atomic values. */
export function layoutChanges(before: unknown, after: unknown): LayoutChange[] {
  const changes: LayoutChange[] = [];
  const visit = (a: unknown, b: unknown, path: string[], hasA = true, hasB = true) => {
    if (hasA === hasB && (!hasA || equal(a, b))) return;
    const paneNode = object(a) && object(b) && (a.type === 'pane' || b.type === 'pane');
    const incompatibleSplit = object(a) && object(b) && (a.type === 'split' || b.type === 'split')
      && (a.type !== b.type || (a.id && b.id && a.id !== b.id));
    if (hasA && hasB && object(a) && object(b) && !paneNode && !incompatibleSplit) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        visit(a[key], b[key], [...path, key], Object.hasOwn(a, key), Object.hasOwn(b, key));
      }
    } else changes.push({ path, before: cell(hasA, a), after: cell(hasB, b) });
  };
  visit(before, after, []);
  return changes.length <= 4096 ? changes : [{ path: [], before: cell(true, before), after: cell(true, after) }];
}
