import { randomInt, randomUUID } from 'node:crypto';
import { getDb } from './db';
import { TYPHOON_NAMES } from './typhoonNames';

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();
type Row = { id: string; name: string; is_default: number; data: string | null; position: number };
const rows = (owner: string) => getDb().prepare('SELECT id, name, is_default, data, position FROM fleet_workspaces WHERE api_key_id = ? ORDER BY position, rowid').all(owner) as Row[];
const info = (row: Row) => ({ id: row.id, name: row.name });
function freshName(existing: Row[]): string {
  const used = new Set(existing.map(row => nameKey(row.name)));
  const available = TYPHOON_NAMES.filter(name => !used.has(nameKey(name)));
  if (available.length) return available[randomInt(available.length)];
  const base = TYPHOON_NAMES[randomInt(TYPHOON_NAMES.length)];
  let suffix = 2;
  while (used.has(nameKey(`${base} ${suffix}`))) suffix++;
  return `${base} ${suffix}`;
}
function transaction<T>(fn: () => T): T {
  const db = getDb(); db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function insert(owner: string, existing: Row[], data: string | null, isDefault: boolean) {
  const id = randomUUID(), name = freshName(existing);
  const position = (existing.at(-1)?.position ?? -1) + 1;
  getDb().prepare('INSERT INTO fleet_workspaces (api_key_id, id, name, name_key, is_default, data, position, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(owner, id, name, nameKey(name), isDefault ? 1 : 0, data, position, Date.now());
  return { id, name };
}
export function listFleetWorkspaces(owner: string) {
  const list = rows(owner);
  return { workspaces: list.map(info), defaultId: list.find(row => row.is_default)?.id ?? '' };
}
export function ownsFleetWorkspace(owner: string, id: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM fleet_workspaces WHERE api_key_id = ? AND id = ?').get(owner, id);
}
export function getFleetWorkspace(owner: string, id: string): Row {
  const row = rows(owner).find(item => item.id === id);
  if (!row) throw fail('Workspace not found', 404);
  return row;
}
export function createFleetWorkspace(owner: string, copyFrom?: string) {
  return transaction(() => {
    const list = rows(owner);
    const source = copyFrom ? getFleetWorkspace(owner, copyFrom).data : null;
    return insert(owner, list, source, !list.length);
  });
}
export function renameFleetWorkspace(owner: string, id: string, value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) throw fail('Invalid workspace name', 400);
  const name = value.trim(), key = nameKey(name);
  return transaction(() => {
    const list = rows(owner); getFleetWorkspace(owner, id);
    if (list.some(row => row.id !== id && nameKey(row.name) === key)) throw fail('Workspace name already exists', 409);
    getDb().prepare('UPDATE fleet_workspaces SET name = ?, name_key = ?, updated_at = ? WHERE api_key_id = ? AND id = ?').run(name, key, Date.now(), owner, id);
    return { id, name };
  });
}
export function deleteFleetWorkspace(owner: string, id: string) {
  return transaction(() => {
    const list = rows(owner), target = getFleetWorkspace(owner, id);
    const db = getDb();
    db.prepare('DELETE FROM fleet_workspace_clients WHERE api_key_id = ? AND workspace_id = ?').run(owner, id);
    db.prepare('DELETE FROM fleet_workspaces WHERE api_key_id = ? AND id = ?').run(owner, id);
    if (target.is_default) { const next = list.find(row => row.id !== id); if (next) db.prepare('UPDATE fleet_workspaces SET is_default = 1 WHERE api_key_id = ? AND id = ?').run(owner, next.id); }
    return { deleted: true };
  });
}
export function reorderFleetWorkspace(owner: string, id: string, value: unknown) {
  if (!value || typeof value !== 'object' || typeof (value as { targetId?: unknown }).targetId !== 'string'
    || typeof (value as { after?: unknown }).after !== 'boolean') throw fail('Invalid workspace reorder', 400);
  const targetId = (value as { targetId: string }).targetId, after = (value as { after: boolean }).after;
  return transaction(() => {
    const list = rows(owner), source = list.find(row => row.id === id), target = list.find(row => row.id === targetId);
    if (!source || !target) throw fail('Workspace not found', 404);
    if (source.id === target.id) return { id, position: source.position };
    const rest = list.filter(row => row.id !== id), index = rest.findIndex(row => row.id === targetId);
    if (index < 0) throw fail('Workspace not found', 404);
    rest.splice(index + Number(after), 0, source);
    const update = getDb().prepare('UPDATE fleet_workspaces SET position = ? WHERE api_key_id = ? AND id = ?');
    rest.forEach((row, position) => update.run(position, owner, row.id));
    return { id, position: index + Number(after) };
  });
}
export function getFleetLayout(owner: string, id: string): unknown {
  const data = getFleetWorkspace(owner, id).data;
  if (data === null) return null;
  try { return JSON.parse(data); } catch { return null; }
}
export function putFleetLayout(owner: string, id: string, value: unknown) {
  const data = JSON.stringify(value);
  if (Buffer.byteLength(data) > 4 * 1024 * 1024) throw fail('Workspace document too large', 413);
  const result = getDb().prepare('UPDATE fleet_workspaces SET data = ?, updated_at = ? WHERE api_key_id = ? AND id = ?').run(data, Date.now(), owner, id);
  if (!result.changes) throw fail('Workspace not found', 404);
}
